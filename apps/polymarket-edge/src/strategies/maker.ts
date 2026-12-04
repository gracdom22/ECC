import { applyOpen, checkRisk } from '../engine/risk.js';
import { applyPrints, makerQuote, pickMakerCandidate, reviewOrder, sharesFor, type MakerConfig, type MakerQuote } from '../engine/maker.js';
import { selectionLabel } from '../engine/screen.js';
import { sizeStake } from '../math/kelly.js';
import type { MakerOrderRecord, NewMakerOrder } from '../store/strategyTypes.js';
import type { PmToken } from '../types.js';
import { allTokens, fairKeyFor, strategyFairProb } from '../lines/fair.js';
import { fairBooks, isEnabled, marketFields, roundFeeUp, round2, strategyRisk, topOfBook, type MatchedGame, type StrategyContext, type VenueApi } from './common.js';

export type MakerStrategy = NewMakerOrder['strategy'];

const FEE_ROUNDING: Record<string, number | undefined> = { kalshi: 0.01 };

function makerConfig(ctx: StrategyContext): MakerConfig {
  return { minEdge: ctx.config.strategy.minEdge, maxEdge: ctx.config.strategy.maxEdge, maxBelowBid: ctx.config.strategies.makerMaxBelowBid };
}

/** Turns whatever has filled into a position on the strategy's bankroll, then closes the order. */
export async function closeOrder(ctx: StrategyContext, o: MakerOrderRecord, filledShares: number, lastPrintTs: number, status: 'filled' | 'cancelled', reason: string | null): Promise<void> {
  if (filledShares > 0) {
    const fees = roundFeeUp(filledShares * o.feePerShare, FEE_ROUNDING[o.venue]);
    const cost = round2(filledShares * o.limitPrice + fees);
    const trade = await ctx.store.openStrategyTrade({
      strategy: o.strategy,
      venue: o.venue,
      signalId: o.signalId,
      makerOrderId: o.id,
      eventId: o.eventId,
      eventTitle: o.eventTitle,
      league: o.league,
      startTime: o.startTime,
      marketId: o.marketId,
      tokenId: o.tokenId,
      question: o.question,
      selection: o.selection,
      outcomeIndex: o.outcomeIndex,
      shares: filledShares,
      avgPrice: o.limitPrice,
      fees,
      cost,
      fairProb: o.fairProb,
      evAtEntry: (o.fairProb * filledShares) / cost - 1,
      oddsEventId: o.oddsEventId,
      sportKey: o.sportKey,
      fairKey: o.fairKey,
      fairNegate: o.fairNegate,
      marketType: o.marketType,
      line: o.line,
    });
    ctx.counters.trades++;
    ctx.logger.info('maker fill booked', { strategy: o.strategy, tradeId: trade.id, shares: filledShares, price: o.limitPrice, cost });
  }
  await ctx.store.updateMakerOrder(o.id, { filledShares, lastPrintTs, status, cancelReason: reason, closedAt: ctx.now().toISOString() });
  if (status === 'filled') ctx.counters.ordersFilled++;
  else ctx.counters.ordersCancelled++;
}

/** Every cycle, for every resting order (even if its strategy was switched off): count fills, then pull it at kickoff or on a stale line. */
export async function processMakerOrders(ctx: StrategyContext, venues: Record<string, VenueApi>): Promise<void> {
  const now = ctx.now();
  for (const o of await ctx.store.listMakerOrders({ status: 'open' })) {
    const venue = venues[o.venue]!;
    const startMs = Date.parse(o.startTime);
    const until = Math.floor(Math.min(now.getTime(), startMs) / 1000);
    const prints = await venue.fetchPrints(o.feedKey, o.tokenId, o.lastPrintTs);
    const r = applyPrints(o, prints, until);
    if (r.filledShares >= o.sizeShares - 1e-9) {
      await closeOrder(ctx, o, o.sizeShares, r.lastPrintTs, 'filled', null);
      continue;
    }
    if (now.getTime() >= startMs) {
      await closeOrder(ctx, o, r.filledShares, r.lastPrintTs, 'cancelled', 'kickoff');
      continue;
    }
    const last = await ctx.lastOddsFetch(o.sportKey);
    const ageMin = last ? (now.getTime() - Date.parse(last)) / 60_000 : Infinity;
    if (ageMin > ctx.config.strategy.maxOddsAgeMin) {
      await closeOrder(ctx, o, r.filledShares, r.lastPrintTs, 'cancelled', 'stale_fair');
      continue;
    }
    if (r.added > 0 || r.lastPrintTs !== o.lastPrintTs) await ctx.store.updateMakerOrder(o.id, { filledShares: r.filledShares, lastPrintTs: r.lastPrintTs });
  }
}

async function quoteToken(ctx: StrategyContext, venue: VenueApi, token: PmToken, fairProb: number) {
  const top = topOfBook(await venue.fetchBook(token.tokenId));
  return { top, quote: makerQuote(fairProb, token, top, makerConfig(ctx)) };
}

/** On a fresh sharp line: keep resting orders that still price the same, otherwise move or pull them. */
export async function reviewMakerOrders(ctx: StrategyContext, venue: VenueApi, strategy: MakerStrategy, games: readonly MatchedGame[]): Promise<void> {
  const byEvent = new Map(games.map((g) => [g.match.game.eventId, g]));
  for (const o of await ctx.store.listMakerOrders({ status: 'open', strategy })) {
    const g = byEvent.get(o.eventId);
    if (!g) continue;
    const token = allTokens(g.match.game).find((t) => t.tokenId === o.tokenId);
    const fairProb = token ? strategyFairProb(g.match, token, fairBooks(ctx, g.match)) : null;
    let quote: MakerQuote = { ok: false, status: 'stale_odds', reason: 'no fair price' };
    if (token && fairProb !== null && fairProb > 0 && fairProb < 1) quote = (await quoteToken(ctx, venue, token, fairProb)).quote;
    const decision = reviewOrder(o, quote);
    if (decision === 'keep') await ctx.store.updateMakerOrder(o.id, { fairProb: fairProb!, oddsSnapshotId: g.snapshotId });
    else await closeOrder(ctx, o, o.filledShares, o.lastPrintTs, 'cancelled', decision === 'reprice' ? 'repriced' : 'fair_moved');
  }
}

/** One resting order per event, on the token whose limit sits closest to the bid. */
export async function placeMakerOrders(ctx: StrategyContext, venue: VenueApi, strategy: MakerStrategy, games: readonly MatchedGame[]): Promise<void> {
  if (!isEnabled(ctx.config, strategy)) return;
  const { config, store } = ctx;
  const cfg = config.strategy;
  const now = ctx.now();
  let risk = await strategyRisk(ctx, strategy);
  for (const { match, snapshotId } of games) {
    const game = match.game;
    if (risk.tradedEventIds.has(game.eventId)) continue;
    if ((Date.parse(game.startTime) - now.getTime()) / 60_000 < cfg.minMinutesToStart) continue;
    const oddsAge = match.odds.bookmakerLastUpdate ? (now.getTime() - Date.parse(match.odds.bookmakerLastUpdate)) / 60_000 : 0;
    if (oddsAge > cfg.maxOddsAgeMin) continue;
    const fair = fairBooks(ctx, match);
    if (!fair.money && !fair.lines) continue;

    const candidates = [];
    for (const token of allTokens(game)) {
      const fairProb = strategyFairProb(match, token, fair);
      if (fairProb === null || fairProb <= 0 || fairProb >= 1) continue;
      if (token.gammaAsk !== null && fairProb / (1 + cfg.minEdge) < token.gammaAsk - cfg.maxSpread - config.strategies.makerMaxBelowBid) continue;
      const { top, quote } = await quoteToken(ctx, venue, token, fairProb);
      if (quote.ok) candidates.push({ token, fairProb, quote, bestBid: top.bestBid!, bestAsk: top.bestAsk! });
    }
    const best = pickMakerCandidate(candidates);
    if (!best) continue;

    const { token, fairProb, quote } = best;
    const decision = checkRisk(risk, game.eventId, config.risk);
    const sizing = sizeStake({ fairProb, cost: quote.cost, bankroll: risk.equity, available: decision.available }, cfg.sizing);
    const shares = decision.ok ? sharesFor(sizing.stake, quote.cost, { sizeStep: token.sizeStep ?? 0.01, minOrderSize: token.minOrderSize ?? 1 }) : 0;
    const status = !cfg.paperTradingEnabled ? 'signal_only' : !decision.ok ? 'risk_blocked' : shares <= 0 ? 'insufficient_liquidity' : 'order_placed';
    const reason = status === 'signal_only' ? 'PAPER_TRADING_ENABLED=false' : status === 'risk_blocked' ? (decision.reason ?? 'risk limits') : status === 'insufficient_liquidity' ? `order below venue minimum (${sizing.cappedBy})` : null;
    const selection = selectionLabel(game, token);
    const signalId = await store.insertStrategySignal({
      strategy,
      venue: venue.venue,
      ...marketFields(token),
      eventId: game.eventId,
      marketId: token.marketId,
      tokenId: token.tokenId,
      question: token.question,
      selection,
      oddsSnapshotId: snapshotId,
      fairProb,
      price: quote.limit,
      bestBid: best.bestBid,
      bestAsk: best.bestAsk,
      feePerShare: quote.fee,
      cost: quote.cost,
      ev: quote.ev,
      fullKelly: sizing.fullKelly,
      suggestedStake: round2(shares * quote.cost),
      status,
      reason,
    });
    if (signalId === null) continue;
    ctx.counters.signals++;
    if (status !== 'order_placed') continue;

    const fairKey = fairKeyFor(match, token);
    if (fairKey === null) continue;
    await store.insertMakerOrder({
      strategy,
      venue: venue.venue,
      signalId,
      eventId: game.eventId,
      eventTitle: game.title,
      league: game.league,
      startTime: game.startTime,
      marketId: token.marketId,
      feedKey: token.conditionId,
      tokenId: token.tokenId,
      question: token.question,
      selection,
      outcomeIndex: token.outcomeIndex,
      limitPrice: quote.limit,
      feePerShare: quote.fee,
      sizeShares: shares,
      fairProb,
      oddsSnapshotId: snapshotId,
      placedAt: now.toISOString(),
      lastPrintTs: Math.floor(now.getTime() / 1000),
      oddsEventId: match.odds.id,
      sportKey: match.odds.sportKey,
      fairKey,
      fairNegate: token.negate,
      ...marketFields(token),
    });
    risk = applyOpen(risk, game.eventId, shares * quote.cost);
    ctx.counters.ordersPlaced++;
    ctx.logger.info('maker order placed', { strategy, game: game.title, selection, limit: quote.limit, shares, ev: quote.ev });
  }
}
