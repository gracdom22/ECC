import type { MakerFillMode } from '../engine/maker.js';
import type { Settlement } from '../engine/settle.js';
import type { SignalStatus } from '../engine/signals.js';
import type { BookOutcome, LineMarket, LineOutcome, MarketType } from '../types.js';

/** Minor-league $3,000 experiment strategies (h2h-only, depth-capped, queue-aware maker fills). */
export type MinorStrategyId = 'minor_pm_taker' | 'minor_pm_maker' | 'minor_kalshi_taker' | 'minor_kalshi_maker';
/** New strategies, each with its own virtual bankroll. The original taker lives in the legacy tables as `pm_taker`. */
export type StrategyId = 'pm_taker_plus' | 'pm_maker' | 'kalshi_taker' | 'kalshi_maker' | MinorStrategyId;
export type AnyStrategyId = 'pm_taker' | StrategyId;
export type Venue = 'polymarket' | 'kalshi';

export const STRATEGY_VENUE: Record<AnyStrategyId, Venue> = {
  pm_taker: 'polymarket',
  pm_taker_plus: 'polymarket',
  pm_maker: 'polymarket',
  kalshi_taker: 'kalshi',
  kalshi_maker: 'kalshi',
  minor_pm_taker: 'polymarket',
  minor_pm_maker: 'polymarket',
  minor_kalshi_taker: 'kalshi',
  minor_kalshi_maker: 'kalshi',
};

export interface SnapshotRecord {
  id: string;
  oddsEventId: string;
  sportKey: string;
  fetchedAt: string;
  commenceTime: string;
  outcomes: BookOutcome[];
  fairProbs: Record<string, number> | null;
}

export type TradeTable = 'paper_trades' | 'strategy_trades';

export interface ClvCandidate {
  table: TradeTable;
  tradeId: string;
  strategy: AnyStrategyId;
  avgPrice: number;
  shares: number;
  cost: number;
  fairProb: number;
  startTime: string | null;
  marketType: MarketType;
  /** Known for new strategies; legacy trades recover it from the entry snapshot. */
  oddsEventId: string | null;
  fairKey: string | null;
  fairNegate: boolean | null;
  entrySnapshotId: string | null;
}

export interface ClvRecord {
  closingFairProb: number | null;
  closingSnapshotId: string | null;
  clv: number | null;
  closingEv: number | null;
}

export interface ClosingTarget {
  sportKey: string;
  oddsEventId: string;
  startTime: string;
}

export type StrategySignalStatus = SignalStatus | 'order_placed' | 'too_far_from_book';

export interface NewStrategySignal {
  strategy: StrategyId;
  venue: Venue;
  marketType: MarketType;
  line: number | null;
  eventId: string;
  marketId: string;
  tokenId: string;
  question: string;
  selection: string;
  oddsSnapshotId: string;
  fairProb: number;
  /** Ask paid by a taker, or the resting limit of a maker. */
  price: number;
  bestBid: number | null;
  bestAsk: number | null;
  feePerShare: number;
  cost: number;
  ev: number;
  fullKelly: number;
  suggestedStake: number;
  status: StrategySignalStatus;
  reason: string | null;
}

export interface StrategySignalRecord extends NewStrategySignal {
  id: string;
  createdAt: string;
}

/** Where a bet sits relative to the sharp line, so closing value can be measured later. */
export interface SharpRef {
  oddsEventId: string;
  sportKey: string;
  fairKey: string;
  fairNegate: boolean;
  marketType: MarketType;
  /** The token's own handicap or total; null on moneyline. */
  line: number | null;
}

export interface NewStrategyTrade extends SharpRef {
  strategy: StrategyId;
  venue: Venue;
  signalId: string | null;
  makerOrderId: string | null;
  eventId: string;
  eventTitle: string;
  league: string;
  startTime: string;
  marketId: string;
  tokenId: string;
  question: string;
  selection: string;
  outcomeIndex: number;
  shares: number;
  avgPrice: number;
  fees: number;
  cost: number;
  fairProb: number;
  evAtEntry: number;
}

export interface StrategyTradeRecord extends NewStrategyTrade {
  id: string;
  status: 'open' | 'settled' | 'void';
  createdAt: string;
  settledAt: string | null;
  payout: number | null;
  pnl: number | null;
  resolutionPrice: number | null;
  closingFairProb: number | null;
  clv: number | null;
  closingEv: number | null;
}

export interface NewMakerOrder extends SharpRef {
  strategy: Extract<StrategyId, 'pm_maker' | 'kalshi_maker' | 'minor_pm_maker' | 'minor_kalshi_maker'>;
  venue: Venue;
  signalId: string | null;
  eventId: string;
  eventTitle: string;
  league: string;
  startTime: string;
  marketId: string;
  /** Key for the venue's public trade feed: Polymarket condition id or Kalshi market ticker. */
  feedKey: string;
  tokenId: string;
  question: string;
  selection: string;
  outcomeIndex: number;
  limitPrice: number;
  feePerShare: number;
  sizeShares: number;
  fairProb: number;
  oddsSnapshotId: string | null;
  placedAt: string;
  /** Epoch seconds of the newest public print already accounted for. */
  lastPrintTs: number;
  /** Fill rule: 'touch' for legacy maker strategies, 'queue' for queue-aware minor-league makers. */
  fillMode?: MakerFillMode;
  /** Resting bid shares ahead of our order at limitPrice when placed (used in 'queue' mode). */
  queueAheadShares?: number;
}

export interface MakerOrderRecord extends NewMakerOrder {
  id: string;
  filledShares: number;
  fillMode: MakerFillMode;
  queueAheadShares: number;
  queueConsumedShares: number;
  status: 'open' | 'filled' | 'cancelled';
  cancelReason: string | null;
  closedAt: string | null;
}

export type MakerOrderPatch = Partial<
  Pick<MakerOrderRecord, 'filledShares' | 'lastPrintTs' | 'queueConsumedShares' | 'status' | 'cancelReason' | 'closedAt' | 'fairProb' | 'oddsSnapshotId'>
>;

export interface NewLineSnapshot {
  oddsEventId: string;
  sportKey: string;
  market: LineMarket;
  commenceTime: string;
  bookmakerLastUpdate: string | null;
  outcomes: LineOutcome[];
}

export interface LineSnapshotRecord extends NewLineSnapshot {
  id: string;
  fetchedAt: string;
}

export interface StrategyStore {
  listClvCandidates(): Promise<ClvCandidate[]>;
  getSnapshot(id: string): Promise<SnapshotRecord | null>;
  /** Snapshots of one bookmaker event fetched before `beforeIso`, newest first. */
  snapshotsForOddsEvent(oddsEventId: string, beforeIso: string): Promise<SnapshotRecord[]>;
  insertLineSnapshot(s: NewLineSnapshot): Promise<void>;
  /** Spread or total snapshots of one bookmaker event fetched before `beforeIso`, newest first. */
  lineSnapshotsForOddsEvent(oddsEventId: string, market: LineMarket, beforeIso: string): Promise<LineSnapshotRecord[]>;
  recordClv(table: TradeTable, tradeId: string, r: ClvRecord): Promise<void>;
  /** League of each original-taker trade, read through its event (dashboard only). */
  legacyTradeLeagues(): Promise<Map<string, string>>;
  /** Bookmaker events behind every open bet or resting order, across all strategies. */
  listClosingTargets(): Promise<ClosingTarget[]>;

  ensureStrategyBankroll(strategy: StrategyId, starting: number): Promise<void>;
  getStrategyCash(strategy: StrategyId): Promise<number>;
  /** Returns null when the (strategy, token, snapshot) triple was already recorded. */
  insertStrategySignal(s: NewStrategySignal): Promise<string | null>;
  recentStrategySignals(limit: number): Promise<StrategySignalRecord[]>;
  openStrategyTrade(t: NewStrategyTrade): Promise<StrategyTradeRecord>;
  settleStrategyTrade(id: string, s: Settlement): Promise<void>;
  listStrategyTrades(opts?: { strategy?: StrategyId; status?: StrategyTradeRecord['status']; limit?: number }): Promise<StrategyTradeRecord[]>;

  insertMakerOrder(o: NewMakerOrder): Promise<MakerOrderRecord>;
  updateMakerOrder(id: string, patch: MakerOrderPatch): Promise<void>;
  listMakerOrders(opts?: { status?: MakerOrderRecord['status']; strategy?: StrategyId; limit?: number }): Promise<MakerOrderRecord[]>;
}
