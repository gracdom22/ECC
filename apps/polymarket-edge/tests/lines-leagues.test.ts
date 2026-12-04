import { describe, expect, it } from 'vitest';
import type { GammaEvent } from '../src/clients/gamma.js';
import type { KalshiEvent } from '../src/clients/kalshi.js';
import type { OddsFetchResult, OddsRequest } from '../src/clients/oddsApi.js';
import { loadConfig } from '../src/config.js';
import { parseKalshiLines } from '../src/kalshi/lines.js';
import { kalshiFees, parseKalshiEvent } from '../src/kalshi/parse.js';
import { LEAGUES } from '../src/leagues.js';
import { silentLogger } from '../src/logger.js';
import { Scanner, type ScannerApi } from '../src/scanner.js';
import { MemoryStore } from '../src/store/memory.js';
import { MemoryStrategyStore } from '../src/store/memoryStrategies.js';
import type { VenueApi } from '../src/strategies/common.js';
import { StrategyRunner, type KalshiVenue } from '../src/strategies/runner.js';
import type { OddsEvent, OrderBook, PmGame } from '../src/types.js';
import { book, gammaMarket, nbaEvent, oddsEvent } from './fixtures.js';

const START = '2026-10-16T23:00:00Z';
const T0 = new Date('2026-10-16T12:00:00Z');
const fees = kalshiFees({ feeType: 'quadratic', feeMultiplier: 1 });

function kalshiGame(withLines: boolean): PmGame {
  const market = (ticker: string, sub: string, yesAsk: number) => ({ ticker, event_ticker: 'KXNBAGAME-26OCT16MIAORL', title: `${sub} wins`, yes_sub_title: sub, status: 'active', yes_ask_dollars: yesAsk, no_ask_dollars: 1 - yesAsk + 0.02, price_ranges: [{ start: 0, end: 1, step: 0.01 }] });
  const ev = { event_ticker: 'KXNBAGAME-26OCT16MIAORL', series_ticker: 'KXNBAGAME', title: 'Miami vs Orlando', markets: [market('KXNBAGAME-26OCT16MIAORL-MIA', 'Miami', 0.6), market('KXNBAGAME-26OCT16MIAORL-ORL', 'Orlando', 0.6)] } as KalshiEvent;
  const game = parseKalshiEvent(ev, { title: 'MIA Heat at ORL Magic', start_date: START, primary_event_tickers: [ev.event_ticker] }, fees, LEAGUES.nba!)!;
  if (!withLines) return game;
  const spread = {
    event_ticker: 'KXNBASPREAD-26OCT16MIAORL',
    series_ticker: 'KXNBASPREAD',
    title: 'Spread',
    markets: [{ ticker: 'KXNBASPREAD-26OCT16MIAORL-MIA3', event_ticker: 'KXNBASPREAD-26OCT16MIAORL', title: 'Miami wins by over 3.5 points', yes_sub_title: '', status: 'active', yes_ask_dollars: 0.4, no_ask_dollars: 0.62, floor_strike: 3.5, strike_type: 'greater', price_ranges: [{ start: 0, end: 1, step: 0.01 }] }],
  } as KalshiEvent;
  return { ...game, lineTokens: parseKalshiLines(spread, game, fees, 'spreads') };
}

function setup(env: Record<string, string>, withStrategies = true) {
  const nba: GammaEvent = nbaEvent({ id: 'pm-nba', away: 'Heat', home: 'Magic', start: START, bestBid: 0.44, bestAsk: 0.45 });
  nba.markets.push(gammaMarket({ slug: 'nba-spread', sportsMarketType: 'spreads', question: 'Spread: Heat (-3.5)', outcomes: '["Heat", "Magic"]', line: -3.5, bestAsk: 0.4, bestBid: 0.39 }));
  const nhl: GammaEvent = nbaEvent({ id: 'pm-nhl', away: 'Bruins', home: 'Rangers', start: START, bestBid: 0.49, bestAsk: 0.5 });
  const tokens = (e: GammaEvent, i: number) => JSON.parse(e.markets[i]!.clobTokenIds!) as [string, string];
  const [heat, magic] = tokens(nba, 0);
  const [heatSpread] = tokens(nba, 2);
  const [bruins] = tokens(nhl, 0);
  const nbaOdds: OddsEvent = {
    ...oddsEvent({ id: 'o1', home: 'Orlando Magic', away: 'Miami Heat', start: START, prices: { 'Miami Heat': 1.87, 'Orlando Magic': 2.02 }, lastUpdate: '2026-10-16T11:55:00Z' }),
    lines: [
      { market: 'spreads', name: 'Miami Heat', price: 2.1, point: -3.5 },
      { market: 'spreads', name: 'Orlando Magic', price: 1.8, point: 3.5 },
      { market: 'totals', name: 'Over', price: 1.9, point: 221.5 },
      { market: 'totals', name: 'Under', price: 1.95, point: 221.5 },
    ],
  };
  const nhlOdds = oddsEvent({ id: 'h1', home: 'New York Rangers', away: 'Boston Bruins', start: START, sportKey: 'icehockey_nhl', prices: { 'Boston Bruins': 1.8, 'New York Rangers': 2.1 }, lastUpdate: '2026-10-16T11:55:00Z' });
  const books: Record<string, OrderBook> = {
    [heat]: book(heat, [[0.45, 500]], [[0.44, 500]]),
    [magic]: book(magic, [[0.56, 500]], [[0.55, 500]]),
    [heatSpread]: book(heatSpread, [[0.4, 500]], [[0.39, 500]]),
    [bruins]: book(bruins, [[0.5, 500]], [[0.49, 500]]),
    'KXNBASPREAD-26OCT16MIAORL-MIA3:yes': book('KXNBASPREAD-26OCT16MIAORL-MIA3:yes', [[0.4, 500]], [[0.39, 500]]),
  };
  const w = { now: T0 };
  const clock = () => w.now;
  const calls = { odds: [] as OddsRequest[] };
  const api: ScannerApi = {
    fetchSeriesEvents: async (seriesId) => (seriesId === '10345' ? [nba] : seriesId === '10346' ? [nhl] : []),
    fetchBook: async (tokenId) => books[tokenId] ?? book(tokenId, []),
    fetchSharpOdds: async (req): Promise<OddsFetchResult> => {
      calls.odds.push(req);
      const events = req.sportKey === 'icehockey_nhl' ? [nhlOdds] : [nbaOdds];
      const withLines = req.markets?.includes('spreads') ? events : events.map(({ lines: _l, ...e }) => e);
      return { events: withLines, quota: { remaining: 19_000, used: 1000, last: null } };
    },
    fetchMarket: async (id) => {
      throw new Error(`no market ${id}`);
    },
  };
  const venue = (name: 'polymarket' | 'kalshi'): VenueApi => ({
    venue: name,
    fetchBook: async (tokenId) => books[tokenId] ?? book(tokenId, []),
    fetchPrints: async () => [],
    settle: async () => null,
  });
  const kalshi: KalshiVenue = { ...venue('kalshi'), loadGames: async (league, withLines) => (league.key === 'nba' ? [kalshiGame(Boolean(withLines))] : []) };
  const config = loadConfig({ LEAGUES: 'nba', ODDS_API_KEY: 'test-key', ODDS_MONTHLY_BUDGET: '20000', ...env });
  const store = new MemoryStore(clock);
  const ext = new MemoryStrategyStore(store, clock);
  const runner = new StrategyRunner({ config, store: ext, logger: silentLogger, now: clock, lastOddsFetch: (s) => store.lastOddsFetch(s), venues: { polymarket: venue('polymarket'), kalshi } });
  const scanner = new Scanner({ config, store, logger: silentLogger, api, now: clock, strategies: withStrategies ? runner : undefined });
  return { w, store, ext, scanner, calls, ids: { heat, magic, heatSpread, bruins } };
}

const PAID = {
  LINE_MARKETS_ENABLED: 'true',
  EXTRA_LEAGUES: 'nhl',
  ODDS_REFRESH_TIERS: '30:5,120:15,360:60',
  STRATEGY_PM_TAKER_PLUS_ENABLED: 'true',
  STRATEGY_PM_MAKER_ENABLED: 'true',
  STRATEGY_KALSHI_TAKER_ENABLED: 'true',
  STRATEGY_KALSHI_MAKER_ENABLED: 'true',
};

describe('spreads, totals and extra leagues', () => {
  it('leaves the original taker unchanged with every new flag on', async () => {
    const runOnce = async (withStrategies: boolean) => {
      const s = setup(PAID, withStrategies);
      await s.scanner.init();
      await s.scanner.runCycle();
      const nbaSnapshots = s.store.snapshots.filter((x) => x.sportKey === 'basketball_nba');
      const legacy = { trades: await s.store.listTrades(), signals: s.store.signals, cash: await s.store.getCash(), snapshots: nbaSnapshots, games: [...s.store.games.keys()] };
      let json = JSON.stringify(legacy);
      for (const [k, v] of Object.entries(s.ids)) json = json.replaceAll(v, k);
      return JSON.parse(json.replace(/"\d{4,}"/g, '"ID"')) as typeof legacy;
    };
    const off = await runOnce(false);
    const on = await runOnce(true);
    expect(on.trades).toHaveLength(1);
    expect(on.trades[0]!.tokenId).toBe('heat');
    expect(on.games).toEqual(['pm-nba']);
    expect(on).toEqual(off);
  });

  it('asks for spreads and totals only when enabled, and books three credits per request', async () => {
    const on = setup(PAID);
    await on.scanner.init();
    await on.scanner.runCycle();
    expect(on.calls.odds.map((c) => [c.sportKey, c.markets])).toEqual([
      ['basketball_nba', ['h2h', 'spreads', 'totals']],
      ['icehockey_nhl', ['h2h', 'spreads', 'totals']],
    ]);
    expect(on.store.apiCalls.map((c) => c.cost)).toEqual([3, 3]);

    const off = setup({});
    await off.scanner.init();
    await off.scanner.runCycle();
    expect(off.calls.odds.map((c) => [c.sportKey, c.markets])).toEqual([['basketball_nba', ['h2h']]]);
  });

  it('runs the Polymarket taker variant on spreads in the original leagues and on every market in extra leagues', async () => {
    const { scanner, ext, ids } = setup(PAID);
    await scanner.init();
    const r = await scanner.runCycle();
    expect(r.errors).toEqual([]);
    const plus = await ext.listStrategyTrades({ strategy: 'pm_taker_plus' });
    const byLeague = Object.fromEntries(plus.map((t) => [t.league, t]));
    expect(byLeague.nba).toMatchObject({ tokenId: ids.heatSpread, marketType: 'spreads', line: -3.5, fairKey: 'Miami Heat|-3.5', fairNegate: false, selection: 'Heat -3.5', oddsEventId: 'o1' });
    expect(byLeague.nhl).toMatchObject({ tokenId: ids.bruins, marketType: 'moneyline', line: null, fairKey: 'Boston Bruins', sportKey: 'icehockey_nhl' });
    expect(plus).toHaveLength(2);
    expect(await ext.getStrategyCash('pm_taker_plus')).toBeCloseTo(1000 - plus.reduce((s, t) => s + t.cost, 0), 6);
  });

  it('lets the Kalshi taker take a spread priced off the same sharp line', async () => {
    const { scanner, ext } = setup(PAID);
    await scanner.init();
    await scanner.runCycle();
    const [kt] = await ext.listStrategyTrades({ strategy: 'kalshi_taker' });
    expect(kt).toMatchObject({ tokenId: 'KXNBASPREAD-26OCT16MIAORL-MIA3:yes', marketType: 'spreads', line: -3.5, fairKey: 'Miami Heat|-3.5', avgPrice: 0.4, selection: 'Miami Heat -3.5' });
  });

  it('keeps sharp spread/total snapshots for matched events only', async () => {
    const { scanner, ext } = setup(PAID);
    await scanner.init();
    await scanner.runCycle();
    expect(ext.lineSnapshots.map((s) => [s.oddsEventId, s.market, s.outcomes.length])).toEqual([
      ['o1', 'spreads', 2],
      ['o1', 'totals', 2],
    ]);
  });

  it('does nothing new with the flags off', async () => {
    const { scanner, ext, calls } = setup({ STRATEGY_PM_TAKER_PLUS_ENABLED: 'true' });
    await scanner.init();
    await scanner.runCycle();
    expect(calls.odds.map((c) => c.sportKey)).toEqual(['basketball_nba']);
    expect(await ext.listStrategyTrades({ strategy: 'pm_taker_plus' })).toEqual([]);
    expect(ext.lineSnapshots).toEqual([]);
  });
});
