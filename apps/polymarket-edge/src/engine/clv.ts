import { devig, type DevigMethod } from '../math/devig.js';
import type { BookOutcome } from '../types.js';

export interface ClvInput {
  closingFairProb: number;
  /** Entry price per share, before fees. */
  avgPrice: number;
  shares: number;
  /** Total paid including fees. */
  cost: number;
}

export interface ClvResult {
  closingFairProb: number;
  /** closing fair / entry price - 1: did we beat the sharp closing line? */
  clv: number;
  /** Expected return of the position valued at the closing line, net of fees. */
  closingEv: number;
}

export function computeClv(i: ClvInput): ClvResult {
  if (!(i.closingFairProb > 0 && i.closingFairProb < 1)) throw new Error(`closing fair out of range: ${i.closingFairProb}`);
  if (!(i.avgPrice > 0 && i.avgPrice < 1) || !(i.shares > 0) || !(i.cost > 0)) throw new Error('invalid trade for CLV');
  return {
    closingFairProb: i.closingFairProb,
    clv: i.closingFairProb / i.avgPrice - 1,
    closingEv: (i.closingFairProb * i.shares) / i.cost - 1,
  };
}

/** De-vigs a stored bookmaker snapshot. Null when the book is malformed (fail closed). */
export function fairFromOutcomes(outcomes: readonly BookOutcome[], method: DevigMethod): Map<string, number> | null {
  if (outcomes.length < 2 || new Set(outcomes.map((o) => o.name)).size !== outcomes.length) return null;
  try {
    const { fair } = devig(outcomes.map((o) => o.price), method);
    return new Map(outcomes.map((o, i) => [o.name, fair[i]!]));
  } catch {
    return null;
  }
}

export function closingFairForKey(closing: ReadonlyMap<string, number>, key: string, negate: boolean): number | null {
  const p = closing.get(key);
  if (p === undefined) return null;
  return negate ? 1 - p : p;
}

const TOL = 1e-6;

/**
 * For trades that did not record which bookmaker outcome they bet on: recover it from the
 * entry snapshot by matching the stored fair probability. Every reading consistent with the
 * entry must agree at the close, otherwise the trade is skipped.
 */
export function closingFairForEntry(entryFair: Readonly<Record<string, number>>, entryFairProb: number, closing: ReadonlyMap<string, number>): number | null {
  const readings: Array<[string, boolean]> = [];
  for (const [key, p] of Object.entries(entryFair)) {
    if (Math.abs(p - entryFairProb) < TOL) readings.push([key, false]);
    if (Math.abs(1 - p - entryFairProb) < TOL) readings.push([key, true]);
  }
  if (readings.length === 0) return null;
  const values = readings.map(([key, negate]) => closingFairForKey(closing, key, negate));
  if (values.some((v) => v === null)) return null;
  const first = values[0]!;
  return values.every((v) => Math.abs(v! - first) < TOL) ? first : null;
}

export interface SnapshotTiming {
  id: string;
  fetchedAt: string;
  commenceTime: string;
}

/** The closing line: the newest snapshot taken before both the game start and the bookmaker's own start time. */
export function pickClosingSnapshot<T extends SnapshotTiming>(snapshots: readonly T[], gameStart: string): T | null {
  const start = Date.parse(gameStart);
  const valid = snapshots.filter((s) => {
    const t = Date.parse(s.fetchedAt);
    return t < start && t < Date.parse(s.commenceTime);
  });
  valid.sort((a, b) => Date.parse(b.fetchedAt) - Date.parse(a.fetchedAt));
  return valid[0] ?? null;
}
