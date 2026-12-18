import type { WeatherRegion } from './stations.js';

export interface WeatherRiskLimits {
  startingBankroll: number;
  /** Max stake per individual bucket (default $60, range $50-$75). */
  maxStakeUsd: number;
  /** Min stake per bucket (skip if usable depth or Kelly stake < $10). */
  minStakeUsd: number;
  /** Max fraction of equity per bucket (e.g. 0.015 = 1.5%). */
  maxStakePct: number;
  /** Max total USD exposed on a single (stationKey, targetDate) city-day. */
  maxCityDayExposureUsd: number;
  /** Max total USD exposed across all cities in the same geographic region on the same targetDate. */
  maxRegionalExposureUsd: number;
  /** Max total open exposure (trades + resting maker orders) as fraction of equity. */
  maxOpenExposurePct: number;
  /** Daily realized loss halt as fraction of starting bankroll. */
  maxDailyLossPct: number;
  /** Total drawdown halt as fraction of starting bankroll. */
  maxDrawdownPct: number;
}

export interface WeatherRiskState {
  cash: number;
  openExposure: number;
  equity: number;
  dailyRealizedPnl: number;
  drawdownPct: number;
  /** Already traded/quoted tokenIds (prevent duplicate positions on same bucket). */
  activeTokenIds: Set<string>;
  /** Current open + resting USD exposure keyed by `${stationKey}:${targetDate}`. */
  cityDayExposure: Map<string, number>;
  /** Current open + resting USD exposure keyed by `${region}:${targetDate}`. */
  regionDayExposure: Map<string, number>;
}

export interface WeatherRiskDecision {
  ok: boolean;
  /** Max additional USD allowed for this bucket after all caps (cash, global, city-day, regional). */
  available: number;
  reason?: string;
}

export interface WeatherOpenExposureItem {
  tokenId: string;
  stationKey: string;
  region: WeatherRegion;
  targetDate: string;
  cost: number;
}

export interface WeatherSettledPnlItem {
  settledAt: string | null;
  pnl: number | null;
}

export function buildWeatherRiskState(
  cash: number,
  openItems: readonly WeatherOpenExposureItem[],
  settledItems: readonly WeatherSettledPnlItem[],
  startingBankroll: number,
  now: Date,
): WeatherRiskState {
  const todayUtc = now.toISOString().slice(0, 10);
  let openExposure = 0;
  const activeTokenIds = new Set<string>();
  const cityDayExposure = new Map<string, number>();
  const regionDayExposure = new Map<string, number>();

  for (const item of openItems) {
    openExposure += item.cost;
    activeTokenIds.add(item.tokenId);
    const cityKey = `${item.stationKey}:${item.targetDate}`;
    cityDayExposure.set(cityKey, (cityDayExposure.get(cityKey) ?? 0) + item.cost);
    const regKey = `${item.region}:${item.targetDate}`;
    regionDayExposure.set(regKey, (regionDayExposure.get(regKey) ?? 0) + item.cost);
  }

  let dailyRealizedPnl = 0;
  for (const s of settledItems) {
    if (s.settledAt?.slice(0, 10) === todayUtc) dailyRealizedPnl += s.pnl ?? 0;
  }

  const equity = cash + openExposure;
  const drawdownPct = startingBankroll > 0 ? Math.max(0, (startingBankroll - equity) / startingBankroll) : 0;

  return {
    cash,
    openExposure,
    equity,
    dailyRealizedPnl,
    drawdownPct,
    activeTokenIds,
    cityDayExposure,
    regionDayExposure,
  };
}

/**
 * Checks whether a new weather bucket position is allowed and returns the remaining USD capacity
 * under cash, global exposure, per-city-day cap, and daily regional correlation cap.
 */
export function checkWeatherRisk(
  state: WeatherRiskState,
  candidate: { tokenId: string; stationKey: string; region: WeatherRegion; targetDate: string },
  limits: WeatherRiskLimits,
): WeatherRiskDecision {
  if (state.activeTokenIds.has(candidate.tokenId)) {
    return { ok: false, available: 0, reason: 'already positioned on bucket' };
  }
  if (state.drawdownPct >= limits.maxDrawdownPct) {
    return { ok: false, available: 0, reason: `drawdown ${(state.drawdownPct * 100).toFixed(1)}% >= limit` };
  }
  if (-state.dailyRealizedPnl >= limits.startingBankroll * limits.maxDailyLossPct) {
    return { ok: false, available: 0, reason: `daily loss $${(-state.dailyRealizedPnl).toFixed(2)} >= limit` };
  }

  const globalHeadroom = Math.max(0, state.equity * limits.maxOpenExposurePct - state.openExposure);
  if (globalHeadroom < limits.minStakeUsd) {
    return { ok: false, available: 0, reason: `open exposure cap reached ($${state.openExposure.toFixed(2)})` };
  }

  const cityKey = `${candidate.stationKey}:${candidate.targetDate}`;
  const cityUsed = state.cityDayExposure.get(cityKey) ?? 0;
  const cityHeadroom = Math.max(0, limits.maxCityDayExposureUsd - cityUsed);
  if (cityHeadroom < limits.minStakeUsd) {
    return { ok: false, available: 0, reason: `city-day cap reached for ${cityKey} ($${cityUsed.toFixed(2)}/$${limits.maxCityDayExposureUsd})` };
  }

  const regKey = `${candidate.region}:${candidate.targetDate}`;
  const regUsed = state.regionDayExposure.get(regKey) ?? 0;
  const regHeadroom = Math.max(0, limits.maxRegionalExposureUsd - regUsed);
  if (regHeadroom < limits.minStakeUsd) {
    return {
      ok: false,
      available: 0,
      reason: `regional correlation cap reached for ${regKey} ($${regUsed.toFixed(2)}/$${limits.maxRegionalExposureUsd})`,
    };
  }

  const available = Math.min(state.cash, globalHeadroom, cityHeadroom, regHeadroom, limits.maxStakeUsd);
  if (available < limits.minStakeUsd) {
    return { ok: false, available: 0, reason: `available capacity $${available.toFixed(2)} below min $${limits.minStakeUsd}` };
  }
  return { ok: true, available };
}

/** Pure immutable update after opening a weather trade or placing a resting maker order. */
export function applyWeatherOpen(state: WeatherRiskState, item: WeatherOpenExposureItem): WeatherRiskState {
  const activeTokenIds = new Set(state.activeTokenIds);
  activeTokenIds.add(item.tokenId);

  const cityDayExposure = new Map(state.cityDayExposure);
  const cityKey = `${item.stationKey}:${item.targetDate}`;
  cityDayExposure.set(cityKey, (cityDayExposure.get(cityKey) ?? 0) + item.cost);

  const regionDayExposure = new Map(state.regionDayExposure);
  const regKey = `${item.region}:${item.targetDate}`;
  regionDayExposure.set(regKey, (regionDayExposure.get(regKey) ?? 0) + item.cost);

  return {
    ...state,
    cash: Math.max(0, state.cash - item.cost),
    openExposure: state.openExposure + item.cost,
    activeTokenIds,
    cityDayExposure,
    regionDayExposure,
  };
}
