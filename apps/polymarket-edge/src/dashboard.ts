import type { AnyStrategyId, MakerOrderRecord, Venue } from './store/strategyTypes.js';
import { STRATEGY_VENUE } from './store/strategyTypes.js';

export interface BetLike {
  id: string;
  strategy: AnyStrategyId;
  createdAt: string;
  question: string;
  selection: string;
  avgPrice: number;
  cost: number;
  evAtEntry: number;
  status: 'open' | 'settled' | 'void';
  pnl: number | null;
  closingFairProb?: number | null;
  clv?: number | null;
}

type Resting = Pick<MakerOrderRecord, 'sizeShares' | 'filledShares' | 'limitPrice' | 'feePerShare'>;

export interface StrategySummary {
  strategy: AnyStrategyId;
  venue: Venue;
  enabled: boolean;
  startingBankroll: number;
  cash: number;
  openExposure: number;
  /** Cash set aside for simulated resting limit orders (still counted in cash). */
  resting: number;
  equity: number;
  open: number;
  settled: number;
  wins: number;
  losses: number;
  staked: number;
  pnl: number;
  /** PnL over the stake of settled bets; null until something settles. */
  roi: number | null;
  avgClv: number | null;
  clvCount: number;
}

export function summarizeStrategy(i: {
  strategy: AnyStrategyId;
  enabled: boolean;
  startingBankroll: number;
  cash: number;
  bets: BetLike[];
  restingOrders: Resting[];
}): StrategySummary {
  const open = i.bets.filter((b) => b.status === 'open');
  const settled = i.bets.filter((b) => b.status === 'settled');
  const withClv = i.bets.filter((b): b is BetLike & { clv: number } => typeof b.clv === 'number');
  const openExposure = open.reduce((s, b) => s + b.cost, 0);
  const staked = settled.reduce((s, b) => s + b.cost, 0);
  const pnl = settled.reduce((s, b) => s + (b.pnl ?? 0), 0);
  return {
    strategy: i.strategy,
    venue: STRATEGY_VENUE[i.strategy],
    enabled: i.enabled,
    startingBankroll: i.startingBankroll,
    cash: i.cash,
    openExposure,
    resting: i.restingOrders.reduce((s, o) => s + (o.sizeShares - o.filledShares) * (o.limitPrice + o.feePerShare), 0),
    equity: i.cash + openExposure,
    open: open.length,
    settled: settled.length,
    wins: settled.filter((b) => (b.pnl ?? 0) > 0).length,
    losses: settled.filter((b) => (b.pnl ?? 0) <= 0).length,
    staked,
    pnl,
    roi: staked > 0 ? pnl / staked : null,
    avgClv: withClv.length > 0 ? withClv.reduce((s, b) => s + b.clv, 0) / withClv.length : null,
    clvCount: withClv.length,
  };
}

/** Every strategy's bets in one list, newest first. */
export function toBetRows(legacy: BetLike[], ext: BetLike[], limit: number): BetLike[] {
  return [...legacy, ...ext].sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, limit);
}
