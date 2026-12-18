import type { WeatherModelKey } from './calibration.js';
import type { WeatherRegion } from './stations.js';

export type WeatherStrategyId = 'weather_pm_taker' | 'weather_pm_maker';

export const WEATHER_STRATEGIES: readonly WeatherStrategyId[] = ['weather_pm_taker', 'weather_pm_maker'];

export type WeatherSignalStatus =
  | 'traded'
  | 'order_placed'
  | 'below_threshold'
  | 'suspect_edge'
  | 'wide_spread'
  | 'not_accepting'
  | 'insufficient_liquidity'
  | 'risk_blocked'
  | 'too_far_from_book'
  | 'outside_window'
  | 'signal_only';

export interface NewWeatherForecast {
  stationKey: string;
  icao: string;
  targetDate: string;
  muC: number;
  sigmaC: number;
  rawMuC: number;
  rawSpreadC: number;
  memberStdC: number;
  memberCount: number;
  modelMeans: Partial<Record<WeatherModelKey, number>>;
  nwsHighC: number | null;
}

export interface WeatherForecastRecord extends NewWeatherForecast {
  id: string;
  fetchedAt: string;
}

export interface NewWeatherSignal {
  strategy: WeatherStrategyId;
  stationKey: string;
  region: WeatherRegion;
  targetDate: string;
  eventId: string;
  marketId: string;
  tokenId: string;
  bucketLabel: string;
  forecastId: string;
  modelProb: number;
  marketPrice: number;
  bestBid: number | null;
  bestAsk: number | null;
  feePerShare: number;
  cost: number;
  edge: number;
  ev: number;
  suggestedStake: number;
  status: WeatherSignalStatus;
  reason: string | null;
}

export interface WeatherSignalRecord extends NewWeatherSignal {
  id: string;
  createdAt: string;
}

export interface NewWeatherMakerOrder {
  strategy: 'weather_pm_maker';
  signalId: string | null;
  stationKey: string;
  region: WeatherRegion;
  targetDate: string;
  targetDayEndUtc: string;
  eventId: string;
  eventTitle: string;
  marketId: string;
  conditionId: string;
  tokenId: string;
  bucketLabel: string;
  outcomeIndex: number;
  limitPrice: number;
  sizeShares: number;
  modelProb: number;
  marketPriceAtEntry: number;
  forecastId: string | null;
  queueAheadShares: number;
  placedAt: string;
  lastPrintTs: number;
}

export interface WeatherMakerOrderRecord extends NewWeatherMakerOrder {
  id: string;
  filledShares: number;
  queueConsumedShares: number;
  status: 'open' | 'filled' | 'cancelled';
  cancelReason: string | null;
  closedAt: string | null;
}

export interface WeatherMakerOrderPatch {
  filledShares?: number;
  lastPrintTs?: number;
  queueConsumedShares?: number;
  status?: 'open' | 'filled' | 'cancelled';
  cancelReason?: string | null;
  closedAt?: string | null;
  modelProb?: number;
  forecastId?: string | null;
}

export interface NewWeatherTrade {
  strategy: WeatherStrategyId;
  signalId: string | null;
  makerOrderId: string | null;
  stationKey: string;
  region: WeatherRegion;
  targetDate: string;
  targetDayEndUtc: string;
  eventId: string;
  eventTitle: string;
  marketId: string;
  tokenId: string;
  bucketLabel: string;
  outcomeIndex: number;
  shares: number;
  avgPrice: number;
  fees: number;
  cost: number;
  /** Separately tracked 25% maker rebate estimate (0 for taker; never added to base cash ledger). */
  estimatedRebateUsd: number;
  modelProb: number;
  marketPriceAtEntry: number;
  edgeAtEntry: number;
  evAtEntry: number;
}

export interface WeatherTradeSettlement {
  payout: number;
  pnl: number;
  resolutionPrice: number;
  observedMetarMaxC: number | null;
  observedSettlementValue: number | null;
  modelBrier: number;
  marketBrier: number;
  modelLogLoss: number;
  marketLogLoss: number;
}

export interface WeatherTradeRecord extends NewWeatherTrade {
  id: string;
  status: 'open' | 'settled' | 'void';
  createdAt: string;
  settledAt: string | null;
  payout: number | null;
  pnl: number | null;
  resolutionPrice: number | null;
  observedMetarMaxC: number | null;
  observedSettlementValue: number | null;
  modelBrier: number | null;
  marketBrier: number | null;
  modelLogLoss: number | null;
  marketLogLoss: number | null;
}

export interface WeatherStore {
  readonly kind: 'memory' | 'supabase';
  ensureBankroll(strategy: WeatherStrategyId, starting: number): Promise<void>;
  getCash(strategy: WeatherStrategyId): Promise<number>;
  insertForecast(f: NewWeatherForecast): Promise<WeatherForecastRecord>;
  latestForecast(stationKey: string, targetDate: string): Promise<WeatherForecastRecord | null>;
  insertSignal(s: NewWeatherSignal): Promise<string | null>;
  recentSignals(limit: number): Promise<WeatherSignalRecord[]>;
  insertMakerOrder(o: NewWeatherMakerOrder): Promise<WeatherMakerOrderRecord>;
  updateMakerOrder(id: string, patch: WeatherMakerOrderPatch): Promise<void>;
  listMakerOrders(opts?: { status?: WeatherMakerOrderRecord['status']; limit?: number }): Promise<WeatherMakerOrderRecord[]>;
  openTrade(t: NewWeatherTrade): Promise<WeatherTradeRecord>;
  settleTrade(id: string, s: WeatherTradeSettlement): Promise<void>;
  listTrades(opts?: { strategy?: WeatherStrategyId; status?: WeatherTradeRecord['status']; limit?: number }): Promise<WeatherTradeRecord[]>;
}
