import { feePerShare, NO_FEES } from '../math/edge.js';
import type { OrderLevel, PmToken } from '../types.js';
import type { SignalStatus } from './signals.js';

export type MakerFillMode = 'touch' | 'queue';

export interface MakerConfig {
  minEdge: number;
  /** Sanity cap, checked on what a taker would earn at the visible ask. */
  maxEdge: number;
  /** Do not rest more than this below the best bid: such orders essentially never fill. */
  maxBelowBid: number;
}

export type MakerQuote =
  | { ok: true; limit: number; fee: number; cost: number; ev: number; takerEv: number }
  | { ok: false; status: SignalStatus | 'too_far_from_book'; reason: string };

const EPS = 1e-9;
const roundPrice = (x: number) => Math.round(x * 1e6) / 1e6;

export function makerFeePerShare(price: number, token: PmToken): number {
  return feePerShare(price, token.makerFees ?? NO_FEES);
}

/**
 * Resting buy limit priced off the sharp fair: the highest tick whose all-in cost (limit plus maker fee)
 * still clears the minimum EV, kept strictly below the best ask so it never crosses (post-only).
 */
export function makerQuote(fairProb: number, token: PmToken, book: { bestBid: number | null; bestAsk: number | null }, cfg: MakerConfig): MakerQuote {
  if (!token.acceptingOrders) return { ok: false, status: 'not_accepting', reason: 'market not accepting orders' };
  if (book.bestBid === null || book.bestAsk === null) return { ok: false, status: 'wide_spread', reason: 'no two-sided book' };
  const tick = token.tickSize ?? 0.01;
  const takerEv = fairProb / (book.bestAsk + feePerShare(book.bestAsk, token.fees)) - 1;
  if (takerEv > cfg.maxEdge) return { ok: false, status: 'suspect_edge', reason: `EV ${(takerEv * 100).toFixed(1)}% at the ask is above the sanity cap` };

  const maxCost = fairProb / (1 + cfg.minEdge);
  let ticks = Math.min(Math.floor(maxCost / tick + EPS), Math.round(book.bestAsk / tick) - 1);
  while (ticks > 0 && ticks * tick + makerFeePerShare(ticks * tick, token) > maxCost + EPS) ticks--;
  if (ticks <= 0) return { ok: false, status: 'below_threshold', reason: 'no price clears the minimum EV' };

  const limit = roundPrice(ticks * tick);
  if (limit < book.bestBid - cfg.maxBelowBid - EPS) {
    return { ok: false, status: 'too_far_from_book', reason: `limit ${limit} is more than ${cfg.maxBelowBid} below the bid ${book.bestBid}` };
  }
  const fee = makerFeePerShare(limit, token);
  const cost = limit + fee;
  return { ok: true, limit, fee, cost, ev: fairProb / cost - 1, takerEv };
}

/** One order per event: the token whose limit sits closest to (or above) the bid fills most often. */
export function pickMakerCandidate<T extends { quote: { limit: number; ev: number }; bestBid: number }>(candidates: readonly T[]): T | null {
  let best: T | null = null;
  for (const c of candidates) {
    if (!best) {
      best = c;
      continue;
    }
    const d = c.quote.limit - c.bestBid - (best.quote.limit - best.bestBid);
    if (d > EPS || (Math.abs(d) <= EPS && c.quote.ev > best.quote.ev)) best = c;
  }
  return best;
}

export function sharesFor(stake: number, costPerShare: number, venue: { sizeStep: number; minOrderSize: number }): number {
  if (costPerShare <= 0) return 0;
  const units = Math.floor(stake / costPerShare / venue.sizeStep + EPS);
  const shares = roundPrice(units * venue.sizeStep);
  return shares >= venue.minOrderSize ? shares : 0;
}

export interface Print {
  /** Epoch seconds. */
  ts: number;
  price: number;
  size: number;
}

/**
 * Conservative fill rule: only public prints on our exact token, after the order was placed (and after
 * the last print already counted), at or through our limit. Fills are capped by the printed size.
 */
export function applyPrints(
  order: { limitPrice: number; sizeShares: number; filledShares: number; lastPrintTs: number },
  prints: readonly Print[],
  untilTs: number,
): { filledShares: number; lastPrintTs: number; added: number } {
  const fresh = prints.filter((p) => p.ts > order.lastPrintTs && p.ts <= untilTs);
  const traded = fresh.filter((p) => p.price <= order.limitPrice + EPS).reduce((s, p) => s + p.size, 0);
  const added = roundPrice(Math.min(Math.max(0, order.sizeShares - order.filledShares), traded));
  const lastPrintTs = fresh.reduce((m, p) => Math.max(m, p.ts), order.lastPrintTs);
  return { filledShares: roundPrice(order.filledShares + added), lastPrintTs, added };
}

export interface QueuePrintOrder {
  limitPrice: number;
  sizeShares: number;
  filledShares: number;
  lastPrintTs: number;
  queueAheadShares: number;
  queueConsumedShares: number;
}

export interface QueuePrintResult {
  filledShares: number;
  lastPrintTs: number;
  added: number;
  queueConsumedShares: number;
  fillReason: 'price_through' | 'queue_depleted' | null;
}

/** Resting bid shares already queued at `limitPrice` when our order joins the book (0 if we improve best bid). */
export function queueAheadAtPrice(bids: readonly OrderLevel[], limitPrice: number): number {
  return roundPrice(bids.filter((l) => Math.abs(l.price - limitPrice) <= EPS && l.size > 0).reduce((s, l) => s + l.size, 0));
}

/**
 * Realistic queue-aware maker fill rule:
 * - Strict price-through (`printPrice < limitPrice`): entire resting queue at `limitPrice` was swept -> full fill.
 * - At-price prints (`printPrice == limitPrice`): accumulate volume against `queueAheadShares`; only fill once
 *   cumulative volume at `limitPrice` reaches `queueAheadShares + sizeShares`.
 * Never fills on a shallow first touch at `best_bid` when resting depth sits ahead of us.
 */
export function applyPrintsQueue(order: QueuePrintOrder, prints: readonly Print[], untilTs: number): QueuePrintResult {
  const fresh = prints.filter((p) => p.ts > order.lastPrintTs && p.ts <= untilTs).sort((a, b) => a.ts - b.ts);
  let queueConsumed = order.queueConsumedShares;
  let filled = order.filledShares;
  let lastPrintTs = order.lastPrintTs;
  let fillReason: QueuePrintResult['fillReason'] = null;
  for (const p of fresh) {
    lastPrintTs = Math.max(lastPrintTs, p.ts);
    if (filled >= order.sizeShares - EPS) continue;
    if (p.price < order.limitPrice - EPS) {
      queueConsumed = Math.max(queueConsumed, order.queueAheadShares);
      filled = order.sizeShares;
      fillReason = 'price_through';
    } else if (Math.abs(p.price - order.limitPrice) <= EPS) {
      queueConsumed = roundPrice(queueConsumed + p.size);
      if (queueConsumed >= order.queueAheadShares + order.sizeShares - EPS) {
        filled = order.sizeShares;
        fillReason = 'queue_depleted';
      }
    }
  }
  return {
    filledShares: roundPrice(filled),
    lastPrintTs,
    added: roundPrice(filled - order.filledShares),
    queueConsumedShares: roundPrice(queueConsumed),
    fillReason,
  };
}

/** After a fresh sharp price: keep the order, move it (only if untouched), or pull it. */
export function reviewOrder(order: { limitPrice: number; filledShares: number }, fresh: MakerQuote): 'keep' | 'reprice' | 'cancel' {
  if (!fresh.ok) return 'cancel';
  if (Math.abs(fresh.limit - order.limitPrice) < EPS) return 'keep';
  return order.filledShares > 0 ? 'cancel' : 'reprice';
}
