import { describe, expect, it } from 'vitest';
import { EventSchema, toOddsEvents } from '../src/clients/oddsApi.js';

const raw = EventSchema.array().parse([
  {
    id: 'e1',
    sport_key: 'basketball_nba',
    commence_time: '2026-12-04T00:30:00Z',
    home_team: 'Miami Heat',
    away_team: 'Washington Wizards',
    bookmakers: [
      {
        key: 'pinnacle',
        last_update: '2026-12-03T20:00:00Z',
        markets: [
          { key: 'h2h', last_update: '2026-12-03T20:01:00Z', outcomes: [{ name: 'Miami Heat', price: 1.2 }, { name: 'Washington Wizards', price: 5.1 }] },
          { key: 'spreads', outcomes: [{ name: 'Miami Heat', price: 1.95, point: -10.5 }, { name: 'Washington Wizards', price: 1.93, point: 10.5 }] },
          { key: 'totals', outcomes: [{ name: 'Over', price: 1.9, point: 232.5 }, { name: 'Under', price: 1.98, point: 232.5 }, { name: 'Over', price: 1.9 }] },
        ],
      },
    ],
  },
  { id: 'e2', sport_key: 'basketball_nba', commence_time: '2026-12-04T00:30:00Z', home_team: 'A', away_team: 'B', bookmakers: [{ key: 'pinnacle', markets: [{ key: 'spreads', outcomes: [] }] }] },
  { id: 'e3', sport_key: 'basketball_nba', commence_time: '2026-12-04T00:30:00Z', home_team: 'C', away_team: 'D', bookmakers: [{ key: 'pinnacle', markets: [{ key: 'h2h', outcomes: [{ name: 'C', price: 2 }, { name: 'D', price: 2 }] }] }] },
]);

describe('toOddsEvents', () => {
  it('keeps the h2h snapshot as before and adds spreads/totals with their points', () => {
    const [e1, e3, ...rest] = toOddsEvents(raw, 'pinnacle');
    expect(rest).toEqual([]);
    expect(e1).toMatchObject({ id: 'e1', bookmakerLastUpdate: '2026-12-03T20:01:00Z', outcomes: [{ name: 'Miami Heat', price: 1.2 }, { name: 'Washington Wizards', price: 5.1 }] });
    expect(e1!.lines).toEqual([
      { market: 'spreads', name: 'Miami Heat', price: 1.95, point: -10.5 },
      { market: 'spreads', name: 'Washington Wizards', price: 1.93, point: 10.5 },
      { market: 'totals', name: 'Over', price: 1.9, point: 232.5 },
      { market: 'totals', name: 'Under', price: 1.98, point: 232.5 },
    ]);
    expect(e3).not.toHaveProperty('lines');
  });

  it('ignores other bookmakers', () => {
    expect(toOddsEvents(raw, 'betfair')).toEqual([]);
  });
});
