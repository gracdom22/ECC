import { describe, expect, it } from 'vitest';
import { closingFairForEntry, closingFairForKey, computeClv, fairFromOutcomes, pickClosingSnapshot } from '../src/engine/clv.js';

describe('computeClv', () => {
  it('compares the closing fair probability with the entry price and the all-in cost', () => {
    const r = computeClv({ closingFairProb: 0.55, avgPrice: 0.5, shares: 20, cost: 10.2 });
    expect(r.clv).toBeCloseTo(0.1, 10);
    expect(r.closingEv).toBeCloseTo((0.55 * 20) / 10.2 - 1, 10);
  });

  it('is negative when the line moved against the bet', () => {
    expect(computeClv({ closingFairProb: 0.45, avgPrice: 0.5, shares: 10, cost: 5 }).clv).toBeCloseTo(-0.1, 10);
  });

  it('rejects impossible inputs', () => {
    expect(() => computeClv({ closingFairProb: 1, avgPrice: 0.5, shares: 1, cost: 1 })).toThrow();
    expect(() => computeClv({ closingFairProb: 0.5, avgPrice: 0, shares: 1, cost: 1 })).toThrow();
  });
});

describe('fairFromOutcomes', () => {
  it('de-vigs raw decimal odds into fair probabilities keyed by outcome', () => {
    const fair = fairFromOutcomes([{ name: 'A', price: 1.9 }, { name: 'B', price: 1.9 }], 'power')!;
    expect(fair.get('A')).toBeCloseTo(0.5, 6);
    expect(fair.get('B')).toBeCloseTo(0.5, 6);
  });

  it('fails closed on malformed books', () => {
    expect(fairFromOutcomes([{ name: 'A', price: 1.9 }], 'power')).toBeNull();
    expect(fairFromOutcomes([{ name: 'A', price: 1.9 }, { name: 'A', price: 2 }], 'power')).toBeNull();
    expect(fairFromOutcomes([{ name: 'A', price: 0.9 }, { name: 'B', price: 2 }], 'power')).toBeNull();
  });
});

describe('closingFairForKey', () => {
  const closing = new Map([['Miami Heat', 0.6], ['Orlando Magic', 0.4]]);
  it('reads the selection, inverting for No tokens', () => {
    expect(closingFairForKey(closing, 'Miami Heat', false)).toBe(0.6);
    expect(closingFairForKey(closing, 'Miami Heat', true)).toBeCloseTo(0.4, 12);
    expect(closingFairForKey(closing, 'Draw', false)).toBeNull();
  });
});

describe('closingFairForEntry', () => {
  it('finds the selection from the entry snapshot when the trade did not store it', () => {
    const entry = { 'Miami Heat': 0.55, 'Orlando Magic': 0.45 };
    const closing = new Map([['Miami Heat', 0.6], ['Orlando Magic', 0.4]]);
    expect(closingFairForEntry(entry, 0.55, closing)).toBe(0.6);
  });

  it('accepts the two equivalent readings of a two-way market', () => {
    const entry = { Home: 0.6, Away: 0.4 };
    const closing = new Map([['Home', 0.62], ['Away', 0.38]]);
    expect(closingFairForEntry(entry, 0.6, closing)).toBeCloseTo(0.62, 12);
  });

  it('handles No tokens in three-way markets', () => {
    const entry = { Home: 0.45, Draw: 0.25, Away: 0.3 };
    const closing = new Map([['Home', 0.45], ['Draw', 0.3], ['Away', 0.25]]);
    expect(closingFairForEntry(entry, 0.7, closing)).toBeCloseTo(0.75, 12);
  });

  it('refuses ambiguous or unknown selections', () => {
    const entry = { Home: 0.4, Draw: 0.2, Away: 0.4 };
    const closing = new Map([['Home', 0.5], ['Draw', 0.2], ['Away', 0.3]]);
    expect(closingFairForEntry(entry, 0.4, closing)).toBeNull();
    expect(closingFairForEntry(entry, 0.33, closing)).toBeNull();
    expect(closingFairForEntry({ Home: 0.5, Away: 0.5 }, 0.5, new Map([['Home', 0.5]]))).toBeNull();
  });
});

describe('pickClosingSnapshot', () => {
  const snaps = [
    { id: '3', fetchedAt: '2026-11-01T19:50:00Z', commenceTime: '2026-11-01T20:00:00Z' },
    { id: '2', fetchedAt: '2026-11-01T18:00:00Z', commenceTime: '2026-11-01T20:00:00Z' },
    { id: '1', fetchedAt: '2026-11-01T12:00:00Z', commenceTime: '2026-11-01T20:00:00Z' },
  ];

  it('takes the last snapshot fetched before the game started', () => {
    expect(pickClosingSnapshot(snaps, '2026-11-01T20:00:00Z')?.id).toBe('3');
  });

  it('ignores snapshots fetched after kickoff or after the bookmaker start time', () => {
    expect(pickClosingSnapshot(snaps, '2026-11-01T19:00:00Z')?.id).toBe('2');
    const late = [{ id: '9', fetchedAt: '2026-11-01T19:59:00Z', commenceTime: '2026-11-01T19:55:00Z' }, ...snaps.slice(1)];
    expect(pickClosingSnapshot(late, '2026-11-01T20:00:00Z')?.id).toBe('2');
    expect(pickClosingSnapshot([], '2026-11-01T20:00:00Z')).toBeNull();
  });
});
