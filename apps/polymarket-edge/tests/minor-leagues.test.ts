import { afterEach, describe, expect, it, vi } from 'vitest';
import type { GammaEvent } from '../src/clients/gamma.js';
import type { KalshiEvent } from '../src/clients/kalshi.js';
import type { OddsFetchResult, OddsRequest } from '../src/clients/oddsApi.js';
import { pickSportsToFetch } from '../src/budget.js';
import { loadConfig } from '../src/config.js';
import { askDepthWithin, bidDepthWithin, simulateBuy } from '../src/engine/fill.js';
import { applyPrintsQueue, queueAheadAtPrice, type Print } from '../src/engine/maker.js';
import { kalshiFees, parseKalshiEvent } from '../src/kalshi/parse.js';
import { DEFAULT_MINOR_LEAGUE_KEYS, MINOR_LEAGUES, resolveMinorLeagues } from '../src/leagues.js';
import { silentLogger } from '../src/logger.js';
import { normalizeTeamName, teamSimilarity } from '../src/matching/normalize.js';
import { Scanner, type ScannerApi } from '../src/scanner.js';
import { buildState, renderDashboard } from '../src/server.js';
import { MemoryStore } from '../src/store/memory.js';
import { MemoryStrategyStore } from '../src/store/memoryStrategies.js';
import type { VenueApi } from '../src/strategies/common.js';
import { StrategyRunner, type KalshiVenue } from '../src/strategies/runner.js';
import type { OddsEvent, OrderBook, PmGame } from '../src/types.js';
import { kalshiVenue } from '../src/venues.js';
import { book, nbaEvent, oddsEvent, soccerEvent } from './fixtures.js';

const START = '2026-12-19T15:00:00Z';
const T0 = new Date('2026-12-19T10:00:00Z');
const sec = (d: Date) => Math.floor(d.getTime() / 1000);
const minutes = (d: Date, m: number) => new Date(d.getTime() + m * 60_000);

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function kalshiChampGame(startTime = START, tickerSuffix = '26DEC19LEESUN'): PmGame {
  const evTicker = `KXEFLCHAMPIONSHIPGAME-${tickerSuffix}`;
  const mk = (code: string, sub: string, yesAsk: number, noAsk: number) => ({
    ticker: `${evTicker}-${code}`,
    event_ticker: evTicker,
    title: `${sub} wins`,
    yes_sub_title: sub,
    status: 'active',
    yes_ask_dollars: yesAsk,
    no_ask_dollars: noAsk,
    price_ranges: [{ start: 0, end: 1, step: 0.01 }],
  });
  const ev = {
    event_ticker: evTicker,
    series_ticker: 'KXEFLCHAMPIONSHIPGAME',
    title: 'Leeds vs Sunderland',
    markets: [mk('LEE', 'Leeds United', 0.45, 0.57), mk('TIE', 'Tie', 0.28, 0.74), mk('SUN', 'Sunderland', 0.3, 0.72)],
  } as KalshiEvent;
  return parseKalshiEvent(
    ev,
    { title: 'Leeds United vs Sunderland', start_date: startTime, primary_event_tickers: [evTicker] },
    kalshiFees({ feeType: 'quadratic', feeMultiplier: 1 }),
    MINOR_LEAGUES.championship!,
  )!;
}

describe('minor-league catalog and config', () => {
  it('keeps minor leagues off by default and exposes the 9 default soccer leagues plus optional wncaab', () => {
    const def = loadConfig({});
    expect(def.minor.enabled).toBe(false);
    expect(def.minor.leagues).toEqual([]);
    expect(def.minor.startingBankroll).toBe(3000);
    expect(def.minor.maxStakeUsd).toBe(60);
    expect(def.minor.minStakeUsd).toBe(10);
    expect(def.minor.maxSlippage).toBe(0.01);
    expect(def.minor.pmTaker).toBe(false);
    expect(def.minor.pmMaker).toBe(false);
    expect(def.minor.kalshiTaker).toBe(false);
    expect(def.minor.kalshiMaker).toBe(false);

    expect(DEFAULT_MINOR_LEAGUE_KEYS).toEqual([
      'championship',
      'turkey',
      'scotland',
      'aleague',
      'saudi',
      'bundesliga2',
      'eredivisie',
      'laliga2',
      'primeira',
    ]);
    expect(Object.keys(MINOR_LEAGUES)).toContain('wncaab');
    for (const l of Object.values(MINOR_LEAGUES)) {
      expect(l.kalshiSpreadSeries).toBeUndefined();
      expect(l.kalshiTotalSeries).toBeUndefined();
    }
  });

  it('enables the 9 minor soccer leagues and $3,000 strategies when MINOR_LEAGUES_ENABLED=true, and supports wncaab', () => {
    const c = loadConfig({ MINOR_LEAGUES_ENABLED: 'true' });
    expect(c.minor.enabled).toBe(true);
    expect(c.minor.leagues.map((l) => l.key)).toEqual(DEFAULT_MINOR_LEAGUE_KEYS);
    expect(c.minor.leagues.map((l) => l.oddsSportKey)).toEqual([
      'soccer_efl_champ',
      'soccer_turkey_super_league',
      'soccer_spl',
      'soccer_australia_aleague',
      'soccer_saudi_arabia_pro_league',
      'soccer_germany_bundesliga2',
      'soccer_netherlands_eredivisie',
      'soccer_spain_segunda_division',
      'soccer_portugal_primeira_liga',
    ]);
    expect(c.minor.pmTaker).toBe(true);
    expect(c.minor.pmMaker).toBe(true);
    expect(c.minor.kalshiTaker).toBe(true);
    expect(c.minor.kalshiMaker).toBe(true);

    const withW = loadConfig({
      MINOR_LEAGUES_ENABLED: 'true',
      MINOR_LEAGUES: 'championship,wncaab',
      STRATEGY_MINOR_KALSHI_TAKER_ENABLED: 'false',
    });
    expect(withW.minor.leagues.map((l) => [l.key, l.oddsSportKey, l.threeWay])).toEqual([
      ['championship', 'soccer_efl_champ', true],
      ['wncaab', 'basketball_wncaab', false],
    ]);
    expect(withW.minor.kalshiTaker).toBe(false);
    expect(withW.minor.kalshiMaker).toBe(true);

    expect(() => resolveMinorLeagues(['unknown_league'])).toThrow(/Unknown minor league/);
  });

  it('folds Turkish dotless i so Turkish Super Lig team names match cleanly', () => {
    expect(normalizeTeamName('Kasımpaşa SK')).toBe('kasimpasa sk');
    expect(teamSimilarity('Kasımpaşa SK', 'Kasimpasa')).toBeGreaterThanOrEqual(0.75);
  });
});

describe('depth cap and <= 1c slippage', () => {
  const pmFees = { rate: 0.05, exponent: 1 };

  it('sums usable ask depth only within <= 1c of best ask and at +EV prices', () => {
    const asks = [
      { price: 0.45, size: 40 },
      { price: 0.46, size: 30 },
      { price: 0.47, size: 500 }, // 2c above bestAsk -> excluded!
    ];
    const d = askDepthWithin(asks, pmFees, 0.01, 0.52);
    const expected = 40 * (0.45 + 0.05 * 0.45 * 0.55) + 30 * (0.46 + 0.05 * 0.46 * 0.54);
    expect(d).toBeCloseTo(expected, 6);
  });

  it('sums bid depth within <= 1c of best bid', () => {
    const bids = [
      { price: 0.44, size: 50 },
      { price: 0.43, size: 50 },
      { price: 0.41, size: 500 }, // 3c below bestBid -> excluded!
    ];
    expect(bidDepthWithin(bids, 0.01)).toBeCloseTo(50 * 0.44 + 50 * 0.43, 6);
  });

  it('simulateBuy respects maxPrice so fills never slip more than 1c', () => {
    const asks = [
      { price: 0.45, size: 40 },
      { price: 0.46, size: 30 },
      { price: 0.47, size: 500 },
    ];
    const fill = simulateBuy(asks, 60, pmFees, 0.55, 0.46);
    expect(fill).not.toBeNull();
    expect(fill!.worstPrice).toBe(0.46);
    expect(fill!.shares).toBeCloseTo(70, 6);
    expect(fill!.levels).toBe(2);
  });
});

describe('honest maker fill simulator (queue-depth & strict price-through)', () => {
  it('measures resting queue depth at exact order price and zero when improving best bid', () => {
    const bids = [
      { price: 0.48, size: 500 },
      { price: 0.47, size: 300 },
    ];
    expect(queueAheadAtPrice(bids, 0.48)).toBe(500);
    expect(queueAheadAtPrice(bids, 0.49)).toBe(0);
    expect(queueAheadAtPrice(bids, 0.47)).toBe(300);
  });

  it('does NOT fill on first touch at best_bid when resting queue is ahead', () => {
    const order = {
      limitPrice: 0.48,
      sizeShares: 100,
      filledShares: 0,
      lastPrintTs: 1000,
      queueAheadShares: 500,
      queueConsumedShares: 0,
    };
    // Classic Kalshi phantom fill: small retail trade of 15 contracts at best_bid (0.48)
    const firstTouch = applyPrintsQueue(order, [{ ts: 1005, price: 0.48, size: 15 }], 1100);
    expect(firstTouch).toEqual({
      filledShares: 0,
      lastPrintTs: 1005,
      added: 0,
      queueConsumedShares: 15,
      fillReason: null,
    });

    // Queue ahead cleared to 500, still not exceeding resting queue + our 100-share stake
    const atQueueEnd = applyPrintsQueue({ ...order, ...firstTouch }, [{ ts: 1010, price: 0.48, size: 485 }], 1100);
    expect(atQueueEnd).toEqual({
      filledShares: 0,
      lastPrintTs: 1010,
      added: 0,
      queueConsumedShares: 500,
      fillReason: null,
    });

    // Partially through our stake (550 < 600) still does not fill
    const partial = applyPrintsQueue({ ...order, ...atQueueEnd }, [{ ts: 1015, price: 0.48, size: 50 }], 1100);
    expect(partial.filledShares).toBe(0);
    expect(partial.queueConsumedShares).toBe(550);

    // Cumulative volume reaches resting queue + our stake (600) -> fills!
    const depleted = applyPrintsQueue({ ...order, ...partial }, [{ ts: 1020, price: 0.48, size: 50 }], 1100);
    expect(depleted).toEqual({
      filledShares: 100,
      lastPrintTs: 1020,
      added: 100,
      queueConsumedShares: 600,
      fillReason: 'queue_depleted',
    });
  });

  it('fills immediately on strict price-through (printPrice < orderPrice) even with huge resting queue', () => {
    const order = {
      limitPrice: 0.48,
      sizeShares: 100,
      filledShares: 0,
      lastPrintTs: 1000,
      queueAheadShares: 10_000,
      queueConsumedShares: 0,
    };
    const through = applyPrintsQueue(order, [{ ts: 1005, price: 0.47, size: 10 }], 1100);
    expect(through).toEqual({
      filledShares: 100,
      lastPrintTs: 1005,
      added: 100,
      queueConsumedShares: 10_000,
      fillReason: 'price_through',
    });
  });
});

describe('mixed-cost budget pacing', () => {
  it('accounts for 3-credit line-market sports alongside 1-credit minor h2h sports', () => {
    const now = new Date('2026-12-19T10:00:00Z');
    const demand = [
      { sportKey: 'basketball_nba', nextStart: '2026-12-19T15:00:00Z', lastFetch: null, cost: 3 },
      { sportKey: 'soccer_efl_champ', nextStart: '2026-12-19T16:00:00Z', lastFetch: null, cost: 1 },
      { sportKey: 'soccer_turkey_super_league', nextStart: '2026-12-19T17:00:00Z', lastFetch: null, cost: 1 },
    ];
    expect(pickSportsToFetch(demand, now, 6, 4)).toEqual(['basketball_nba', 'soccer_efl_champ']);
    expect(pickSportsToFetch(demand, now, 6, 5)).toEqual(['basketball_nba', 'soccer_efl_champ', 'soccer_turkey_super_league']);
    expect(pickSportsToFetch(demand, now, 6, 2)).toEqual(['soccer_efl_champ', 'soccer_turkey_super_league']);
  });
});

describe('Kalshi in-play / live game filtering', () => {
  it('kalshiVenue.loadGames excludes games that have already kicked off', async () => {
    const now = new Date('2026-12-19T15:45:00Z'); // 45 min after live game kickoff!
    const liveTicker = 'KXEFLCHAMPIONSHIPGAME-26DEC19LIVE';
    const upcomingTicker = 'KXEFLCHAMPIONSHIPGAME-26DEC19NEXT';
    const mk = (ev: string, code: string, sub: string) => ({
      ticker: `${ev}-${code}`,
      event_ticker: ev,
      title: `${sub} wins`,
      yes_sub_title: sub,
      status: 'active',
      yes_ask_dollars: 0.5,
      no_ask_dollars: 0.52,
      price_ranges: [{ start: 0, end: 1, step: 0.01 }],
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL) => {
        const url = String(input);
        if (url.includes('/series/')) {
          return new Response(JSON.stringify({ series: { ticker: 'KXEFLCHAMPIONSHIPGAME', fee_type: 'quadratic', fee_multiplier: 1 } }), { status: 200 });
        }
        return new Response(
          JSON.stringify({
            events: [
              { event_ticker: liveTicker, series_ticker: 'KXEFLCHAMPIONSHIPGAME', title: 'Live A vs Live B', markets: [mk(liveTicker, 'A', 'Leeds'), mk(liveTicker, 'TIE', 'Tie'), mk(liveTicker, 'B', 'Sunderland')] },
              { event_ticker: upcomingTicker, series_ticker: 'KXEFLCHAMPIONSHIPGAME', title: 'Next A vs Next B', markets: [mk(upcomingTicker, 'A', 'Burnley'), mk(upcomingTicker, 'TIE', 'Tie'), mk(upcomingTicker, 'B', 'Norwich')] },
            ],
            milestones: [
              { title: 'Leeds vs Sunderland', start_date: '2026-12-19T15:00:00Z', primary_event_tickers: [liveTicker] },
              { title: 'Burnley vs Norwich', start_date: '2026-12-19T18:00:00Z', primary_event_tickers: [upcomingTicker] },
            ],
          }),
          { status: 200 },
        );
      }),
    );

    const venue = kalshiVenue({ now: () => now, lookaheadHours: 48 });
    const games = await venue.loadGames(MINOR_LEAGUES.championship!, false);
    expect(games.map((g) => g.eventId)).toEqual([upcomingTicker]);
  });

  it('runKalshi skips live/in-play games without fetching Kalshi orderbooks or logging suspect_edge noise', async () => {
    const liveGame = kalshiChampGame('2026-12-19T09:15:00Z', '26DEC19LIVE'); // 45 min in-play at T0=10:00!
    const liveOdds = oddsEvent({
      id: 'o-live',
      sportKey: 'soccer_efl_champ',
      home: 'Leeds United',
      away: 'Sunderland',
      start: '2026-12-19T09:15:00Z',
      prices: { 'Leeds United': 1.5, Draw: 4.5, Sunderland: 6.5 }, // huge live divergence -> would be suspect_edge!
      lastUpdate: '2026-12-19T09:55:00Z',
    });
    const bookFetches: string[] = [];
    const config = loadConfig({
      LEAGUES: 'nba',
      ODDS_API_KEY: 'test-key',
      ODDS_MONTHLY_BUDGET: '20000',
      MINOR_LEAGUES_ENABLED: 'true',
      MINOR_LEAGUES: 'championship',
    });
    const store = new MemoryStore(() => T0);
    const ext = new MemoryStrategyStore(store, () => T0);
    const pmVenue: VenueApi = { venue: 'polymarket', fetchBook: async (id) => book(id, []), fetchPrints: async () => [], settle: async () => null };
    const kVenue: KalshiVenue = {
      venue: 'kalshi',
      fetchBook: async (id) => {
        bookFetches.push(id);
        return book(id, [[0.2, 500]], [[0.19, 500]]);
      },
      fetchPrints: async () => [],
      settle: async () => null,
      loadGames: async (l) => (l.key === 'championship' ? [liveGame] : []),
    };
    const runner = new StrategyRunner({ config, store: ext, logger: silentLogger, now: () => T0, lastOddsFetch: (s) => store.lastOddsFetch(s), venues: { polymarket: pmVenue, kalshi: kVenue } });
    await runner.init();
    const errors: string[] = [];
    await runner.beforeOdds((w, e) => errors.push(`${w}:${e}`));
    const snapId = await store.insertOddsSnapshot({
      oddsEventId: liveOdds.id,
      sportKey: liveOdds.sportKey,
      bookmaker: 'pinnacle',
      commenceTime: liveOdds.commenceTime,
      homeTeam: liveOdds.homeTeam,
      awayTeam: liveOdds.awayTeam,
      outcomes: liveOdds.outcomes,
      fairProbs: null,
      overround: null,
      devigMethod: null,
      bookmakerLastUpdate: liveOdds.bookmakerLastUpdate,
      eventId: null,
      matchScore: null,
    });
    await runner.onOdds(MINOR_LEAGUES.championship!, [liveOdds], [], new Map([[liveOdds.id, snapId]]), (w, e) => errors.push(`${w}:${e}`));
    expect(errors).toEqual([]);
    expect(bookFetches).toEqual([]);
    expect(await ext.recentStrategySignals(50)).toEqual([]);
  });
});

describe('minor-league end-to-end paper trading', () => {
  function setupMinor(env: Record<string, string> = {}) {
    const nba: GammaEvent = nbaEvent({ id: 'pm-nba', away: 'Heat', home: 'Magic', start: START, bestBid: 0.44, bestAsk: 0.45 });
    const champ: GammaEvent = soccerEvent({
      id: 'pm-champ',
      home: ['Leeds United', 'lee'],
      away: ['Sunderland', 'sun'],
      start: START,
      asks: [0.44, 0.29, 0.31],
    });
    for (const m of champ.markets) {
      m.feeSchedule = { rate: 0.05, exponent: 1, takerOnly: true };
      m.bestBid = (m.bestAsk ?? 0.5) - 0.01;
    }
    const [heat] = JSON.parse(nba.markets[0]!.clobTokenIds!) as [string, string];
    const [leeYes, leeNo] = JSON.parse(champ.markets[0]!.clobTokenIds!) as [string, string];
    const [drawYes] = JSON.parse(champ.markets[1]!.clobTokenIds!) as [string, string];
    const [sunYes] = JSON.parse(champ.markets[2]!.clobTokenIds!) as [string, string];

    const nbaOdds = oddsEvent({ id: 'o-nba', home: 'Orlando Magic', away: 'Miami Heat', start: START, prices: { 'Miami Heat': 1.87, 'Orlando Magic': 2.02 }, lastUpdate: '2026-12-19T09:55:00Z' });
    const champOdds = oddsEvent({
      id: 'o-champ',
      sportKey: 'soccer_efl_champ',
      home: 'Leeds United',
      away: 'Sunderland',
      start: START,
      prices: { 'Leeds United': 1.9, Draw: 3.6, Sunderland: 4.3 }, // Leeds fair ~0.504 vs ask 0.44
      lastUpdate: '2026-12-19T09:55:00Z',
    });

    const w = {
      now: T0,
      oddsBySport: { basketball_nba: [nbaOdds], soccer_efl_champ: [champOdds] } as Record<string, OddsEvent[]>,
      books: {
        [heat]: book(heat, [[0.45, 500]], [[0.44, 500]]),
        // Limited <=1c depth on Leeds: 40 shares @ 0.44 + 20 shares @ 0.45 (~$27.25) + 500 @ 0.48 (ignored!)
        [leeYes]: book(leeYes, [[0.44, 40], [0.45, 20], [0.48, 500]], [[0.43, 200]]),
        [leeNo]: book(leeNo, [[0.57, 500]], [[0.56, 500]]),
        [drawYes]: book(drawYes, [[0.29, 500]], [[0.28, 500]]),
        [sunYes]: book(sunYes, [[0.31, 500]], [[0.3, 500]]),
        'KXEFLCHAMPIONSHIPGAME-26DEC19LEESUN-LEE:yes': book(
          'KXEFLCHAMPIONSHIPGAME-26DEC19LEESUN-LEE:yes',
          [[0.45, 500]],
          [[0.44, 500]],
        ),
        'KXEFLCHAMPIONSHIPGAME-26DEC19LEESUN-LEE:no': book('KXEFLCHAMPIONSHIPGAME-26DEC19LEESUN-LEE:no', [[0.57, 500]], [[0.56, 500]]),
      } as Record<string, OrderBook>,
      prints: {} as Record<string, Print[]>,
      kalshiGames: { championship: [kalshiChampGame(START)] } as Record<string, PmGame[]>,
      kalshiWithLinesCalls: [] as Array<[string, boolean]>,
    };
    const clock = () => w.now;
    const calls = { odds: [] as OddsRequest[] };
    const api: ScannerApi = {
      fetchSeriesEvents: async (seriesId) => (seriesId === '10345' ? [nba] : seriesId === '10355' ? [champ] : []),
      fetchBook: async (tokenId) => w.books[tokenId] ?? book(tokenId, []),
      fetchSharpOdds: async (req): Promise<OddsFetchResult> => {
        calls.odds.push(req);
        return { events: w.oddsBySport[req.sportKey] ?? [], quota: { remaining: 17400, used: 2600, last: null } };
      },
      fetchMarket: async (id) => {
        throw new Error(`no market ${id}`);
      },
    };
    const venue = (name: 'polymarket' | 'kalshi'): VenueApi => ({
      venue: name,
      fetchBook: async (tokenId) => w.books[tokenId] ?? book(tokenId, []),
      fetchPrints: async (_feed, tokenId, since) => (w.prints[tokenId] ?? []).filter((p) => p.ts > since),
      settle: async () => null,
    });
    const kalshi: KalshiVenue = {
      ...venue('kalshi'),
      loadGames: async (league, withLines) => {
        w.kalshiWithLinesCalls.push([league.key, Boolean(withLines)]);
        return w.kalshiGames[league.key] ?? [];
      },
    };
    const config = loadConfig({
      LEAGUES: 'nba',
      ODDS_API_KEY: 'test-key',
      ODDS_MONTHLY_BUDGET: '20000',
      LINE_MARKETS_ENABLED: 'true',
      STRATEGY_PM_TAKER_PLUS_ENABLED: 'true',
      STRATEGY_PM_MAKER_ENABLED: 'true',
      STRATEGY_KALSHI_TAKER_ENABLED: 'true',
      STRATEGY_KALSHI_MAKER_ENABLED: 'true',
      MINOR_LEAGUES_ENABLED: 'true',
      MINOR_LEAGUES: 'championship',
      ...env,
    });
    const store = new MemoryStore(clock);
    const ext = new MemoryStrategyStore(store, clock);
    const runner = new StrategyRunner({ config, store: ext, logger: silentLogger, now: clock, lastOddsFetch: (s) => store.lastOddsFetch(s), venues: { polymarket: venue('polymarket'), kalshi } });
    const scanner = new Scanner({ config, store, logger: silentLogger, api, now: clock, strategies: runner });
    return { w, config, store, ext, scanner, calls, ids: { heat, leeYes } };
  }

  it('fetches h2h-only (1 credit) for minor leagues while major leagues still fetch 3 markets, isolates bankrolls ($3k vs $1k), and caps stake to <=1c book depth', async () => {
    const { scanner, store, ext, calls, w, ids } = setupMinor();
    await scanner.init();
    const r = await scanner.runCycle();
    expect(r.errors).toEqual([]);

    // 1. h2h-only (1 credit) for minor league, 3 markets (3 credits) for NBA
    expect(calls.odds.map((c) => [c.sportKey, c.markets])).toEqual([
      ['basketball_nba', ['h2h', 'spreads', 'totals']],
      ['soccer_efl_champ', ['h2h']],
    ]);
    expect(store.apiCalls.map((c) => [c.endpoint, c.cost])).toEqual([
      ['basketball_nba', 3],
      ['soccer_efl_champ', 1],
    ]);
    expect(w.kalshiWithLinesCalls).toEqual([
      ['nba', true],
      ['championship', false],
    ]);

    // 2. Existing strategies untouched: pm_taker only saw NBA; existing strategies never traded championship
    expect((await store.listTrades()).map((t) => t.eventId)).toEqual(['pm-nba']);
    expect([...store.games.keys()]).toEqual(['pm-nba']);
    for (const s of ['pm_taker_plus', 'pm_maker', 'kalshi_taker', 'kalshi_maker'] as const) {
      expect((await ext.listStrategyTrades({ strategy: s })).filter((t) => t.league === 'championship')).toEqual([]);
      expect((await ext.listMakerOrders({ strategy: s })).filter((o) => o.league === 'championship')).toEqual([]);
    }

    // 3. Minor strategies initialized with $3,000 bankroll and NEVER trade NBA
    expect(await ext.getStrategyCash('minor_pm_maker')).toBe(3000);
    expect(await ext.getStrategyCash('minor_kalshi_maker')).toBe(3000);

    // 4. minor_pm_taker capped to <= 1c ask depth (~$27.25, NOT $60 and NEVER touching 0.48 ask)
    const [pmMinorTrade] = await ext.listStrategyTrades({ strategy: 'minor_pm_taker' });
    expect(pmMinorTrade).toBeDefined();
    expect(pmMinorTrade!.league).toBe('championship');
    expect(pmMinorTrade!.tokenId).toBe(ids.leeYes);
    expect(pmMinorTrade!.shares).toBeGreaterThan(59.9);
    expect(pmMinorTrade!.shares).toBeLessThanOrEqual(60); // 40 @ 0.44 + 20 @ 0.45, none @ 0.48!
    expect(pmMinorTrade!.cost).toBeLessThan(30);
    expect(await ext.getStrategyCash('minor_pm_taker')).toBeCloseTo(3000 - pmMinorTrade!.cost, 6);

    // 5. minor_kalshi_taker capped to $60 (2% of $3,000) when deep book is available
    const [kMinorTrade] = await ext.listStrategyTrades({ strategy: 'minor_kalshi_taker' });
    expect(kMinorTrade).toBeDefined();
    expect(kMinorTrade!.league).toBe('championship');
    expect(kMinorTrade!.cost).toBeLessThanOrEqual(60);
    expect(kMinorTrade!.cost).toBeGreaterThan(25); // clearly above legacy $25 cap!
    expect(await ext.getStrategyCash('minor_kalshi_taker')).toBeCloseTo(3000 - kMinorTrade!.cost, 6);

    // 6. Minor maker orders placed with fillMode='queue' and exact resting queue depth tracked
    const [kMinorOrder] = await ext.listMakerOrders({ strategy: 'minor_kalshi_maker', status: 'open' });
    expect(kMinorOrder).toBeDefined();
    expect(kMinorOrder).toMatchObject({ fillMode: 'queue', limitPrice: 0.44, queueAheadShares: 500, queueConsumedShares: 0 });
  });

  it('skips minor-league trades when usable <=1c depth is below $10 minimum', async () => {
    const { scanner, ext, w, ids } = setupMinor();
    // Only 10 shares @ 0.44 (~$4.52 < $10 min), then 500 shares @ 0.47 (>1c away)
    w.books[ids.leeYes] = book(ids.leeYes, [[0.44, 10], [0.47, 500]], [[0.43, 10]]);
    await scanner.init();
    await scanner.runCycle();
    expect(await ext.listStrategyTrades({ strategy: 'minor_pm_taker' })).toEqual([]);
    expect(await ext.listMakerOrders({ strategy: 'minor_pm_maker' })).toEqual([]);
    const sigs = (await ext.recentStrategySignals(20)).filter((s) => s.strategy === 'minor_pm_taker');
    expect(sigs.some((s) => s.status === 'insufficient_liquidity')).toBe(true);
  });

  it('does NOT fill minor_kalshi_maker on first touch at best_bid, then fills on strict price-through with FRESH fairProb at fill time', async () => {
    const { scanner, ext, w } = setupMinor({ ODDS_REFRESH_HOURS: '0.25', ODDS_MIN_REFRESH_HOURS: '0.25' });
    await scanner.init();
    await scanner.runCycle();
    const token = 'KXEFLCHAMPIONSHIPGAME-26DEC19LEESUN-LEE:yes';
    const [order] = await ext.listMakerOrders({ strategy: 'minor_kalshi_maker', status: 'open' });
    expect(order).toBeDefined();
    const placementFair = order!.fairProb;

    // 1. First touch at best_bid (0.44) for 20 contracts with 500 resting queue ahead -> MUST NOT FILL!
    w.prints[token] = [{ ts: sec(T0) + 60, price: 0.44, size: 20 }];
    w.now = minutes(T0, 10);
    await scanner.runCycle();
    expect(await ext.listStrategyTrades({ strategy: 'minor_kalshi_maker' })).toHaveLength(0);
    const [stillOpen] = await ext.listMakerOrders({ strategy: 'minor_kalshi_maker', status: 'open' });
    expect(stillOpen).toMatchObject({ filledShares: 0, queueConsumedShares: 20 });

    // 2. Sharp odds move AGAINST us (adverse selection!) and price trades strictly below limit (0.43 < 0.44)
    w.oddsBySport.soccer_efl_champ = [
      oddsEvent({
        id: 'o-champ',
        sportKey: 'soccer_efl_champ',
        home: 'Leeds United',
        away: 'Sunderland',
        start: START,
        prices: { 'Leeds United': 2.25, Draw: 3.4, Sunderland: 3.4 }, // Leeds fair drops to ~0.425
        lastUpdate: '2026-12-19T10:25:00Z',
      }),
    ];
    w.prints[token]!.push({ ts: sec(T0) + 1200, price: 0.43, size: 15 });
    w.now = minutes(T0, 30);
    await scanner.runCycle();

    const [filledTrade] = await ext.listStrategyTrades({ strategy: 'minor_kalshi_maker' });
    expect(filledTrade).toBeDefined();
    // Fresh fairProb (~0.425) logged at fill time, NOT stale placement fairProb (~0.504)!
    expect(filledTrade!.fairProb).toBeLessThan(placementFair - 0.05);
    expect(filledTrade!.evAtEntry).toBeLessThan(0);
    expect(filledTrade!.evAtEntry).toBeCloseTo((filledTrade!.fairProb * filledTrade!.shares) / filledTrade!.cost - 1, 8);
  });

  it('resting minor maker orders do not starve the daily trade cap of their own or any other strategy', async () => {
    // Set MAX_TRADES_PER_DAY=1 so any resting maker order counted in tradesToday would block a second event
    const { scanner, ext, w } = setupMinor({ MAX_TRADES_PER_DAY: '1' });
    const secondGame = kalshiChampGame(START, '26DEC19BURNOR');
    // Distinct teams so both match cleanly
    secondGame.teams = [{ name: 'Burnley' }, { name: 'Norwich City' }];
    secondGame.title = 'Burnley vs Norwich City';
    w.kalshiGames.championship!.push(secondGame);
    const secondToken = secondGame.tokens[0]!.tokenId;
    w.books[secondToken] = book(secondToken, [[0.45, 500]], [[0.44, 500]]);
    w.oddsBySport.soccer_efl_champ!.push(
      oddsEvent({
        id: 'o-champ-2',
        sportKey: 'soccer_efl_champ',
        home: 'Burnley',
        away: 'Norwich City',
        start: START,
        prices: { Burnley: 1.9, Draw: 3.6, 'Norwich City': 4.3 },
        lastUpdate: '2026-12-19T09:55:00Z',
      }),
    );

    await scanner.init();
    await scanner.runCycle();
    // minor_kalshi_maker placed 2 resting orders despite MAX_TRADES_PER_DAY=1 (resting orders != filled trades!)
    const minorOrders = await ext.listMakerOrders({ strategy: 'minor_kalshi_maker', status: 'open' });
    expect(minorOrders).toHaveLength(2);
    // And minor_kalshi_taker still got its own 1 daily trade (not starved by maker orders!)
    expect(await ext.listStrategyTrades({ strategy: 'minor_kalshi_taker' })).toHaveLength(1);
  });

  it('surfaces minor-league strategies ($3,000 bankroll) in /api/state and dashboard HTML when enabled', async () => {
    const { scanner, store, ext, config } = setupMinor();
    await scanner.init();
    await scanner.runCycle();

    const state = await buildState(store, scanner, config, ext);
    expect(state.minorLeagues.enabled).toBe(true);
    expect(state.minorLeagues.startingBankroll).toBe(3000);
    expect(state.minorLeagues.maxStakeUsd).toBe(60);
    expect(state.minorLeagues.leagues).toEqual(['championship']);
    expect(state.minorLeagues.strategies.map((s) => s.strategy)).toEqual([
      'minor_pm_taker',
      'minor_pm_maker',
      'minor_kalshi_taker',
      'minor_kalshi_maker',
    ]);
    for (const s of state.minorLeagues.strategies) {
      expect(s.startingBankroll).toBe(3000);
    }
    expect(state.strategies.map((s) => s.strategy)).toContain('minor_pm_taker');

    const html = renderDashboard(state);
    expect(html).toContain('Experimento ligas menores');
    expect(html).toContain('$3000.00');
    expect(html).toContain('EFL Championship');
    expect(html).toContain('cola realista');
    // Existing strategy section remains intact
    expect(html).toContain('Estrategia original (Polymarket tomador)');
    expect(html).toContain('Comparativa de estrategias');
  });

  it('fills minor_pm_maker via cumulative queue depletion across cycles and cancels with 0 fill at kickoff if queue never clears', async () => {
    const { scanner, ext, w, ids } = setupMinor();
    await scanner.init();
    await scanner.runCycle();
    const [pmOrder] = await ext.listMakerOrders({ strategy: 'minor_pm_maker', status: 'open' });
    expect(pmOrder).toBeDefined();
    expect(pmOrder).toMatchObject({ fillMode: 'queue', limitPrice: 0.43, queueAheadShares: 200, queueConsumedShares: 0 });

    // Touch of 100 shares at 0.43 does NOT clear 200-share queue ahead
    w.prints[ids.leeYes] = [{ ts: sec(T0) + 60, price: 0.43, size: 100 }];
    w.now = minutes(T0, 10);
    await scanner.runCycle();
    expect(await ext.listStrategyTrades({ strategy: 'minor_pm_maker' })).toHaveLength(0);

    // Remaining 100 + our sizeShares clears queue + our stake -> fills!
    w.prints[ids.leeYes]!.push({ ts: sec(T0) + 700, price: 0.43, size: 100 + pmOrder!.sizeShares });
    w.now = minutes(T0, 20);
    await scanner.runCycle();
    const [pmFill] = await ext.listStrategyTrades({ strategy: 'minor_pm_maker' });
    expect(pmFill).toBeDefined();
    expect(pmFill!.shares).toBeCloseTo(pmOrder!.sizeShares, 4);

    // Meanwhile minor_kalshi_maker had 500 ahead and only 30 traded -> cancels at kickoff with 0 filled, no trade!
    const kToken = 'KXEFLCHAMPIONSHIPGAME-26DEC19LEESUN-LEE:yes';
    w.prints[kToken] = [{ ts: sec(T0) + 60, price: 0.44, size: 30 }];
    w.now = minutes(new Date(START), 5);
    await scanner.runCycle();
    expect(await ext.listStrategyTrades({ strategy: 'minor_kalshi_maker' })).toHaveLength(0);
    const [cancelled] = await ext.listMakerOrders({ strategy: 'minor_kalshi_maker' });
    expect(cancelled).toMatchObject({ status: 'cancelled', cancelReason: 'kickoff', filledShares: 0, queueConsumedShares: 30 });
  });

  it('keeps dashboard and scanner completely unchanged when MINOR_LEAGUES_ENABLED=false', async () => {
    const { scanner, store, ext, config, calls } = setupMinor({ MINOR_LEAGUES_ENABLED: 'false' });
    await scanner.init();
    await scanner.runCycle();
    expect(calls.odds.map((c) => c.sportKey)).toEqual(['basketball_nba']);
    const state = await buildState(store, scanner, config, ext);
    expect(state.minorLeagues.enabled).toBe(false);
    expect(state.minorLeagues.strategies).toEqual([]);
    expect(state.strategies.map((s) => s.strategy)).toEqual(['pm_taker', 'pm_taker_plus', 'pm_maker', 'kalshi_taker', 'kalshi_maker']);
    const html = renderDashboard(state);
    expect(html).not.toContain('Experimento ligas menores');
  });
});
