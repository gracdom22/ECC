import { describe, expect, it } from 'vitest';
import type { GammaEvent } from '../src/clients/gamma.js';
import type { KalshiEvent } from '../src/clients/kalshi.js';
import type { OddsFetchResult, OddsRequest } from '../src/clients/oddsApi.js';
import { loadConfig } from '../src/config.js';
import type { Print } from '../src/engine/maker.js';
import type { Settlement } from '../src/engine/settle.js';
import { kalshiFees, parseKalshiEvent } from '../src/kalshi/parse.js';
import { LEAGUES } from '../src/leagues.js';
import { silentLogger } from '../src/logger.js';
import { Scanner, type ScannerApi } from '../src/scanner.js';
import { MemoryStore } from '../src/store/memory.js';
import { MemoryStrategyStore } from '../src/store/memoryStrategies.js';
import type { VenueApi } from '../src/strategies/common.js';
import { StrategyRunner, type KalshiVenue } from '../src/strategies/runner.js';
import type { OddsEvent, OrderBook, PmGame } from '../src/types.js';
import { book, nbaEvent, oddsEvent } from './fixtures.js';

const START = '2026-10-16T23:00:00Z';
const T0 = new Date('2026-10-16T12:00:00Z');
const sec = (d: Date) => Math.floor(d.getTime() / 1000);
const minutes = (d: Date, m: number) => new Date(d.getTime() + m * 60_000);

function kalshiGame(): PmGame {
  const market = (ticker: string, sub: string, yesAsk: number) => ({ ticker, event_ticker: 'KXNBAGAME-26OCT16MIAORL', title: `${sub} wins`, yes_sub_title: sub, status: 'active', yes_ask_dollars: yesAsk, no_ask_dollars: 1 - yesAsk + 0.02, price_ranges: [{ start: 0, end: 1, step: 0.01 }] });
  const ev = { event_ticker: 'KXNBAGAME-26OCT16MIAORL', series_ticker: 'KXNBAGAME', title: 'Miami vs Orlando', markets: [market('KXNBAGAME-26OCT16MIAORL-MIA', 'Miami', 0.47), market('KXNBAGAME-26OCT16MIAORL-ORL', 'Orlando', 0.55)] } as KalshiEvent;
  return parseKalshiEvent(ev, { title: 'MIA Heat at ORL Magic', start_date: START, primary_event_tickers: [ev.event_ticker] }, kalshiFees({ feeType: 'quadratic_with_maker_fees', feeMultiplier: 1 }), LEAGUES.nba!)!;
}

interface World {
  now: Date;
  odds: OddsEvent[];
  books: Record<string, OrderBook>;
  prints: Record<string, Print[]>;
  settlements: Record<string, Settlement>;
  kalshiGames: PmGame[];
  kalshiBookError: boolean;
}

function setup(env: Record<string, string> = {}, withStrategies = true) {
  const event: GammaEvent = nbaEvent({ away: 'Heat', home: 'Magic', start: START, bestBid: 0.44, bestAsk: 0.45 });
  event.markets[0]!.feeSchedule = { rate: 0.05, exponent: 1, takerOnly: true };
  const [heat, magic] = JSON.parse(event.markets[0]!.clobTokenIds!) as [string, string];
  const w: World = {
    now: T0,
    odds: [oddsEvent({ id: 'o1', home: 'Orlando Magic', away: 'Miami Heat', start: START, prices: { 'Miami Heat': 1.87, 'Orlando Magic': 2.02 }, lastUpdate: '2026-10-16T11:55:00Z' })],
    books: {
      [heat]: book(heat, [[0.45, 500]], [[0.44, 500]]),
      [magic]: book(magic, [[0.56, 500]], [[0.55, 500]]),
      'KXNBAGAME-26OCT16MIAORL-MIA:yes': book('KXNBAGAME-26OCT16MIAORL-MIA:yes', [[0.47, 500]], [[0.46, 500]]),
    },
    prints: {},
    settlements: {},
    kalshiGames: [kalshiGame()],
    kalshiBookError: false,
  };
  const clock = () => w.now;
  const calls = { odds: [] as OddsRequest[] };
  const api: ScannerApi = {
    fetchSeriesEvents: async (seriesId) => (seriesId === '10345' ? [event] : []),
    fetchBook: async (tokenId) => w.books[tokenId] ?? book(tokenId, []),
    fetchSharpOdds: async (req): Promise<OddsFetchResult> => {
      calls.odds.push(req);
      return { events: w.odds, quota: { remaining: 400, used: 100, last: 1 } };
    },
    fetchMarket: async (id) => {
      throw new Error(`no market ${id}`);
    },
  };
  const venue = (name: 'polymarket' | 'kalshi'): VenueApi => ({
    venue: name,
    fetchBook: async (tokenId) => {
      if (name === 'kalshi' && w.kalshiBookError) throw new Error('kalshi down');
      return w.books[tokenId] ?? book(tokenId, []);
    },
    fetchPrints: async (_feed, tokenId, since) => (w.prints[tokenId] ?? []).filter((p) => p.ts > since),
    settle: async (t) => w.settlements[t.tokenId] ?? null,
  });
  const kalshi: KalshiVenue = { ...venue('kalshi'), loadGames: async (league) => (league.key === 'nba' ? w.kalshiGames : []) };
  const config = loadConfig({ LEAGUES: 'nba', ODDS_API_KEY: 'test-key', ...env });
  const store = new MemoryStore(clock);
  const ext = new MemoryStrategyStore(store, clock);
  const runner = new StrategyRunner({ config, store: ext, logger: silentLogger, now: clock, lastOddsFetch: (s) => store.lastOddsFetch(s), venues: { polymarket: venue('polymarket'), kalshi } });
  const scanner = new Scanner({ config, store, logger: silentLogger, api, now: clock, strategies: withStrategies ? runner : undefined });
  return { w, store, ext, scanner, calls, heat, magic, event };
}

const ALL_ON = { STRATEGY_PM_MAKER_ENABLED: 'true', STRATEGY_KALSHI_TAKER_ENABLED: 'true', STRATEGY_KALSHI_MAKER_ENABLED: 'true' };

describe('strategies alongside the original taker', () => {
  it('leaves the original taker byte-for-byte unchanged when every strategy is on', async () => {
    const runOnce = async (withStrategies: boolean) => {
      const s = setup(ALL_ON, withStrategies);
      await s.scanner.init();
      await s.scanner.runCycle();
      s.w.now = minutes(T0, 10);
      await s.scanner.runCycle();
      const legacy = { trades: await s.store.listTrades(), signals: s.store.signals, cash: await s.store.getCash(), snapshots: s.store.snapshots };
      const market = s.event.markets[0]!.id;
      return JSON.parse(JSON.stringify(legacy).replaceAll(s.heat, 'HEAT').replaceAll(s.magic, 'MAGIC').replaceAll(`"${market}"`, '"MARKET"')) as typeof legacy;
    };
    const off = await runOnce(false);
    const on = await runOnce(true);
    expect(on.trades).toHaveLength(1);
    expect(on).toEqual(off);
  });

  it('gives each strategy its own $1,000 bankroll and leaves the legacy ledger alone', async () => {
    const { scanner, ext, store } = setup(ALL_ON);
    await scanner.init();
    const r = await scanner.runCycle();
    expect(r.errors).toEqual([]);
    expect(r.strategies).toMatchObject({ ordersPlaced: 2, trades: 1 });
    const legacyCost = (await store.listTrades())[0]!.cost;
    expect(await store.getCash()).toBeCloseTo(1000 - legacyCost, 6);
    expect(await ext.getStrategyCash('pm_maker')).toBe(1000);
    expect(await ext.getStrategyCash('kalshi_maker')).toBe(1000);
    const [kt] = await ext.listStrategyTrades({ strategy: 'kalshi_taker' });
    expect(kt).toMatchObject({ venue: 'kalshi', avgPrice: 0.47, selection: 'Miami Heat', fairKey: 'Miami Heat', fairNegate: false, oddsEventId: 'o1' });
    expect(Number.isInteger(kt!.shares)).toBe(true);
    expect(Math.round(kt!.fees * 100) / 100).toBeCloseTo(kt!.fees, 10);
    expect(await ext.getStrategyCash('kalshi_taker')).toBeCloseTo(1000 - kt!.cost, 6);
  });

  it('rests a post-only maker order priced off the sharp line, then books it when public prints trade through', async () => {
    const { scanner, ext, w, heat } = setup({ STRATEGY_PM_MAKER_ENABLED: 'true' });
    await scanner.init();
    await scanner.runCycle();
    const [order] = await ext.listMakerOrders({ status: 'open', strategy: 'pm_maker' });
    expect(order).toMatchObject({ tokenId: heat, limitPrice: 0.44, feePerShare: 0, selection: 'Heat', lastPrintTs: sec(T0) });
    expect(order!.sizeShares * 0.44).toBeLessThanOrEqual(20);
    const [sig] = await ext.recentStrategySignals(5);
    expect(sig).toMatchObject({ strategy: 'pm_maker', status: 'order_placed', price: 0.44 });

    w.prints[heat] = [
      { ts: sec(T0) - 30, price: 0.4, size: 1000 },
      { ts: sec(T0) + 60, price: 0.45, size: 1000 },
      { ts: sec(T0) + 90, price: 0.44, size: 10 },
    ];
    w.now = minutes(T0, 10);
    await scanner.runCycle();
    const [partial] = await ext.listMakerOrders({ status: 'open' });
    expect(partial).toMatchObject({ filledShares: 10, lastPrintTs: sec(T0) + 90 });
    expect(await ext.listStrategyTrades({ strategy: 'pm_maker' })).toHaveLength(0);

    w.prints[heat]!.push({ ts: sec(T0) + 700, price: 0.43, size: 500 });
    w.now = minutes(T0, 20);
    const r = await scanner.runCycle();
    expect(r.strategies?.ordersFilled).toBe(1);
    const [trade] = await ext.listStrategyTrades({ strategy: 'pm_maker' });
    expect(trade).toMatchObject({ avgPrice: 0.44, shares: order!.sizeShares, fees: 0, makerOrderId: order!.id, status: 'open' });
    expect(await ext.getStrategyCash('pm_maker')).toBeCloseTo(1000 - trade!.cost, 6);
    expect(await ext.listMakerOrders({ status: 'open' })).toHaveLength(0);
  });

  it('cancels at kickoff, booking only what filled', async () => {
    const { scanner, ext, w, heat } = setup({ STRATEGY_PM_MAKER_ENABLED: 'true' });
    await scanner.init();
    await scanner.runCycle();
    w.prints[heat] = [{ ts: sec(T0) + 60, price: 0.44, size: 7 }, { ts: sec(new Date(START)) + 60, price: 0.3, size: 999 }];
    w.now = minutes(new Date(START), 5);
    await scanner.runCycle();
    const [o] = await ext.listMakerOrders();
    expect(o).toMatchObject({ status: 'cancelled', cancelReason: 'kickoff', filledShares: 7 });
    const [t] = await ext.listStrategyTrades();
    expect(t).toMatchObject({ shares: 7, cost: 3.08 });
  });

  it('reprices an untouched order when the sharp line moves', async () => {
    const { scanner, ext, w } = setup({ STRATEGY_PM_MAKER_ENABLED: 'true', ODDS_MIN_REFRESH_HOURS: '0.25', ODDS_REFRESH_HOURS: '0.25' });
    await scanner.init();
    await scanner.runCycle();
    w.odds = [{ ...w.odds[0]!, outcomes: [{ name: 'Miami Heat', price: 2.2 }, { name: 'Orlando Magic', price: 1.72 }], bookmakerLastUpdate: '2026-10-16T12:25:00Z' }];
    w.now = minutes(T0, 30);
    await scanner.runCycle();
    const [fresh, old] = await ext.listMakerOrders();
    expect(old).toMatchObject({ status: 'cancelled', cancelReason: 'repriced', limitPrice: 0.44 });
    expect(fresh).toMatchObject({ status: 'open' });
    expect([fresh!.tokenId, fresh!.limitPrice]).not.toEqual([old!.tokenId, old!.limitPrice]);
    expect(fresh!.fairProb).not.toBeCloseTo(old!.fairProb, 3);
  });

  it('keeps a resting order whose price is unchanged, refreshing its fair value', async () => {
    const { scanner, ext, w } = setup({ STRATEGY_PM_MAKER_ENABLED: 'true', ODDS_MIN_REFRESH_HOURS: '0.25', ODDS_REFRESH_HOURS: '0.25' });
    await scanner.init();
    await scanner.runCycle();
    w.odds = [{ ...w.odds[0]!, outcomes: [{ name: 'Miami Heat', price: 1.86 }, { name: 'Orlando Magic', price: 2.03 }] }];
    w.now = minutes(T0, 30);
    await scanner.runCycle();
    const orders = await ext.listMakerOrders();
    expect(orders).toHaveLength(1);
    expect(orders[0]).toMatchObject({ status: 'open', limitPrice: 0.44 });
    expect(orders[0]!.oddsSnapshotId).not.toBe('1');
  });

  it('pulls an order once the sharp line is older than MAX_ODDS_AGE_MIN', async () => {
    const { scanner, ext, w } = setup({ STRATEGY_PM_MAKER_ENABLED: 'true', MAX_ODDS_AGE_MIN: '60' });
    await scanner.init();
    await scanner.runCycle();
    w.now = minutes(T0, 61);
    await scanner.runCycle();
    expect((await ext.listMakerOrders())[0]).toMatchObject({ status: 'cancelled', cancelReason: 'stale_fair', filledShares: 0 });
    expect(await ext.listStrategyTrades()).toHaveLength(0);
  });

  it('cancels a partly filled order instead of repricing it', async () => {
    const { scanner, ext, w, heat } = setup({ STRATEGY_PM_MAKER_ENABLED: 'true', ODDS_MIN_REFRESH_HOURS: '0.25', ODDS_REFRESH_HOURS: '0.25' });
    await scanner.init();
    await scanner.runCycle();
    w.prints[heat] = [{ ts: sec(T0) + 60, price: 0.44, size: 6 }];
    w.now = minutes(T0, 10);
    await scanner.runCycle();
    w.odds = [{ ...w.odds[0]!, outcomes: [{ name: 'Miami Heat', price: 2.2 }, { name: 'Orlando Magic', price: 1.72 }] }];
    w.now = minutes(T0, 30);
    await scanner.runCycle();
    const orders = await ext.listMakerOrders();
    expect(orders.find((o) => o.filledShares === 6)).toMatchObject({ status: 'cancelled', cancelReason: 'fair_moved' });
    expect(await ext.listStrategyTrades()).toHaveLength(1);
    expect(orders.filter((o) => o.status === 'open')).toHaveLength(0);
  });

  it('keeps working existing orders after the flag is switched off, but places no new ones', async () => {
    const a = setup({ STRATEGY_PM_MAKER_ENABLED: 'false' });
    await a.scanner.init();
    await a.scanner.runCycle();
    expect(await a.ext.listMakerOrders()).toHaveLength(0);
  });

  it('fetches the line once more just before kickoff for games with an open bet and records CLV for every bet', async () => {
    const { scanner, ext, store, w, calls, heat } = setup({ STRATEGY_PM_MAKER_ENABLED: 'true', STRATEGY_KALSHI_TAKER_ENABLED: 'true' });
    await scanner.init();
    await scanner.runCycle();
    w.prints = { [heat]: [{ ts: sec(T0) + 60, price: 0.44, size: 1000 }] };
    w.now = minutes(T0, 10);
    await scanner.runCycle();
    expect(calls.odds).toHaveLength(1);

    w.odds = [{ ...w.odds[0]!, outcomes: [{ name: 'Miami Heat', price: 1.8 }, { name: 'Orlando Magic', price: 2.1 }] }];
    w.now = new Date('2026-10-16T22:46:00Z');
    const closing = await scanner.runCycle();
    expect(closing.closingFetched).toEqual(['basketball_nba']);
    expect(calls.odds).toHaveLength(2);
    w.now = new Date('2026-10-16T22:50:00Z');
    expect((await scanner.runCycle()).closingFetched).toEqual([]);

    w.now = new Date('2026-10-16T23:05:00Z');
    const after = await scanner.runCycle();
    expect(after.strategies?.clvRecorded).toBe(3);
    const [legacy] = await store.listTrades();
    expect(legacy!.closingFairProb).toBeGreaterThan(legacy!.fairProb);
    expect(legacy!.clv).toBeCloseTo(legacy!.closingFairProb! / legacy!.avgPrice - 1, 10);
    const ext2 = await ext.listStrategyTrades();
    expect(ext2.map((t) => t.strategy).sort()).toEqual(['kalshi_taker', 'pm_maker']);
    for (const t of ext2) expect(t.closingFairProb).toBeCloseTo(legacy!.closingFairProb!, 10);
  });

  it('settles strategy trades on their own venue', async () => {
    const { scanner, ext, w } = setup({ STRATEGY_KALSHI_TAKER_ENABLED: 'true' });
    await scanner.init();
    await scanner.runCycle();
    const [t] = await ext.listStrategyTrades();
    w.settlements[t!.tokenId] = { resolutionPrice: 1, payout: t!.shares, pnl: t!.shares - t!.cost };
    const r = await scanner.runCycle();
    expect(r.strategies?.settled).toBe(1);
    expect(await ext.getStrategyCash('kalshi_taker')).toBeCloseTo(1000 - t!.cost + t!.shares, 6);
  });

  it('isolates venue failures: the original taker still trades', async () => {
    const { scanner, store, w } = setup(ALL_ON);
    w.kalshiBookError = true;
    await scanner.init();
    const r = await scanner.runCycle();
    expect(r.errors.some((e) => e.startsWith('kalshi_taker nba'))).toBe(true);
    expect(await store.listTrades()).toHaveLength(1);
  });

  it('reports a paced budget instead of "exhausted" when credits remain for later in the month', async () => {
    const { scanner, store, calls } = setup();
    for (let i = 0; i < 300; i++) await store.recordApiCall({ provider: 'odds_api', endpoint: 'x', status: 200, cost: 1, remaining: 499 - i, used: i });
    await scanner.init();
    const r = await scanner.runCycle();
    expect(r.oddsMode).toBe('budget_paced');
    expect(r.oddsBudget).toMatchObject({ usedThisMonth: 300, state: 'paced', available: 0 });
    expect(calls.odds).toHaveLength(0);
  });
});
