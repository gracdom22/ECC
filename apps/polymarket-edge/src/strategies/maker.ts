import { closingFairForKey, fairFromOutcomes } from '../engine/clv.js';
import { askDepthWithin, bidDepthWithin } from '../engine/fill.js';
import { applyOpen, checkRisk } from '../engine/risk.js';
import {
  applyPrints,
  applyPrintsQueue,
  makerQuote,
  pickMakerCandidate,
  queueAheadAtPrice,
  reviewOrder,
  sharesFor,
  type MakerConfig,
  type MakerFillMode,
  type MakerQuote,
} from '../engine/maker.js';
import { selectionLabel } from '../engine/screen.js';
import { sizeStake } from '../math/kelly.js';
import type { MakerOrderRecord, NewMakerOrder } from '../store/strategyTypes.js';
import type { PmToken } from '../types.js';
import { allTokens, fairKeyFor, strategyFairProb } from '../lines/fair.js';
import {
  fairBooks,
  isEnabled,
  isMinorStrategy,
  marketFields,
  roundFeeUp,
  round2,
  strategyRisk,
  strategyRiskLimits,
  strategySizing,
  topOfBook,
  type MatchedGame,
  type StrategyContext,
  type VenueApi,
} from './common.js';

export type MakerStrategy = NewMakerOrder['strategy'];

const FEE_ROUNDING: Record<string, number | undefined> = { kalshi: 0.01 };

function makerConfig(ctx: StrategyContext): MakerConfig {
  return { minEdge: ctx.config.strategy.minEdge, maxEdge: ctx.config.strategy.maxEdge, maxBelowBid: ctx.config.strategies.makerMaxBelowBid };
}

/** Resolves the freshest sharp fair probability at fill time for queue-mode orders so fills never log stale placement fairProb. */
async function freshFairProbAtFill(ctx: StrategyContext, o: MakerOrderRecord): Promise<number> {
  if (o.fillMode !== 'queue' || o.marketType !== 'moneyline') return o.fairProb;
  const beforeIso = new Date(ctx.now().getTime() + 1000).toISOString();
  const [latest] = await ctx.store.snapshotsForOddsEvent(o.oddsEventId, beforeIso);
  if (!latest) return o.fairProb;
  const fair = latest.fairProbs ? new Map(Object.entries(latest.fairProbs)) : fairFromOutcomes(latest.outcomes, ctx.config.strategy.devigMethod);
  if (!fair) return o.fairProb;
  const p = closingFairForKey(fair, o.fairKey, o.fairNegate);
  return p !== null && p > 0 && p < 1 ? p : o.fairProb;
}

/** Turns whatever has filled into a position on the strategy's bankroll, then closes the order. */
export async function closeOrder(
  ctx: StrategyContext,
  o: MakerOrderRecord,
  filledShares: number,
  lastPrintTs: number,
  status: 'filled' | 'cancelled',
  reason: string | null,
  queueConsumedShares?: number,
): Promise<void> {
  if (filledShares > 0) {
    const fees = roundFeeUp(filledShares * o.feePerShare, FEE_ROUNDING[o.venue]);
    const cost = round2(filledShares * o.limitPrice + fees);
    const fairProb = await freshFairProbAtFill(ctx, o);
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
      fairProb,
      evAtEntry: (fairProb * filledShares) / cost - 1,
      oddsEventId: o.oddsEventId,
      sportKey: o.sportKey,
      fairKey: o.fairKey,
      fairNegate: o.fairNegate,
      marketType: o.marketType,
      line: o.line,
    });
    ctx.counters.trades++;
    ctx.logger.info('maker fill booked', { strategy: o.strategy, tradeId: trade.id, shares: filledShares, price: o.limitPrice, cost, fairProb });
  }
  await ctx.store.updateMakerOrder(o.id, {
    filledShares,
    lastPrintTs,
    ...(queueConsumedShares !== undefined ? { queueConsumedShares } : {}),
    status,
    cancelReason: reason,
    closedAt: ctx.now().toISOString(),
  });
  if (status === 'filled') ctx.counters.ordersFilled++;
  else ctx.counters.ordersCancelled++;
}

export interface ProcessMakerFilter {
  fillMode?: MakerFillMode;
  league?: string;
}

/** Every cycle, for every resting order (even if its strategy was switched off): count fills, then pull it at kickoff or on a stale line. */
export async function processMakerOrders(ctx: StrategyContext, venues: Record<string, VenueApi>, filter?: ProcessMakerFilter): Promise<void> {
  const now = ctx.now();
  for (const o of await ctx.store.listMakerOrders({ status: 'open' })) {
    if (filter?.fillMode && o.fillMode !== filter.fillMode) continue;
    if (filter?.league && o.league !== filter.league) continue;
    const venue = venues[o.venue]!;
    const startMs = Date.parse(o.startTime);
    const until = Math.floor(Math.min(now.getTime(), startMs) / 1000);
    const prints = await venue.fetchPrints(o.feedKey, o.tokenId, o.lastPrintTs);

    if (o.fillMode === 'queue') {
      const r = applyPrintsQueue(o, prints, until);
      if (r.filledShares >= o.sizeShares - 1e-9) {
        await closeOrder(ctx, o, o.sizeShares, r.lastPrintTs, 'filled', null, r.queueConsumedShares);
        continue;
      }
      if (now.getTime() >= startMs) {
        await closeOrder(ctx, o, r.filledShares, r.lastPrintTs, 'cancelled', 'kickoff', r.queueConsumedShares);
        continue;
      }
      const last = await ctx.lastOddsFetch(o.sportKey);
      const ageMin = last ? (now.getTime() - Date.parse(last)) / 60_000 : Infinity;
      if (ageMin > ctx.config.strategy.maxOddsAgeMin) {
        await closeOrder(ctx, o, r.filledShares, r.lastPrintTs, 'cancelled', 'stale_fair', r.queueConsumedShares);
        continue;
      }
      if (r.queueConsumedShares !== o.queueConsumedShares || r.lastPrintTs !== o.lastPrintTs) {
        await ctx.store.updateMakerOrder(o.id, { queueConsumedShares: r.queueConsumedShares, lastPrintTs: r.lastPrintTs });
      }
      continue;
    }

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
  const book = await venue.fetchBook(token.tokenId);
  const top = topOfBook(book);
  return { book, top, quote: makerQuote(fairProb, token, top, makerConfig(ctx)) };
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
  const minor = isMinorStrategy(strategy);
  const sizingLimits = strategySizing(config, strategy);
  const riskLimits = strategyRiskLimits(config, strategy);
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
      const { book, top, quote } = await quoteToken(ctx, venue, token, fairProb);
      if (quote.ok) candidates.push({ token, fairProb, quote, book, bestBid: top.bestBid!, bestAsk: top.bestAsk! });
    }
    const best = pickMakerCandidate(candidates);
    if (!best) continue;

    const { token, fairProb, quote, book } = best;
    const decision = checkRisk(risk, game.eventId, riskLimits);
    let available = decision.available;
    let depthBlockedReason: string | null = null;
    if (minor) {
      const usableDepth = Math.min(
        bidDepthWithin(book.bids, config.minor.maxSlippage),
        askDepthWithin(book.asks, token.fees, config.minor.maxSlippage),
      );
      if (usableDepth < sizingLimits.minStakeUsd) {
        depthBlockedReason = `usable depth $${usableDepth.toFixed(2)} within <=${(config.minor.maxSlippage * 100).toFixed(0)}c below min $${sizingLimits.minStakeUsd}`;
        available = 0;
      } else {
        available = Math.min(available, usableDepth);
      }
    }
    const sizing = sizeStake({ fairProb, cost: quote.cost, bankroll: risk.equity, available }, sizingLimits);
    const shares = decision.ok && !depthBlockedReason ? sharesFor(sizing.stake, quote.cost, { sizeStep: token.sizeStep ?? 0.01, minOrderSize: token.minOrderSize ?? 1 }) : 0;
    const status = !cfg.paperTradingEnabled ? 'signal_only' : !decision.ok ? 'risk_blocked' : shares <= 0 ? 'insufficient_liquidity' : 'order_placed';
    const reason =
      status === 'signal_only'
        ? 'PAPER_TRADING_ENABLED=false'
        : status === 'risk_blocked'
          ? (decision.reason ?? 'risk limits')
          : status === 'insufficient_liquidity'
            ? (depthBlockedReason ?? `order below venue minimum (${sizing.cappedBy})`)
            : null;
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
    const queueAheadShares = minor ? queueAheadAtPrice(book.bids, quote.limit) : 0;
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
      fillMode: minor ? 'queue' : 'touch',
      queueAheadShares,
      oddsEventId: match.odds.id,
      sportKey: match.odds.sportKey,
      fairKey,
      fairNegate: token.negate,
      ...marketFields(token),
    });
    risk = applyOpen(risk, game.eventId, shares * quote.cost, { countTrade: !minor });
    ctx.counters.ordersPlaced++;
    ctx.logger.info('maker order placed', { strategy, game: game.title, selection, limit: quote.limit, shares, ev: quote.ev, ...(minor ? { queueAheadShares } : {}) });
  }
}
