import { describe, expect, it, vi } from 'vitest';
import type { GammaEvent, GammaMarket } from '../src/clients/gamma.js';
import { loadConfig } from '../src/config.js';
import { createLogger } from '../src/logger.js';
import { Scanner } from '../src/scanner.js';
import { buildState, renderDashboard } from '../src/server.js';
import { MemoryStore } from '../src/store/memory.js';
import type { OrderBook } from '../src/types.js';
import type { StationCalibration } from '../src/weather/calibration.js';
import type { EnsembleDailyForecast, WeatherApi } from '../src/weather/clients.js';
import { MemoryWeatherStore } from '../src/weather/memoryStore.js';
import { parseRawMetarFeed } from '../src/weather/metar.js';
import { WeatherRunner, type WeatherConfig } from '../src/weather/runner.js';
import { WEATHER_STATIONS_BY_KEY } from '../src/weather/stations.js';

const silentLogger = createLogger('error');

function makeCal(stationKey: string, icao: string, unit: 'C' | 'F'): StationCalibration {
  return {
    stationKey,
    icao,
    unit,
    modelKeys: ['ecmwf_ifs025', 'ecmwf_aifs025', 'icon_seamless', 'gfs_seamless', 'gem_global'],
    intercept: 0,
    weights: [0.2, 0.2, 0.2, 0.2, 0.2],
    sinCoef: 0,
    cosCoef: 0,
    varBase: 1.0, // sigma = 1.0°C when spread = 0
    varSpreadCoef: 0,
    minSigmaC: 0.6,
    trainedOn: { startDate: '2025-01-01', endDate: '2026-03-31', n: 400 },
    testedOn: { startDate: '2026-04-01', endDate: '2026-12-15', n: 250 },
    oosMetrics: {
      calibrated: { n: 250, maeC: 0.7, rmseC: 0.9, biasC: 0, multiClassBrier: 0.65, perBucketBrier: 0.059, logLoss: 1.3, gaussianNll: 1.3, coverage80: 0.82 },
      rawEnsemble: { n: 250, maeC: 1.0, rmseC: 1.3, biasC: -0.5, multiClassBrier: 0.8, perBucketBrier: 0.072, logLoss: 1.7, gaussianNll: 1.7, coverage80: 0.65 },
      maeImprovementC: 0.3,
      brierImprovement: 0.15,
      logLossImprovement: 0.4,
    },
    passedGate: true,
    gateReason: 'PASS',
  };
}

function makeLondonEvent(dateStr: string): GammaEvent {
  const mk = (id: string, label: string, ask: number): GammaMarket => ({
    id,
    question: `Will the highest temperature in London be ${label} on ${dateStr}?`,
    conditionId: `cond-${id}`,
    slug: `london-${id}`,
    outcomes: JSON.stringify(['Yes', 'No']),
    outcomePrices: JSON.stringify([String(ask), String(1 - ask)]),
    clobTokenIds: JSON.stringify([`tok-${id}`, `no-${id}`]),
    groupItemTitle: label,
    acceptingOrders: true,
    closed: false,
    bestBid: ask - 0.02,
    bestAsk: ask,
    feesEnabled: true,
    feeSchedule: { rate: 0.01, exponent: 1, takerOnly: true, rebateRate: 0.25 },
    orderPriceMinTickSize: 0.01,
    orderMinSize: 5,
  });

  return {
    id: `ev-london-${dateStr}`,
    slug: `highest-temperature-in-london-on-december-${dateStr.slice(-2)}-2026`,
    title: `Highest temperature in London on December ${Number(dateStr.slice(-2))}?`,
    endDate: `${dateStr}T12:00:00Z`,
    closed: false,
    description: `This market will resolve to the temperature range that contains the highest temperature reported at London City Airport (EGLC) on ${dateStr}. Routine (METAR) only, SPECI excluded.`,
    markets: [
      mk('m-lo', '9°C or below', 0.2),
      mk('m-10', '10°C', 0.28), // Model N(10, 1^2) gives ~38.3% -> ~10pp edge!
      mk('m-hi', '11°C or higher', 0.45),
    ],
  } as unknown as GammaEvent;
}

function makeConfig(overrides: Partial<WeatherConfig> = {}): WeatherConfig {
  return {
    enabled: true,
    stations: [WEATHER_STATIONS_BY_KEY.london!],
    startingBankroll: 5000,
    kellyFraction: 0.25,
    maxStakeUsd: 60,
    minStakeUsd: 10,
    maxStakePct: 0.015,
    maxCityDayExposureUsd: 75,
    maxRegionalExposureUsd: 150,
    maxOpenExposurePct: 0.25,
    maxDailyLossPct: 0.05,
    maxDrawdownPct: 0.3,
    maxSlippage: 0.01,
    minEdge: 0.045,
    maxEdge: 0.25,
    maxSpread: 0.08,
    makerMaxBelowBid: 0.02,
    minLeadHours: 18,
    maxLeadHours: 36,
    makerCancelLeadHours: 4,
    scanIntervalMin: 30,
    paperTradingEnabled: true,
    takerEnabled: true,
    makerEnabled: true,
    ...overrides,
  };
}

describe('WeatherRunner end-to-end (strict isolation, depth cap, queue-aware maker fills, METAR settlement)', () => {
  it('stays completely dormant by default when WEATHER_ENABLED=false', async () => {
    const cfg = loadConfig({});
    expect(cfg.weather.enabled).toBe(false);
    expect(cfg.weather.startingBankroll).toBe(5000);
    expect(cfg.weather.takerEnabled).toBe(false);
    expect(cfg.weather.makerEnabled).toBe(false);

    const store = new MemoryWeatherStore();
    const fetchEvents = vi.fn();
    const api = { fetchWeatherSeriesEvents: fetchEvents } as unknown as WeatherApi;
    const runner = new WeatherRunner({ config: cfg.weather, store, api, logger: silentLogger });
    await runner.init();
    const counters = await runner.runCycle({ force: true });
    expect(counters.stationsScanned).toBe(0);
    expect(fetchEvents).not.toHaveBeenCalled();
  });

  it('executes weather_pm_taker with 0.50% weather_fees & <=1c depth cap, and weather_pm_maker with strict queue-aware fills', async () => {
    let clock = new Date('2026-12-18T18:00:00Z'); // 30h before London Dec 19 end -> inside 18-36h window!
    const store = new MemoryWeatherStore(() => clock);

    // Order book for 10°C bucket: ask at 0.28 has 100 shares ($28), 0.29 has 50 shares ($14.5), 0.35 (outside <=1c) has 500 shares!
    // Bid at 0.26 has 100 shares, 0.27 has 80 shares (queueAhead if we join 0.27).
    const book10: OrderBook = {
      tokenId: 'tok-m-10',
      asks: [
        { price: 0.28, size: 100 }, // ~$28.20 all-in
        { price: 0.29, size: 50 }, // ~$14.60 all-in -> total <=1c depth ~$42.80 (< $60 max -> capped by book depth!)
        { price: 0.35, size: 500 }, // >1c slippage -> MUST NOT BE WALKED!
      ],
      bids: [
        { price: 0.27, size: 80 }, // 80 shares ahead of us if we bid 0.27
        { price: 0.26, size: 200 },
      ],
      timestamp: Math.floor(clock.getTime() / 1000),
    };

    const thinBook: OrderBook = {
      tokenId: 'tok-m-lo',
      asks: [{ price: 0.2, size: 10 }], // $2 depth < $10 min -> skipped!
      bids: [{ price: 0.19, size: 10 }],
      timestamp: Math.floor(clock.getTime() / 1000),
    };

    const prints: Array<{ ts: number; price: number; size: number }> = [];
    let resolvedMarket: GammaMarket = {
      id: 'm-10',
      question: 'Will the highest temperature in London be 10°C on 2026-12-19?',
      conditionId: 'cond-m-10',
      slug: 'london-m-10',
      outcomes: JSON.stringify(['Yes', 'No']),
      outcomePrices: JSON.stringify(['0.30', '0.70']),
      clobTokenIds: JSON.stringify(['tok-m-10', 'no-m-10']),
      closed: false,
      umaResolutionStatus: null,
    };

    const api: WeatherApi = {
      fetchWeatherSeriesEvents: async () => [makeLondonEvent('2026-12-18'), makeLondonEvent('2026-12-19'), makeLondonEvent('2026-12-21')],
      fetchStationForecasts: async () =>
        new Map<string, EnsembleDailyForecast>([
          [
            '2026-12-19',
            {
              targetDate: '2026-12-19',
              modelMeans: { ecmwf_ifs025: 10, ecmwf_aifs025: 10, icon_seamless: 10, gfs_seamless: 10, gem_global: 10 },
              memberStdC: 0.8,
              memberCount: 194,
              nwsHighC: null,
            },
          ],
        ]),
      fetchRoutineMetarObservations: async () =>
        parseRawMetarFeed(
          [
            'METAR EGLC 191350Z AUTO 20006KT 9999 10/06 Q1015', // 10°C routine -> WINS 10°C bucket!
            'SPECI EGLC 191410Z AUTO 20010KT 9999 13/06 Q1015', // 13°C SPECI -> MUST BE IGNORED!
            'METAR EGLC 200020Z AUTO 20005KT 9999 07/05 Q1016',
          ].join('\n'),
          new Date('2026-12-20T06:00:00Z'),
        ),
      fetchBook: async (tokenId) => (tokenId === 'tok-m-10' ? book10 : thinBook),
      fetchMarket: async () => resolvedMarket,
      fetchPrints: async () => prints,
    };

    const runner = new WeatherRunner({
      config: makeConfig(),
      store,
      api,
      logger: silentLogger,
      now: () => clock,
      calibrations: { london: makeCal('london', 'EGLC', 'C') },
    });
    await runner.init();

    expect(await store.getCash('weather_pm_taker')).toBe(5000);
    expect(await store.getCash('weather_pm_maker')).toBe(5000);

    // Cycle 1: discovers ONLY 2026-12-19 (Dec 18 is 6h < 18h, Dec 21 is 78h > 36h)
    const c1 = await runner.runCycle({ force: true });
    expect(c1.eventsInWindow).toBe(1);
    expect(c1.takerTrades).toBe(1);
    expect(c1.makerOrdersPlaced).toBe(1);

    // Verify taker trade: capped at <=1c depth (~$42.80, well below $60 max), paid weather_fees!
    const takerTrades = await store.listTrades({ strategy: 'weather_pm_taker' });
    expect(takerTrades).toHaveLength(1);
    expect(takerTrades[0]!.cost).toBeLessThan(45);
    expect(takerTrades[0]!.cost).toBeGreaterThan(40);
    expect(takerTrades[0]!.fees).toBeGreaterThan(0.25);
    expect(takerTrades[0]!.estimatedRebateUsd).toBe(0);
    expect(await store.getCash('weather_pm_taker')).toBeCloseTo(5000 - takerTrades[0]!.cost, 2);

    // Verify maker order: resting at 0.27 with queueAheadShares = 80 (from book.bids at 0.27)
    const openOrders = await store.listMakerOrders({ status: 'open' });
    expect(openOrders).toHaveLength(1);
    expect(openOrders[0]!.limitPrice).toBe(0.27);
    expect(openOrders[0]!.queueAheadShares).toBe(80);

    // Shallow first-touch print at 0.27 for 50 shares -> MUST NOT FILL (queue ahead = 80)!
    clock = new Date('2026-12-18T19:00:00Z');
    prints.push({ ts: Math.floor(clock.getTime() / 1000) - 60, price: 0.27, size: 50 });
    await runner.processOpenMakerOrders();
    expect(await store.listTrades({ strategy: 'weather_pm_maker' })).toHaveLength(0);
    const afterTouch = await store.listMakerOrders({ status: 'open' });
    expect(afterTouch[0]!.queueConsumedShares).toBe(50);

    // Strict price-through print at 0.26 -> FILLS cleanly with 0% maker fee + separate 25% rebate estimate!
    clock = new Date('2026-12-18T20:00:00Z');
    prints.push({ ts: Math.floor(clock.getTime() / 1000) - 10, price: 0.26, size: 10 });
    await runner.processOpenMakerOrders();
    const makerTrades = await store.listTrades({ strategy: 'weather_pm_maker' });
    expect(makerTrades).toHaveLength(1);
    expect(makerTrades[0]!.fees).toBe(0);
    expect(makerTrades[0]!.estimatedRebateUsd).toBeGreaterThan(0);
    // Cash ledger reflects base fill cost ONLY (rebate tracked separately, never inflated into cash)
    expect(await store.getCash('weather_pm_maker')).toBeCloseTo(5000 - makerTrades[0]!.cost, 2);

    // Settlement: Polymarket resolves YES = 1.0, AviationWeather routine METAR confirms 10°C (SPECI 13°C excluded!)
    clock = new Date('2026-12-20T06:00:00Z');
    resolvedMarket = {
      ...resolvedMarket,
      closed: true,
      umaResolutionStatus: 'resolved',
      outcomePrices: JSON.stringify(['1', '0']),
    };
    const settledCount = await runner.settleOpenTrades();
    expect(settledCount).toBe(2);

    const settledAll = await store.listTrades({ status: 'settled' });
    expect(settledAll).toHaveLength(2);
    for (const t of settledAll) {
      expect(t.pnl).toBeGreaterThan(0);
      expect(t.observedMetarMaxC).toBe(10);
      expect(t.observedSettlementValue).toBe(10);
      expect(t.modelBrier).not.toBeNull();
      expect(t.marketBrier).not.toBeNull();
      // Model predicted ~38.3% while market mid was 27.5% -> model beat market on both Brier & log-loss!
      expect(t.modelBrier!).toBeLessThan(t.marketBrier!);
      expect(t.modelLogLoss!).toBeLessThan(t.marketLogLoss!);
    }

    // Dashboard & /api/state expose weather cleanly without modifying existing sports cards!
    const appCfg = loadConfig({ WEATHER_ENABLED: 'true', WEATHER_STATIONS: 'london' });
    const sportsStore = new MemoryStore();
    await sportsStore.ensureBankroll(1000);
    const scanner = new Scanner({
      config: appCfg,
      store: sportsStore,
      logger: silentLogger,
      api: {
        fetchSeriesEvents: async () => [],
        fetchBook: async () => book10,
        fetchSharpOdds: async () => ({ events: [], quota: { remaining: null, used: null, last: null } }),
        fetchMarket: async () => resolvedMarket,
      },
    });
    const state = await buildState(sportsStore, scanner, appCfg, undefined, store, runner);
    expect(state.weather.enabled).toBe(true);
    expect(state.weather.strategies).toHaveLength(2);
    expect(state.weather.settledTrades).toHaveLength(2);

    const html = renderDashboard(state);
    expect(html).toContain('Estrategia original (Polymarket tomador)');
    expect(html).toContain('Experimento clima diario');
    expect(html).toContain('Clima · Polymarket tomador');
    expect(html).toContain('Clima · Polymarket creador');
  });

  it('skips buckets below $10 depth and cancels resting maker order when window closes', async () => {
    let clock = new Date('2026-12-18T18:00:00Z');
    const store = new MemoryWeatherStore(() => clock);
    const thinBook: OrderBook = {
      tokenId: 'tok-m-10',
      asks: [{ price: 0.28, size: 15 }], // $4.20 < $10 min -> skipped!
      bids: [{ price: 0.27, size: 15 }],
      timestamp: Math.floor(clock.getTime() / 1000),
    };
    const api: WeatherApi = {
      fetchWeatherSeriesEvents: async () => [makeLondonEvent('2026-12-19')],
      fetchStationForecasts: async () =>
        new Map([
          [
            '2026-12-19',
            {
              targetDate: '2026-12-19',
              modelMeans: { ecmwf_ifs025: 10, ecmwf_aifs025: 10, icon_seamless: 10, gfs_seamless: 10, gem_global: 10 },
              memberStdC: 0.8,
              memberCount: 194,
              nwsHighC: null,
            },
          ],
        ]),
      fetchRoutineMetarObservations: async () => [],
      fetchBook: async () => thinBook,
      fetchMarket: async () => makeLondonEvent('2026-12-19').markets[1]!,
      fetchPrints: async () => [],
    };
    const runner = new WeatherRunner({
      config: makeConfig(),
      store,
      api,
      logger: silentLogger,
      now: () => clock,
      calibrations: { london: makeCal('london', 'EGLC', 'C') },
    });
    await runner.init();
    const c = await runner.runCycle({ force: true });
    expect(c.takerTrades).toBe(0);
    expect(c.makerOrdersPlaced).toBe(0);
    const sigs = await store.recentSignals(10);
    expect(sigs.some((s) => s.status === 'insufficient_liquidity')).toBe(true);

    // Manually seed an open maker order and advance clock past makerCancelLeadHours (4h before end) -> cancels cleanly!
    await store.insertMakerOrder({
      strategy: 'weather_pm_maker',
      signalId: null,
      stationKey: 'london',
      region: 'europe_west',
      targetDate: '2026-12-19',
      targetDayEndUtc: '2026-12-20T00:00:00.000Z',
      eventId: 'ev-london-2026-12-19',
      eventTitle: 'Highest temperature in London on December 19?',
      marketId: 'm-10',
      conditionId: 'cond-m-10',
      tokenId: 'tok-m-10',
      bucketLabel: '10°C',
      outcomeIndex: 0,
      limitPrice: 0.27,
      sizeShares: 100,
      modelProb: 0.38,
      marketPriceAtEntry: 0.275,
      forecastId: null,
      queueAheadShares: 50,
      placedAt: clock.toISOString(),
      lastPrintTs: Math.floor(clock.getTime() / 1000),
    });
    clock = new Date('2026-12-19T21:00:00Z'); // 3h left < 4h cutoff
    await runner.processOpenMakerOrders();
    const orders = await store.listMakerOrders();
    expect(orders[0]!.status).toBe('cancelled');
    expect(orders[0]!.cancelReason).toBe('window_closed');
  });

  it('enforces regional correlation cap across London, Paris, and Amsterdam on the same day, supports queue_depleted fills, and reprices/cancels on forecast move', async () => {
    let clock = new Date('2026-12-18T18:00:00Z');
    const store = new MemoryWeatherStore(() => clock);
    const stations = [
      WEATHER_STATIONS_BY_KEY.london!,
      WEATHER_STATIONS_BY_KEY.paris!,
      WEATHER_STATIONS_BY_KEY.amsterdam!,
    ];

    const mkEventFor = (st: typeof stations[number]): GammaEvent => {
      const mk = (id: string, label: string, ask: number): GammaMarket => ({
        id: `${st.key}-${id}`,
        question: `Will the highest temperature in ${st.city} be ${label} on December 19?`,
        conditionId: `cond-${st.key}-${id}`,
        slug: `${st.key}-${id}`,
        outcomes: JSON.stringify(['Yes', 'No']),
        outcomePrices: JSON.stringify([String(ask), String(1 - ask)]),
        clobTokenIds: JSON.stringify([`tok-${st.key}-${id}`, `no-${st.key}-${id}`]),
        groupItemTitle: label,
        acceptingOrders: true,
        closed: false,
        bestBid: ask - 0.02,
        bestAsk: ask,
        feesEnabled: true,
        feeSchedule: { rate: 0.01, exponent: 1, takerOnly: true, rebateRate: 0.25 },
        orderPriceMinTickSize: 0.01,
        orderMinSize: 5,
      });
      return {
        id: `ev-${st.key}-2026-12-19`,
        slug: `highest-temperature-in-${st.key}-on-december-19-2026`,
        title: `Highest temperature in ${st.city} on December 19?`,
        endDate: '2026-12-19T12:00:00Z',
        closed: false,
        description: `Highest temperature at ${st.airportName} (${st.icao}) from routine (METAR) observations.`,
        markets: [mk('lo', '9°C or below', 0.2), mk('10', '10°C', 0.28), mk('hi', '11°C or higher', 0.45)],
      } as unknown as GammaEvent;
    };

    let forecastTemp = 10;
    const printsByToken = new Map<string, Array<{ ts: number; price: number; size: number }>>();
    const deepBook = (tokenId: string): OrderBook => ({
      tokenId,
      asks: [{ price: 0.28, size: 500 }],
      bids: [{ price: 0.27, size: 40 }],
      timestamp: Math.floor(clock.getTime() / 1000),
    });

    const api: WeatherApi = {
      fetchWeatherSeriesEvents: async (seriesId) => {
        const st = stations.find((s) => s.seriesId === seriesId)!;
        return [mkEventFor(st)];
      },
      fetchStationForecasts: async () =>
        new Map([
          [
            '2026-12-19',
            {
              targetDate: '2026-12-19',
              modelMeans: {
                ecmwf_ifs025: forecastTemp,
                ecmwf_aifs025: forecastTemp,
                icon_seamless: forecastTemp,
                gfs_seamless: forecastTemp,
                gem_global: forecastTemp,
              },
              memberStdC: 0.7,
              memberCount: 194,
              nwsHighC: null,
            },
          ],
        ]),
      fetchRoutineMetarObservations: async () => [],
      fetchBook: async (tokenId) => deepBook(tokenId),
      fetchMarket: async () => mkEventFor(stations[0]!).markets[1]!,
      fetchPrints: async (_cond, tokenId) => printsByToken.get(tokenId) ?? [],
    };

    // Regional cap = $110 -> London ($60) + Paris ($50 capped by regional headroom) = $110 -> Amsterdam BLOCKED!
    const runner = new WeatherRunner({
      config: makeConfig({ stations, maxStakeUsd: 60, maxRegionalExposureUsd: 110 }),
      store,
      api,
      logger: silentLogger,
      now: () => clock,
      calibrations: {
        london: makeCal('london', 'EGLC', 'C'),
        paris: makeCal('paris', 'LFPB', 'C'),
        amsterdam: makeCal('amsterdam', 'EHAM', 'C'),
      },
    });
    await runner.init();
    const c1 = await runner.runCycle({ force: true });
    expect(c1.stationsScanned).toBe(3);
    expect(c1.takerTrades).toBe(2); // London + Paris only; Amsterdam blocked by europe_west regional cap!

    const takerTrades = await store.listTrades({ strategy: 'weather_pm_taker' });
    const totalWestExposure = takerTrades.reduce((s, t) => s + t.cost, 0);
    expect(totalWestExposure).toBeLessThanOrEqual(110.01);
    const sigs = await store.recentSignals(50);
    expect(sigs.some((s) => s.stationKey === 'amsterdam' && s.status === 'risk_blocked' && s.reason?.includes('regional correlation cap'))).toBe(true);

    // Queue-depleted fill on London's maker order: queueAhead=40, sizeShares≈222 -> print 300 shares AT 0.27 fills!
    const openMaker = await store.listMakerOrders({ status: 'open' });
    const londonOrder = openMaker.find((o) => o.stationKey === 'london')!;
    const parisOrder = openMaker.find((o) => o.stationKey === 'paris')!;
    clock = new Date('2026-12-18T19:00:00Z');
    printsByToken.set(londonOrder.tokenId, [
      { ts: Math.floor(clock.getTime() / 1000) - 5, price: londonOrder.limitPrice, size: londonOrder.queueAheadShares + londonOrder.sizeShares + 10 },
    ]);
    await runner.processOpenMakerOrders();
    const filledMaker = await store.listTrades({ strategy: 'weather_pm_maker' });
    expect(filledMaker.some((t) => t.stationKey === 'london')).toBe(true);

    // Now forecast jumps to 15°C -> Paris resting order on 10°C bucket must be cancelled on review ('fair_moved')!
    forecastTemp = 15;
    clock = new Date('2026-12-18T20:00:00Z');
    await runner.runCycle({ force: true });
    const allOrders = await store.listMakerOrders();
    const parisAfter = allOrders.find((o) => o.id === parisOrder.id)!;
    expect(parisAfter.status).toBe('cancelled');
    expect(parisAfter.cancelReason).toBe('forecast_removed');
  });
});
