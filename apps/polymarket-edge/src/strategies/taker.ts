import { applyOpen, checkRisk } from '../engine/risk.js';
import { SCREEN_EV, selectionLabel } from '../engine/screen.js';
import { gateQuote, planTrade, quoteFromBook, type Quote } from '../engine/signals.js';
import { allTokens, fairKeyFor, strategyFairProb } from '../lines/fair.js';
import { computeEdge } from '../math/edge.js';
import type { OrderBook, PmToken } from '../types.js';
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
  type MatchedGame,
  type StrategyContext,
  type VenueApi,
} from './common.js';

export type TakerStrategy = 'kalshi_taker' | 'pm_taker_plus' | 'minor_pm_taker' | 'minor_kalshi_taker';

/**
 * Same rules as the original Polymarket taker (gates, Kelly, circuit breakers), booked on the
 * strategy's own bankroll: on Kalshi, or on Polymarket over spreads, totals and extra/minor leagues.
 * Minor-league takers cap every stake to usable orderbook depth within <= 1 cent of bestAsk.
 */
export async function runTaker(
  ctx: StrategyContext,
  venue: VenueApi,
  strategy: TakerStrategy,
  games: readonly MatchedGame[],
  include: (token: PmToken) => boolean = () => true,
): Promise<void> {
  if (!isEnabled(ctx.config, strategy)) return;
  const { config, store, logger } = ctx;
  const minor = isMinorStrategy(strategy);
  const stratCfg = { ...config.strategy, sizing: strategySizing(config, strategy) };
  const riskLimits = strategyRiskLimits(config, strategy);
  const planOpts = minor ? { maxSlippage: config.minor.maxSlippage } : {};
  let risk = await strategyRisk(ctx, strategy);
  for (const { match, snapshotId } of games) {
    const fair = fairBooks(ctx, match);
    if (!fair.money && !fair.lines) continue;
    const quotes: Array<{ token: PmToken; fairProb: number; quote: Quote; book: OrderBook }> = [];
    for (const token of allTokens(match.game).filter(include)) {
      const fairProb = strategyFairProb(match, token, fair);
      if (fairProb === null || fairProb <= 0 || fairProb >= 1 || token.gammaAsk === null) continue;
      if (computeEdge(fairProb, token.gammaAsk, token.fees).ev < SCREEN_EV) continue;
      const book = await venue.fetchBook(token.tokenId);
      const quote = quoteFromBook(fairProb, token, book);
      if (quote && quote.edge.ev > 0) quotes.push({ token, fairProb, quote, book });
    }
    quotes.sort((a, b) => b.quote.edge.ev - a.quote.edge.ev);

    for (const { token, fairProb, quote, book } of quotes) {
      const game = match.game;
      const selection = selectionLabel(game, token);
      const gate = gateQuote(quote, token, { now: ctx.now(), gameStart: game.startTime, bookmakerLastUpdate: match.odds.bookmakerLastUpdate }, stratCfg);
      const decision = checkRisk(risk, game.eventId, riskLimits);
      const plan = gate ? null : planTrade(fairProb, quote, token, book, risk.equity, decision, stratCfg, planOpts);
      const status = gate?.status ?? plan!.status;
      const reason = gate?.reason ?? (plan && plan.status !== 'traded' ? plan.reason : null);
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
        price: quote.bestAsk,
        bestBid: quote.bestBid,
        bestAsk: quote.bestAsk,
        feePerShare: quote.edge.fee,
        cost: quote.edge.cost,
        ev: quote.edge.ev,
        fullKelly: plan?.fullKelly ?? 0,
        suggestedStake: plan?.stake ?? 0,
        status,
        reason,
      });
      if (signalId === null) continue;
      ctx.counters.signals++;
      if (plan?.status !== 'traded') continue;
      const fairKey = fairKeyFor(match, token);
      if (fairKey === null) continue;

      const shares = token.sizeStep && token.sizeStep >= 1 ? Math.floor(plan.fill.shares) : Math.floor(plan.fill.shares * 1e4) / 1e4;
      if (shares <= 0) continue;
      const scale = shares / plan.fill.shares;
      const fees = roundFeeUp(plan.fill.fees * scale, token.feeRoundingUsd);
      const cost = round2(plan.fill.avgPrice * shares + fees);
      const trade = await store.openStrategyTrade({
        strategy,
        venue: venue.venue,
        signalId,
        makerOrderId: null,
        eventId: game.eventId,
        eventTitle: game.title,
        league: game.league,
        startTime: game.startTime,
        marketId: token.marketId,
        tokenId: token.tokenId,
        question: token.question,
        selection,
        outcomeIndex: token.outcomeIndex,
        shares,
        avgPrice: plan.fill.avgPrice,
        fees,
        cost,
        fairProb,
        evAtEntry: (fairProb * shares) / cost - 1,
        oddsEventId: match.odds.id,
        sportKey: match.odds.sportKey,
        fairKey,
        fairNegate: token.negate,
        ...marketFields(token),
      });
      risk = applyOpen(risk, game.eventId, trade.cost);
      ctx.counters.trades++;
      logger.info('paper trade opened', { strategy, tradeId: trade.id, game: game.title, selection, cost: trade.cost });
    }
  }
}
