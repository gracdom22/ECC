import type { AppConfig } from '../config.js';
import type { Print } from '../engine/maker.js';
import { buildRiskState, type RiskLimits, type RiskState, type TradeLike } from '../engine/risk.js';
import type { Settlement } from '../engine/settle.js';
import type { Logger } from '../logger.js';
import type { SizingLimits } from '../math/kelly.js';
import type { GameMatch } from '../matching/match.js';
import type { MinorStrategyId, StrategyId, StrategyStore, StrategyTradeRecord, Venue } from '../store/strategyTypes.js';
import { fairBooksFor, marketTypeOf, type FairBooks } from '../lines/fair.js';
import type { MarketType, OrderBook, PmToken } from '../types.js';

export const STRATEGIES: readonly StrategyId[] = ['pm_taker_plus', 'pm_maker', 'kalshi_taker', 'kalshi_maker'];
export const MINOR_STRATEGIES: readonly MinorStrategyId[] = ['minor_pm_taker', 'minor_pm_maker', 'minor_kalshi_taker', 'minor_kalshi_maker'];

export function isMinorStrategy(s: StrategyId): s is MinorStrategyId {
  return s.startsWith('minor_');
}

export function strategyBankroll(config: AppConfig, s: StrategyId): number {
  return isMinorStrategy(s) ? config.minor.startingBankroll : config.strategies.startingBankroll;
}

export function strategySizing(config: AppConfig, s: StrategyId): SizingLimits {
  if (!isMinorStrategy(s)) return config.strategy.sizing;
  return {
    kellyMultiplier: config.strategy.sizing.kellyMultiplier,
    maxStakePct: config.minor.maxStakePct,
    maxStakeUsd: config.minor.maxStakeUsd,
    minStakeUsd: config.minor.minStakeUsd,
  };
}

export function strategyRiskLimits(config: AppConfig, s: StrategyId): RiskLimits {
  return { ...config.risk, startingBankroll: strategyBankroll(config, s) };
}

export interface VenueApi {
  venue: Venue;
  fetchBook(tokenId: string): Promise<OrderBook>;
  /** Public prints on `tokenId` newer than `sinceTs` (epoch seconds). */
  fetchPrints(feedKey: string, tokenId: string, sinceTs: number): Promise<Print[]>;
  settle(trade: Pick<StrategyTradeRecord, 'marketId' | 'tokenId' | 'outcomeIndex' | 'shares' | 'cost'>): Promise<Settlement | null>;
}

export interface StrategyCounters {
  signals: number;
  trades: number;
  ordersPlaced: number;
  ordersFilled: number;
  ordersCancelled: number;
  settled: number;
  clvRecorded: number;
}

export const emptyCounters = (): StrategyCounters => ({ signals: 0, trades: 0, ordersPlaced: 0, ordersFilled: 0, ordersCancelled: 0, settled: 0, clvRecorded: 0 });

export interface StrategyContext {
  config: AppConfig;
  store: StrategyStore;
  logger: Logger;
  now: () => Date;
  counters: StrategyCounters;
  /** When the sharp line for a sport was last refreshed. */
  lastOddsFetch(sportKey: string): Promise<string | null>;
}

export interface MatchedGame {
  match: GameMatch;
  snapshotId: string;
}

export function isEnabled(config: AppConfig, s: StrategyId): boolean {
  const flags: Record<StrategyId, boolean> = {
    pm_taker_plus: config.strategies.pmTakerPlus,
    pm_maker: config.strategies.pmMaker,
    kalshi_taker: config.strategies.kalshiTaker,
    kalshi_maker: config.strategies.kalshiMaker,
    minor_pm_taker: config.minor.pmTaker,
    minor_pm_maker: config.minor.pmMaker,
    minor_kalshi_taker: config.minor.kalshiTaker,
    minor_kalshi_maker: config.minor.kalshiMaker,
  };
  return flags[s];
}

export function fairBooks(ctx: StrategyContext, match: GameMatch): FairBooks {
  return fairBooksFor(match, ctx.config.strategy.devigMethod, ctx.config.strategies.pushProbMax);
}

/** Market type and line recorded on every signal, order and bet. */
export function marketFields(token: PmToken): { marketType: MarketType; line: number | null } {
  return { marketType: marketTypeOf(token), line: token.line?.point ?? null };
}

export const round2 = (x: number) => Math.round(x * 100) / 100;

/** Venues that bill fees per order round the total up (Kalshi: to the cent). */
export function roundFeeUp(fees: number, step: number | undefined): number {
  if (!step || fees <= 0) return fees;
  return Math.ceil(fees / step - 1e-9) * step;
}

/**
 * Risk state on a strategy's own bankroll. Resting orders count as open exposure and their
 * notional is held back from cash, so the same circuit breakers apply as for filled bets.
 */
export async function strategyRisk(ctx: StrategyContext, strategy: StrategyId): Promise<RiskState> {
  const [cash, trades, orders] = await Promise.all([
    ctx.store.getStrategyCash(strategy),
    ctx.store.listStrategyTrades({ strategy }),
    strategy.endsWith('_maker') ? ctx.store.listMakerOrders({ status: 'open', strategy }) : Promise.resolve([]),
  ]);
  const minor = isMinorStrategy(strategy);
  const resting: TradeLike[] = orders.map((o) => ({
    eventId: o.eventId,
    cost: o.sizeShares * (o.limitPrice + o.feePerShare),
    status: 'open',
    createdAt: o.placedAt,
    settledAt: null,
    pnl: null,
    ...(minor ? { countTowardDailyCap: false } : {}),
  }));
  const reserved = resting.reduce((s, t) => s + t.cost, 0);
  return buildRiskState(cash - reserved, [...trades, ...resting], strategyBankroll(ctx.config, strategy), ctx.now());
}

export function topOfBook(book: OrderBook): { bestBid: number | null; bestAsk: number | null } {
  return { bestBid: book.bids[0]?.price ?? null, bestAsk: book.asks[0]?.price ?? null };
}
