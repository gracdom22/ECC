export function daysLeftInMonth(now: Date): number {
  const end = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 0));
  return end.getUTCDate() - now.getUTCDate() + 1;
}

export interface BudgetInput {
  now: Date;
  monthlyBudget: number;
  reserve: number;
  /** Days of average spend that may be used ahead of the even pace (lets a busy weekend borrow from quiet days). */
  burstDays: number;
  usedThisMonth: number;
  /** Last `x-requests-remaining` from The Odds API, only if seen this month. */
  apiRemaining: number | null;
}

export type BudgetState = 'enabled' | 'paced' | 'exhausted';

export interface Budget {
  /** Credits that may be spent now on regular refreshes. */
  available: number;
  /** Credits left this month after the reserve; closing-line fetches may use these even when paced. */
  pool: number;
  usable: number;
  state: BudgetState;
}

/**
 * Monthly Odds API budget paced along the month. Unused credits roll forward to later days instead
 * of being lost to a fixed daily cap, and spending can never pass the budget or the API's own count.
 */
export function oddsBudget(b: BudgetInput): Budget {
  const usable = Math.max(0, b.monthlyBudget - b.reserve);
  let pool = usable - b.usedThisMonth;
  if (b.apiRemaining !== null) pool = Math.min(pool, b.apiRemaining - b.reserve);
  pool = Math.max(0, pool);
  const monthStart = Date.UTC(b.now.getUTCFullYear(), b.now.getUTCMonth(), 1);
  const monthEnd = Date.UTC(b.now.getUTCFullYear(), b.now.getUTCMonth() + 1, 1);
  const daysInMonth = (monthEnd - monthStart) / 86_400_000;
  const elapsed = (b.now.getTime() - monthStart) / (monthEnd - monthStart);
  const paceLine = usable * elapsed + (b.burstDays * usable) / daysInMonth;
  const available = Math.max(0, Math.min(pool, Math.floor(paceLine - b.usedThisMonth)));
  const state: BudgetState = pool <= 0 ? 'exhausted' : available <= 0 ? 'paced' : 'enabled';
  return { available, pool, usable, state };
}

/** The API quota resets on the 1st, so a reading from an earlier month says nothing about this one. */
export function quotaForMonth(q: { remaining: number; at: string } | null, now: Date): number | null {
  if (!q) return null;
  const at = new Date(q.at);
  return at.getUTCFullYear() === now.getUTCFullYear() && at.getUTCMonth() === now.getUTCMonth() ? q.remaining : null;
}

/** Spare credits buy fresher sharp prices: refresh faster when the budget can afford it. */
export function effectiveRefreshHours(baseHours: number, minHours: number, available: number, demandSports: number, costPerFetch = 1): number {
  if (demandSports <= 0) return baseHours;
  const ratio = available / (demandSports * costPerFetch);
  if (ratio >= 4) return Math.min(baseHours, minHours);
  if (ratio >= 2) return Math.min(baseHours, Math.max(minHours, baseHours / 2));
  return baseHours;
}

export interface SportDemand {
  sportKey: string;
  nextStart: string;
  lastFetch: string | null;
  /** Credits one request costs for this sport (defaults to opts.costPerFetch ?? 1). */
  cost?: number;
}

export interface RefreshTier {
  /** Applies while the sport's next game starts within this many minutes. */
  withinMin: number;
  everyMin: number;
}

/** "30:5,120:15,360:60": refresh every 5 min inside 30 min of kickoff, every 15 inside 2 h, hourly inside 6 h. */
export function parseRefreshTiers(raw: string): RefreshTier[] {
  if (!raw.trim()) return [];
  const tiers = raw.split(',').map((part) => {
    const m = /^\s*(\d+(?:\.\d+)?)\s*:\s*(\d+(?:\.\d+)?)\s*$/.exec(part);
    const tier = m ? { withinMin: Number(m[1]), everyMin: Number(m[2]) } : null;
    if (!tier || !(tier.withinMin > 0) || !(tier.everyMin > 0)) throw new Error(`Invalid ODDS_REFRESH_TIERS entry "${part.trim()}": expected minutes-to-kickoff:refresh-minutes, e.g. 30:5`);
    return tier;
  });
  return tiers.sort((a, b) => a.withinMin - b.withinMin);
}

/** Refresh interval for a sport whose next game is `minutesToStart` away; tiers can only shorten the base interval. */
export function refreshMinutesFor(minutesToStart: number, baseMinutes: number, tiers: readonly RefreshTier[]): number {
  if (!(minutesToStart > 0)) return baseMinutes;
  const tier = tiers.find((t) => minutesToStart <= t.withinMin);
  return tier ? Math.min(tier.everyMin, baseMinutes) : baseMinutes;
}

/** Scans start on a timer, so a fetch due "every 5 min" can come up a few seconds early. */
const TIER_SLACK_MS = 60_000;

export interface FetchPlanOptions {
  tiers?: readonly RefreshTier[];
  /** Credits one request costs: markets x regions. */
  costPerFetch?: number;
  /** Optional per-sport credit costs (overrides costPerFetch when present). */
  costBySport?: ReadonlyMap<string, number>;
}

/** Sports due for a refresh, soonest game first, limited to the credits available. Closing-line fetches go first. */
export function pickSportsToFetch(demand: readonly SportDemand[], now: Date, refreshHours: number, credits: number, closing: readonly string[] = [], opts: FetchPlanOptions = {}): string[] {
  const tiers = opts.tiers ?? [];
  const defaultCost = Math.max(1, opts.costPerFetch ?? 1);
  const demandCost = new Map(demand.filter((d) => d.cost !== undefined).map((d) => [d.sportKey, Math.max(1, d.cost!)]));
  const costOf = (sportKey: string) => Math.max(1, opts.costBySport?.get(sportKey) ?? demandCost.get(sportKey) ?? defaultCost);
  const isDue = (d: SportDemand) => {
    if (!d.lastFetch) return true;
    const elapsed = now.getTime() - Date.parse(d.lastFetch);
    if (tiers.length === 0) return elapsed >= refreshHours * 3600_000;
    const every = refreshMinutesFor((Date.parse(d.nextStart) - now.getTime()) / 60_000, refreshHours * 60, tiers);
    return elapsed >= every * 60_000 - TIER_SLACK_MS;
  };
  const due = demand.filter((d) => !closing.includes(d.sportKey) && isDue(d));
  due.sort((a, b) => Date.parse(a.nextStart) - Date.parse(b.nextStart));
  const picked: string[] = [];
  let spent = 0;
  for (const sportKey of [...closing, ...due.map((d) => d.sportKey)]) {
    const c = costOf(sportKey);
    if (spent + c > credits) continue;
    picked.push(sportKey);
    spent += c;
  }
  return picked;
}

export interface ClosingTargetLike {
  sportKey: string;
  startTime: string;
}

/**
 * One extra fetch per sport shortly before kickoff, only for games carrying an open bet or
 * resting order, so every bet gets a near-closing sharp price for CLV.
 */
export function closingSportsDue(targets: readonly ClosingTargetLike[], now: Date, windowMin: number, lastFetch: ReadonlyMap<string, string | null>): string[] {
  const soonest = new Map<string, number>();
  for (const t of targets) {
    const start = Date.parse(t.startTime);
    const minutes = (start - now.getTime()) / 60_000;
    if (!(minutes > 0 && minutes <= windowMin)) continue;
    const last = lastFetch.get(t.sportKey);
    if (last && Date.parse(last) >= start - windowMin * 60_000) continue;
    soonest.set(t.sportKey, Math.min(soonest.get(t.sportKey) ?? Infinity, start));
  }
  return [...soonest.entries()].sort((a, b) => a[1] - b[1]).map(([k]) => k);
}
