import type { TempUnit } from './stations.js';

export interface TempBucket {
  /** Original Polymarket label (e.g. "11°C", "5°C or below", "46-47°F", "56°F or higher"). */
  label: string;
  unit: TempUnit;
  /** Inclusive lower integer bound in `unit`, or null for lower-tail ("X or below"). */
  minInt: number | null;
  /** Inclusive upper integer bound in `unit`, or null for upper-tail ("X or higher"). */
  maxInt: number | null;
}

/**
 * Standard normal CDF Φ(z) using Abramowitz & Stegun 7.1.26 erf approximation
 * (max absolute error < 1.5e-7).
 */
export function normalCdf(z: number): number {
  if (!Number.isFinite(z)) return z > 0 ? 1 : 0;
  const x = z / Math.SQRT2;
  const sign = x < 0 ? -1 : 1;
  const ax = Math.abs(x);
  const t = 1 / (1 + 0.3275911 * ax);
  const poly =
    (((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t) * Math.exp(-ax * ax);
  const erf = sign * (1 - poly);
  return 0.5 * (1 + erf);
}

/**
 * Parses a Polymarket daily highest-temperature bucket title/label into exact integer bounds.
 * Supports negative temperatures (ASCII hyphen `-` and Unicode minus `−`), °C and °F,
 * single-value buckets ("6°C"), range buckets ("46-47°F", "-2--1°F"), and tail buckets
 * ("5°C or below", "15°C or higher", "15°C or above").
 */
export function parseTempBucket(rawLabel: string): TempBucket | null {
  const s = rawLabel.trim().replace(/\u2212|\u2013|\u2014/g, '-');

  // Lower tail: "5°C or below" / "-4°C or lower" / "37°F or below"
  let m = s.match(/^(-?\d+)\s*°?\s*([CF])\s+or\s+(?:below|lower|less)$/i);
  if (m) {
    return { label: rawLabel, unit: m[2]!.toUpperCase() as TempUnit, minInt: null, maxInt: Number(m[1]) };
  }

  // Upper tail: "15°C or higher" / "56°F or above"
  m = s.match(/^(-?\d+)\s*°?\s*([CF])\s+or\s+(?:higher|above|more)$/i);
  if (m) {
    return { label: rawLabel, unit: m[2]!.toUpperCase() as TempUnit, minInt: Number(m[1]), maxInt: null };
  }

  // Range: "46-47°F" or "-4--3°F" or "46 to 47°F"
  m = s.match(/^(-?\d+)\s*(?:-|to)\s*(-?\d+)\s*°?\s*([CF])$/i);
  if (m) {
    const a = Number(m[1]);
    const b = Number(m[2]);
    return { label: rawLabel, unit: m[3]!.toUpperCase() as TempUnit, minInt: Math.min(a, b), maxInt: Math.max(a, b) };
  }

  // Single integer: "6°C" or "-1°C"
  m = s.match(/^(-?\d+)\s*°?\s*([CF])$/i);
  if (m) {
    const v = Number(m[1]);
    return { label: rawLabel, unit: m[2]!.toUpperCase() as TempUnit, minInt: v, maxInt: v };
  }

  // Fallback: extract from full Polymarket question phrasing such as
  // "Will the highest temperature in London be 11°C on December 19?" or
  // "Will the highest temperature in NYC be between 46-47°F on December 19?"
  m = s.match(/be\s+(-?\d+)\s*°\s*([CF])\s+or\s+(below|lower|higher|above)/i);
  if (m) {
    const v = Number(m[1]);
    const unit = m[2]!.toUpperCase() as TempUnit;
    const isLow = /below|lower/i.test(m[3]!);
    return { label: rawLabel, unit, minInt: isLow ? null : v, maxInt: isLow ? v : null };
  }
  m = s.match(/between\s+(-?\d+)\s*(?:-|and|to)\s*(-?\d+)\s*°\s*([CF])/i);
  if (m) {
    const a = Number(m[1]);
    const b = Number(m[2]);
    return { label: rawLabel, unit: m[3]!.toUpperCase() as TempUnit, minInt: Math.min(a, b), maxInt: Math.max(a, b) };
  }
  m = s.match(/be\s+(-?\d+)\s*°\s*([CF])\b/i);
  if (m) {
    const v = Number(m[1]);
    return { label: rawLabel, unit: m[2]!.toUpperCase() as TempUnit, minInt: v, maxInt: v };
  }

  return null;
}

/** True if a settled integer temperature (already rounded per Polymarket rules) falls inside `bucket`. */
export function bucketContainsInt(bucket: TempBucket, settledInt: number): boolean {
  if (bucket.minInt !== null && settledInt < bucket.minInt) return false;
  if (bucket.maxInt !== null && settledInt > bucket.maxInt) return false;
  return true;
}

/**
 * Exact probability that a Normal(muC, sigmaC^2) daily max temperature lands in `bucket`
 * after applying Polymarket's exact conversion and round-half-up rule:
 *   - Integer `k` owns the half-open interval `[k - 0.5, k + 0.5)` in the bucket's native unit.
 *   - Lower tail `<= maxInt` owns `(-inf, maxInt + 0.5)`.
 *   - Upper tail `>= minInt` owns `[minInt - 0.5, +inf)`.
 *   - Range `[minInt, maxInt]` owns `[minInt - 0.5, maxInt + 0.5)`.
 */
export function bucketProbability(bucket: TempBucket, muC: number, sigmaC: number): number {
  if (!(sigmaC > 0) || !Number.isFinite(muC) || !Number.isFinite(sigmaC)) {
    throw new Error(`Invalid Normal parameters: muC=${muC}, sigmaC=${sigmaC}`);
  }
  const mu = bucket.unit === 'F' ? (muC * 9) / 5 + 32 : muC;
  const sigma = bucket.unit === 'F' ? (sigmaC * 9) / 5 : sigmaC;

  const upper = bucket.maxInt === null ? 1 : normalCdf((bucket.maxInt + 0.5 - mu) / sigma);
  const lower = bucket.minInt === null ? 0 : normalCdf((bucket.minInt - 0.5 - mu) / sigma);
  return Math.max(0, Math.min(1, upper - lower));
}

/**
 * Builds standard Polymarket-style 11-bucket grids centered on `centerInt` (used for
 * realistic out-of-sample multi-class Brier / log-loss evaluation):
 *   - °C: 11 buckets of width 1°C: [c-5 or below, c-4, ..., c+4, c+5 or higher]
 *   - °F: 11 buckets of width 2°F: [even-9 or below, (even-8)-(even-7), ..., even+10 or higher]
 */
export function buildEvaluationBuckets(centerInt: number, unit: TempUnit): TempBucket[] {
  if (unit === 'C') {
    const lo = centerInt - 5;
    const hi = centerInt + 5;
    const buckets: TempBucket[] = [{ label: `${lo}°C or below`, unit: 'C', minInt: null, maxInt: lo }];
    for (let t = lo + 1; t < hi; t++) buckets.push({ label: `${t}°C`, unit: 'C', minInt: t, maxInt: t });
    buckets.push({ label: `${hi}°C or higher`, unit: 'C', minInt: hi, maxInt: null });
    return buckets;
  }
  // °F uses 2-degree interior brackets (e.g. 40-41, 42-43, ...), anchored on an even start.
  const evenCenter = Math.floor(centerInt / 2) * 2;
  const firstInterior = evenCenter - 8;
  const buckets: TempBucket[] = [{ label: `${firstInterior - 1}°F or below`, unit: 'F', minInt: null, maxInt: firstInterior - 1 }];
  for (let i = 0; i < 9; i++) {
    const a = firstInterior + i * 2;
    const b = a + 1;
    buckets.push({ label: `${a}-${b}°F`, unit: 'F', minInt: a, maxInt: b });
  }
  const topStart = firstInterior + 18;
  buckets.push({ label: `${topStart}°F or higher`, unit: 'F', minInt: topStart, maxInt: null });
  return buckets;
}
