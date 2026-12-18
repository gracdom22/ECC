import { feePerShare, type FeeSchedule } from '../math/edge.js';
import type { OrderLevel } from '../types.js';

export interface SimulatedFill {
  shares: number;
  /** Volume-weighted average share price, excluding fees. */
  avgPrice: number;
  fees: number;
  /** Total USD spent including fees. */
  cost: number;
  worstPrice: number;
  levels: number;
}

const EPS = 1e-9;

/** Total all-in USD available on the ask book within `maxSlippage` of the best ask and at or below `maxCostPerShare`. */
export function askDepthWithin(asks: readonly OrderLevel[], fees: FeeSchedule, maxSlippage: number, maxCostPerShare = 1): number {
  const sorted = [...asks].sort((a, b) => a.price - b.price);
  const best = sorted[0];
  if (!best) return 0;
  const priceCeiling = best.price + maxSlippage + EPS;
  let usd = 0;
  for (const level of sorted) {
    if (level.price > priceCeiling) break;
    const unitCost = level.price + feePerShare(level.price, fees);
    if (unitCost > maxCostPerShare + EPS) break;
    if (level.size > 0) usd += level.size * unitCost;
  }
  return usd;
}

/** Total USD resting on the bid book within `maxSlippage` of the best bid. */
export function bidDepthWithin(bids: readonly OrderLevel[], maxSlippage: number): number {
  const sorted = [...bids].sort((a, b) => b.price - a.price);
  const best = sorted[0];
  if (!best) return 0;
  const priceFloor = best.price - maxSlippage - EPS;
  let usd = 0;
  for (const level of sorted) {
    if (level.price < priceFloor) break;
    if (level.size > 0) usd += level.size * level.price;
  }
  return usd;
}

/**
 * Walks the ask side like a marketable limit order: buys cheapest levels first,
 * never paying more than `maxCostPerShare` (price + fee), never above `maxPrice`,
 * and never spending more than `budget`.
 */
export function simulateBuy(asks: readonly OrderLevel[], budget: number, fees: FeeSchedule, maxCostPerShare = 1, maxPrice = 1): SimulatedFill | null {
  let remaining = budget;
  let shares = 0;
  let spentPrice = 0;
  let spentFees = 0;
  let worstPrice = 0;
  let levels = 0;
  for (const level of [...asks].sort((a, b) => a.price - b.price)) {
    if (remaining <= 1e-9) break;
    if (level.price > maxPrice + EPS) break;
    const fee = feePerShare(level.price, fees);
    const unitCost = level.price + fee;
    if (unitCost > maxCostPerShare) break;
    const take = Math.min(level.size, remaining / unitCost);
    if (take <= 0) continue;
    shares += take;
    spentPrice += take * level.price;
    spentFees += take * fee;
    remaining -= take * unitCost;
    worstPrice = level.price;
    levels++;
  }
  if (shares <= 0) return null;
  return {
    shares,
    avgPrice: spentPrice / shares,
    fees: spentFees,
    cost: spentPrice + spentFees,
    worstPrice,
    levels,
  };
}
