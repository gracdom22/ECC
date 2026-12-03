import { describe, expect, it } from 'vitest';
import { closingSportsDue, daysLeftInMonth, effectiveRefreshHours, oddsBudget, pickSportsToFetch, quotaForMonth } from '../src/budget.js';

describe('daysLeftInMonth', () => {
  it('counts today', () => {
    expect(daysLeftInMonth(new Date('2026-10-16T05:00:00Z'))).toBe(16);
    expect(daysLeftInMonth(new Date('2026-10-31T23:00:00Z'))).toBe(1);
    expect(daysLeftInMonth(new Date('2026-02-01T00:00:00Z'))).toBe(28);
  });
});

describe('oddsBudget', () => {
  const base = { monthlyBudget: 500, reserve: 5, burstDays: 2, apiRemaining: null };

  it('reproduces the 3 Dec outage: the old daily cap said "exhausted" with 365+ credits left; pacing keeps fetching', () => {
    const now = new Date('2026-12-03T15:00:00Z');
    const b = oddsBudget({ ...base, now, usedThisMonth: 35, apiRemaining: 466 });
    expect(b.state).toBe('enabled');
    expect(b.available).toBeGreaterThan(30);
    expect(b.pool).toBe(460);
  });

  it('paces spending along the month with a burst allowance, then resumes as the pace line moves', () => {
    const early = new Date('2026-11-01T06:00:00Z');
    const b0 = oddsBudget({ ...base, now: early, usedThisMonth: 0 });
    expect(b0.available).toBe(Math.floor((495 * 0.25) / 30 + (2 * 495) / 30));
    const paced = oddsBudget({ ...base, now: early, usedThisMonth: 40 });
    expect(paced).toMatchObject({ available: 0, state: 'paced' });
    expect(oddsBudget({ ...base, now: new Date('2026-11-03T06:00:00Z'), usedThisMonth: 40 }).state).toBe('enabled');
  });

  it('lets the whole usable budget be spent by month end but never more', () => {
    const last = new Date('2026-11-30T23:00:00Z');
    expect(oddsBudget({ ...base, now: last, usedThisMonth: 381 }).available).toBe(114);
    expect(oddsBudget({ ...base, now: last, usedThisMonth: 495 })).toMatchObject({ available: 0, pool: 0, state: 'exhausted' });
  });

  it('never exceeds the API-reported remaining quota minus the reserve', () => {
    const now = new Date('2026-11-20T12:00:00Z');
    expect(oddsBudget({ ...base, now, usedThisMonth: 100, apiRemaining: 12 })).toMatchObject({ pool: 7, available: 7 });
    expect(oddsBudget({ ...base, now, usedThisMonth: 100, apiRemaining: 5 })).toMatchObject({ available: 0, state: 'exhausted' });
  });

  it('is exhausted when the budget is zero', () => {
    expect(oddsBudget({ ...base, monthlyBudget: 0, now: new Date('2026-11-20T12:00:00Z'), usedThisMonth: 0 }).state).toBe('exhausted');
  });
});

describe('quotaForMonth', () => {
  const now = new Date('2026-12-03T10:00:00Z');
  it('ignores a remaining-quota reading from a previous month (the API resets on the 1st)', () => {
    expect(quotaForMonth({ remaining: 3, at: '2026-11-30T22:00:00Z' }, now)).toBeNull();
    expect(quotaForMonth({ remaining: 464, at: '2026-12-02T22:00:00Z' }, now)).toBe(464);
    expect(quotaForMonth(null, now)).toBeNull();
  });
});

describe('effectiveRefreshHours', () => {
  it('refreshes faster when there are spare credits', () => {
    expect(effectiveRefreshHours(6, 2, 40, 5)).toBe(2);
    expect(effectiveRefreshHours(6, 2, 12, 5)).toBe(3);
    expect(effectiveRefreshHours(6, 2, 5, 5)).toBe(6);
    expect(effectiveRefreshHours(6, 4, 12, 5)).toBe(4);
    expect(effectiveRefreshHours(6, 2, 40, 0)).toBe(6);
  });
});

describe('pickSportsToFetch', () => {
  const now = new Date('2026-10-16T12:00:00Z');
  const demand = [
    { sportKey: 'soccer_epl', nextStart: '2026-10-17T11:30:00Z', lastFetch: null },
    { sportKey: 'basketball_nba', nextStart: '2026-10-16T23:00:00Z', lastFetch: '2026-10-16T09:00:00Z' },
    { sportKey: 'soccer_spain_la_liga', nextStart: '2026-10-16T19:00:00Z', lastFetch: '2026-10-16T02:00:00Z' },
  ];

  it('skips recently fetched sports and orders by soonest game', () => {
    expect(pickSportsToFetch(demand, now, 6, 10)).toEqual(['soccer_spain_la_liga', 'soccer_epl']);
  });

  it('respects the credit limit', () => {
    expect(pickSportsToFetch(demand, now, 6, 1)).toEqual(['soccer_spain_la_liga']);
    expect(pickSportsToFetch(demand, now, 6, 0)).toEqual([]);
  });

  it('puts closing-line fetches first, without duplicating a sport', () => {
    expect(pickSportsToFetch(demand, now, 6, 10, ['basketball_nba'])).toEqual(['basketball_nba', 'soccer_spain_la_liga', 'soccer_epl']);
    expect(pickSportsToFetch(demand, now, 6, 1, ['soccer_epl'])).toEqual(['soccer_epl']);
  });
});

describe('closingSportsDue', () => {
  const now = new Date('2026-12-03T22:45:00Z');
  const targets = [
    { sportKey: 'basketball_nba', oddsEventId: 'a', startTime: '2026-12-03T23:00:00Z' },
    { sportKey: 'basketball_nba', oddsEventId: 'b', startTime: '2026-12-03T23:05:00Z' },
    { sportKey: 'soccer_epl', oddsEventId: 'c', startTime: '2026-12-04T12:30:00Z' },
    { sportKey: 'americanfootball_nfl', oddsEventId: 'd', startTime: '2026-12-03T22:40:00Z' },
    { sportKey: 'soccer_italy_serie_a', oddsEventId: 'e', startTime: '2026-12-03T22:50:00Z' },
  ];

  it('asks for one fetch per sport with an open bet starting inside the window', () => {
    expect(closingSportsDue(targets, now, 20, new Map())).toEqual(['soccer_italy_serie_a', 'basketball_nba']);
  });

  it('skips sports already fetched inside the window', () => {
    const last = new Map([['basketball_nba', '2026-12-03T22:45:00Z'], ['soccer_italy_serie_a', '2026-12-03T22:00:00Z']]);
    expect(closingSportsDue(targets, now, 20, last)).toEqual(['soccer_italy_serie_a']);
  });
});
