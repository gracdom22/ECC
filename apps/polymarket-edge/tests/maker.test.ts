import { describe, expect, it } from 'vitest';
import { applyPrints, makerQuote, pickMakerCandidate, reviewOrder, sharesFor } from '../src/engine/maker.js';
import type { PmToken } from '../src/types.js';

const cfg = { minEdge: 0.02, maxEdge: 0.15, maxBelowBid: 0.02 };
const token = (over: Partial<PmToken> = {}): PmToken => ({
  marketId: 'm1',
  conditionId: 'c1',
  question: 'q',
  tokenId: 't1',
  outcomeIndex: 0,
  outcomeLabel: 'Yes',
  selection: { kind: 'team', teamIndex: 0 },
  negate: false,
  gammaAsk: 0.54,
  fees: { rate: 0.03, exponent: 1 },
  acceptingOrders: true,
  tickSize: 0.01,
  ...over,
});

describe('makerQuote', () => {
  it('rests at the highest tick that still clears the minimum EV after the maker fee, with no taker fee', () => {
    const q = makerQuote(0.55, token(), { bestBid: 0.5, bestAsk: 0.56 }, cfg);
    expect(q).toMatchObject({ ok: true, limit: 0.53, fee: 0 });
    if (q.ok) expect(q.ev).toBeCloseTo(0.55 / 0.53 - 1, 10);
  });

  it('stays post-only: one tick below the best ask', () => {
    expect(makerQuote(0.55, token(), { bestBid: 0.5, bestAsk: 0.52 }, cfg)).toMatchObject({ ok: true, limit: 0.51 });
  });

  it('accounts for a maker fee schedule (Kalshi style)', () => {
    const kalshi = token({ makerFees: { rate: 0.0175, exponent: 1 } });
    expect(makerQuote(0.55, kalshi, { bestBid: 0.5, bestAsk: 0.6 }, cfg)).toMatchObject({ ok: true, limit: 0.53 });
    const q = makerQuote(0.545, kalshi, { bestBid: 0.5, bestAsk: 0.6 }, cfg);
    expect(q).toMatchObject({ ok: true, limit: 0.52 });
    if (q.ok) expect(q.fee).toBeCloseTo(0.0175 * 0.52 * 0.48, 10);
  });

  it('supports sub-cent ticks', () => {
    expect(makerQuote(0.55, token({ tickSize: 0.001 }), { bestBid: 0.5, bestAsk: 0.6 }, cfg)).toMatchObject({ ok: true, limit: 0.539 });
  });

  it('refuses orders far below the bid (they would never fill)', () => {
    expect(makerQuote(0.55, token(), { bestBid: 0.6, bestAsk: 0.62 }, cfg)).toMatchObject({ ok: false, status: 'too_far_from_book' });
  });

  it('applies the same sanity cap as the taker on the visible ask', () => {
    expect(makerQuote(0.8, token(), { bestBid: 0.58, bestAsk: 0.6 }, cfg)).toMatchObject({ ok: false, status: 'suspect_edge' });
  });

  it('needs a two-sided book and a positive price', () => {
    expect(makerQuote(0.55, token(), { bestBid: null, bestAsk: 0.6 }, cfg)).toMatchObject({ ok: false, status: 'wide_spread' });
    expect(makerQuote(0.55, token(), { bestBid: 0.5, bestAsk: null }, cfg)).toMatchObject({ ok: false, status: 'wide_spread' });
    expect(makerQuote(0.01, token(), { bestBid: 0.01, bestAsk: 0.02 }, cfg)).toMatchObject({ ok: false, status: 'below_threshold' });
  });

  it('rejects markets not accepting orders', () => {
    expect(makerQuote(0.55, token({ acceptingOrders: false }), { bestBid: 0.5, bestAsk: 0.56 }, cfg)).toMatchObject({ ok: false, status: 'not_accepting' });
  });
});

describe('pickMakerCandidate', () => {
  it('prefers the order closest to the bid (most likely to fill), then the higher EV', () => {
    const a = { id: 'a', quote: { limit: 0.5, ev: 0.05 }, bestBid: 0.52 };
    const b = { id: 'b', quote: { limit: 0.3, ev: 0.03 }, bestBid: 0.29 };
    const c = { id: 'c', quote: { limit: 0.31, ev: 0.04 }, bestBid: 0.3 };
    expect(pickMakerCandidate([a, b, c])?.id).toBe('c');
    expect(pickMakerCandidate([])).toBeNull();
  });
});

describe('sharesFor', () => {
  it('floors to the venue size step and enforces the minimum order size', () => {
    expect(sharesFor(10, 0.53, { sizeStep: 0.01, minOrderSize: 5 })).toBe(18.86);
    expect(sharesFor(10, 0.53, { sizeStep: 1, minOrderSize: 1 })).toBe(18);
    expect(sharesFor(2, 0.53, { sizeStep: 0.01, minOrderSize: 5 })).toBe(0);
  });
});

describe('applyPrints', () => {
  const order = { limitPrice: 0.53, sizeShares: 20, filledShares: 0, lastPrintTs: 1000 };

  it('fills only from prints at or through the limit after placement, capped by traded size', () => {
    const prints = [
      { ts: 999, price: 0.5, size: 100 },
      { ts: 1001, price: 0.54, size: 50 },
      { ts: 1002, price: 0.53, size: 5 },
      { ts: 1003, price: 0.52, size: 30 },
      { ts: 1011, price: 0.4, size: 100 },
    ];
    expect(applyPrints(order, prints, 1010)).toEqual({ filledShares: 20, lastPrintTs: 1003, added: 20 });
  });

  it('accumulates partial fills and never counts a print twice', () => {
    const first = applyPrints(order, [{ ts: 1002, price: 0.53, size: 5 }], 2000);
    expect(first).toEqual({ filledShares: 5, lastPrintTs: 1002, added: 5 });
    const again = applyPrints({ ...order, ...first }, [{ ts: 1002, price: 0.53, size: 5 }, { ts: 1005, price: 0.6, size: 9 }], 2000);
    expect(again).toEqual({ filledShares: 5, lastPrintTs: 1005, added: 0 });
  });
});

describe('reviewOrder', () => {
  const ok = (limit: number) => ({ ok: true as const, limit, fee: 0, cost: limit, ev: 0.03, takerEv: 0 });
  it('keeps, reprices or cancels when the fair price moves', () => {
    expect(reviewOrder({ limitPrice: 0.53, filledShares: 0 }, ok(0.53))).toBe('keep');
    expect(reviewOrder({ limitPrice: 0.53, filledShares: 0 }, ok(0.55))).toBe('reprice');
    expect(reviewOrder({ limitPrice: 0.53, filledShares: 3 }, ok(0.5))).toBe('cancel');
    expect(reviewOrder({ limitPrice: 0.53, filledShares: 0 }, { ok: false, status: 'below_threshold', reason: 'x' })).toBe('cancel');
  });
});
