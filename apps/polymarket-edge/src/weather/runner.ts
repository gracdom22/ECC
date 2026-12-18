import { askDepthWithin, bidDepthWithin, simulateBuy } from '../engine/fill.js';
import { applyPrintsQueue, queueAheadAtPrice, sharesFor } from '../engine/maker.js';
import { computeSettlement } from '../engine/settle.js';
import type { Logger } from '../logger.js';
import { computeEdge } from '../math/edge.js';
import { sizeStake } from '../math/kelly.js';
import { toPmMarket } from '../polymarket/parse.js';
import type { OrderBook } from '../types.js';
import { bucketProbability } from './buckets.js';
import { dayOfYearFromIso, predictCalibrated, rawEnsemblePrediction, type StationCalibration } from './calibration.js';
import { STATION_CALIBRATIONS } from './calibrationData.js';
import type { WeatherApi } from './clients.js';
import { WEATHER_TAKER_FEES, weatherMakerRebateEstimate } from './fees.js';
import { dailyMaxFromObservations } from './metar.js';
import { leadHoursToSettlement, parseWeatherEvent, type WeatherBucketMarket, type WeatherEvent } from './parse.js';
import {
  applyWeatherOpen,
  buildWeatherRiskState,
  checkWeatherRisk,
  type WeatherOpenExposureItem,
  type WeatherRiskLimits,
  type WeatherRiskState,
} from './risk.js';
import { scoreSettledBucket } from './scoring.js';
import { WEATHER_STATIONS_BY_KEY, type WeatherStation } from './stations.js';
import { WEATHER_STRATEGIES, type WeatherMakerOrderRecord, type WeatherStore, type WeatherStrategyId } from './store.js';

export interface WeatherConfig {
  enabled: boolean;
  stations: WeatherStation[];
  /** Independent virtual bankroll per weather strategy (default $5,000). */
  startingBankroll: number;
  /** Kelly fraction multiplier (default 0.25). */
  kellyFraction: number;
  /** Max stake per bucket USD (default $60, range $50-$75). */
  maxStakeUsd: number;
  /** Min stake per bucket USD (skip below $10). */
  minStakeUsd: number;
  /** Max stake as % of equity per bucket (default 1.5%). */
  maxStakePct: number;
  /** Max USD exposed per (city, targetDate). */
  maxCityDayExposureUsd: number;
  /** Max USD exposed per (geographic region, targetDate) to cap synoptic front correlation. */
  maxRegionalExposureUsd: number;
  /** Max total open exposure as fraction of equity (default 25%). */
  maxOpenExposurePct: number;
  maxDailyLossPct: number;
  maxDrawdownPct: number;
  /** Max slippage allowed when sizing against CLOB book depth (default $0.01 = 1c). */
  maxSlippage: number;
  /** Minimum net probability-point edge (modelProb - allInCost) to enter (default 0.045 = 4.5pp). */
  minEdge: number;
  /** Sanity cap on probability-point edge to guard against stale/broken feeds (default 0.25). */
  maxEdge: number;
  /** Max bid-ask spread allowed (default 0.08). */
  maxSpread: number;
  /** Max distance below bestBid a post-only maker order can rest (default 0.02). */
  makerMaxBelowBid: number;
  /** Target tomorrow's market window: hours until station local end-of-day (default 18-36h). */
  minLeadHours: number;
  maxLeadHours: number;
  /** Pull resting maker orders once fewer than this many hours remain (avoid late METAR sniping). */
  makerCancelLeadHours: number;
  /** Minimum minutes between live forecast refreshes (default 30 min). */
  scanIntervalMin: number;
  /** Whether paper orders/trades are booked (false = signal_only audit mode). */
  paperTradingEnabled: boolean;
  takerEnabled: boolean;
  makerEnabled: boolean;
}

export interface WeatherCycleCounters {
  stationsScanned: number;
  eventsInWindow: number;
  forecastsStored: number;
  signals: number;
  takerTrades: number;
  makerOrdersPlaced: number;
  makerOrdersFilled: number;
  makerOrdersCancelled: number;
  settled: number;
  errors: number;
}

export interface WeatherRunnerDeps {
  config: WeatherConfig;
  store: WeatherStore;
  api: WeatherApi;
  logger: Logger;
  now?: () => Date;
  /** Optional override for unit tests; defaults to persisted OOS-validated STATION_CALIBRATIONS. */
  calibrations?: Readonly<Record<string, StationCalibration>>;
}

const EPS = 1e-9;
const round2 = (x: number) => Math.round(x * 100) / 100;
const round4 = (x: number) => Math.round(x * 1e4) / 1e4;
const roundTick = (x: number, tick: number) => Math.round(Math.floor(x / tick + EPS) * tick * 1e6) / 1e6;

function topOfBook(book: OrderBook): { bestBid: number | null; bestAsk: number | null } {
  return { bestBid: book.bids[0]?.price ?? null, bestAsk: book.asks[0]?.price ?? null };
}

function marketPriceMidOrAsk(top: { bestBid: number | null; bestAsk: number | null }): number {
  if (top.bestBid !== null && top.bestAsk !== null) return (top.bestBid + top.bestAsk) / 2;
  return top.bestAsk ?? top.bestBid ?? 0.5;
}

export class WeatherRunner {
  private readonly now: () => Date;
  private readonly calibrations: Readonly<Record<string, StationCalibration>>;
  private lastScanAtMs = 0;
  lastCounters: WeatherCycleCounters | null = null;

  constructor(private readonly deps: WeatherRunnerDeps) {
    this.now = deps.now ?? (() => new Date());
    this.calibrations = deps.calibrations ?? STATION_CALIBRATIONS;
  }

  async init(): Promise<void> {
    if (!this.deps.config.enabled) return;
    for (const strategy of WEATHER_STRATEGIES) {
      await this.deps.store.ensureBankroll(strategy, this.deps.config.startingBankroll);
    }
  }

  private riskLimits(): WeatherRiskLimits {
    const c = this.deps.config;
    return {
      startingBankroll: c.startingBankroll,
      maxStakeUsd: c.maxStakeUsd,
      minStakeUsd: c.minStakeUsd,
      maxStakePct: c.maxStakePct,
      maxCityDayExposureUsd: c.maxCityDayExposureUsd,
      maxRegionalExposureUsd: c.maxRegionalExposureUsd,
      maxOpenExposurePct: c.maxOpenExposurePct,
      maxDailyLossPct: c.maxDailyLossPct,
      maxDrawdownPct: c.maxDrawdownPct,
    };
  }

  private async loadRiskState(strategy: WeatherStrategyId): Promise<WeatherRiskState> {
    const [cash, trades, orders] = await Promise.all([
      this.deps.store.getCash(strategy),
      this.deps.store.listTrades({ strategy }),
      strategy === 'weather_pm_maker' ? this.deps.store.listMakerOrders({ status: 'open' }) : Promise.resolve([]),
    ]);
    const openItems: WeatherOpenExposureItem[] = [
      ...trades
        .filter((t) => t.status === 'open')
        .map((t) => ({ tokenId: t.tokenId, stationKey: t.stationKey, region: t.region, targetDate: t.targetDate, cost: t.cost })),
      ...orders.map((o) => ({
        tokenId: o.tokenId,
        stationKey: o.stationKey,
        region: o.region,
        targetDate: o.targetDate,
        cost: Math.max(0, o.sizeShares - o.filledShares) * o.limitPrice,
      })),
    ];
    const settledItems = trades.filter((t) => t.status === 'settled').map((t) => ({ settledAt: t.settledAt, pnl: t.pnl }));
    return buildWeatherRiskState(cash, openItems, settledItems, this.deps.config.startingBankroll, this.now());
  }

  /**
   * Runs one isolated weather cycle (ZERO Odds API calls; 100% free sources).
   * Respects `WEATHER_ENABLED=false` (no-op) and `scanIntervalMin` pacing unless `force=true`.
   */
  async runCycle(opts: { force?: boolean } = {}): Promise<WeatherCycleCounters> {
    const counters: WeatherCycleCounters = {
      stationsScanned: 0,
      eventsInWindow: 0,
      forecastsStored: 0,
      signals: 0,
      takerTrades: 0,
      makerOrdersPlaced: 0,
      makerOrdersFilled: 0,
      makerOrdersCancelled: 0,
      settled: 0,
      errors: 0,
    };
    if (!this.deps.config.enabled) return counters;

    const nowMs = this.now().getTime();
    if (!opts.force && this.lastScanAtMs > 0 && nowMs - this.lastScanAtMs < this.deps.config.scanIntervalMin * 60_000) {
      return counters;
    }
    this.lastScanAtMs = nowMs;

    const fail = (where: string, err: unknown) => {
      counters.errors++;
      this.deps.logger.error('weather cycle step failed', { where, error: err instanceof Error ? err.message : String(err) });
    };

    try {
      counters.settled = await this.settleOpenTrades();
    } catch (err) {
      fail('weather_settlement', err);
    }

    try {
      await this.processOpenMakerOrders(counters);
    } catch (err) {
      fail('weather_maker_fills', err);
    }

    let takerRisk = await this.loadRiskState('weather_pm_taker');
    let makerRisk = await this.loadRiskState('weather_pm_maker');

    for (const station of this.deps.config.stations) {
      const cal = this.calibrations[station.key];
      if (!cal || !cal.passedGate) continue;
      counters.stationsScanned++;

      let rawEvents;
      try {
        rawEvents = await this.deps.api.fetchWeatherSeriesEvents(station.seriesId);
      } catch (err) {
        fail(`weather_gamma_${station.key}`, err);
        continue;
      }

      const inWindowEvents: WeatherEvent[] = [];
      for (const raw of rawEvents) {
        const parsed = parseWeatherEvent(raw, station);
        if (!parsed) continue;
        const lead = leadHoursToSettlement(parsed.targetDate, station.timezone, this.now());
        if (lead >= this.deps.config.minLeadHours && lead <= this.deps.config.maxLeadHours) {
          inWindowEvents.push(parsed);
        }
      }
      if (inWindowEvents.length === 0) continue;
      counters.eventsInWindow += inWindowEvents.length;

      let forecasts;
      try {
        forecasts = await this.deps.api.fetchStationForecasts(station);
      } catch (err) {
        fail(`weather_forecast_${station.key}`, err);
        continue;
      }

      for (const event of inWindowEvents) {
        const daily = forecasts.get(event.targetDate);
        if (!daily) continue;

        const doy = dayOfYearFromIso(event.targetDate);
        const rawPred = rawEnsemblePrediction(daily.modelMeans, cal.modelKeys, daily.memberStdC);
        const calPred = predictCalibrated(cal, daily.modelMeans, doy);
        if (!rawPred || !calPred) continue;

        const forecastRec = await this.deps.store.insertForecast({
          stationKey: station.key,
          icao: station.icao,
          targetDate: event.targetDate,
          muC: calPred.muC,
          sigmaC: calPred.sigmaC,
          rawMuC: rawPred.muC,
          rawSpreadC: rawPred.spreadC,
          memberStdC: daily.memberStdC,
          memberCount: daily.memberCount,
          modelMeans: daily.modelMeans,
          nwsHighC: daily.nwsHighC,
        });
        counters.forecastsStored++;

        // Score all buckets with our calibrated Normal distribution over exact Polymarket half-up boundaries.
        const scoredBuckets = event.buckets
          .map((bm) => ({ bm, modelProb: bucketProbability(bm.bucket, calPred.muC, calPred.sigmaC) }))
          .filter((x) => x.modelProb > 0.03 && x.modelProb < 0.97);

        // Fetch CLOB books once per candidate bucket (shared cleanly between taker and maker evaluation).
        const books = new Map<string, OrderBook>();
        for (const { bm } of scoredBuckets) {
          if (bm.closed || !bm.acceptingOrders) continue;
          // Quick pre-screen against Gamma ask/bid if available to avoid unnecessary CLOB calls on hopeless buckets.
          if (bm.gammaBestAsk !== null && bm.gammaBestAsk > 0 && bm.gammaBestAsk < 1) {
            const optimisticEdge = bucketProbability(bm.bucket, calPred.muC, calPred.sigmaC) - bm.gammaBestAsk;
            if (optimisticEdge < this.deps.config.minEdge - 0.04) continue;
          }
          try {
            books.set(bm.yesTokenId, await this.deps.api.fetchBook(bm.yesTokenId));
          } catch (err) {
            fail(`weather_clob_${station.key}_${bm.marketId}`, err);
          }
        }

        // Review any resting maker orders on this event against the fresh forecast.
        await this.reviewEventMakerOrders(event, scoredBuckets, books, forecastRec.id, counters);

        if (this.deps.config.takerEnabled) {
          takerRisk = await this.evaluateTakerEvent(event, scoredBuckets, books, forecastRec.id, takerRisk, counters);
        }
        if (this.deps.config.makerEnabled) {
          makerRisk = await this.evaluateMakerEvent(event, scoredBuckets, books, forecastRec.id, makerRisk, counters);
        }
      }
    }

    this.lastCounters = counters;
    this.deps.logger.info('weather cycle complete', { ...counters });
    return counters;
  }

  /**
   * Evaluates `weather_pm_taker` on one city-day event:
   *   - Walks real CLOB ask book within <= maxSlippage (1c)
   *   - Applies verified Polymarket weather_fees (rate=0.01, exponent=1 -> 0.50% at p=0.50)
   *   - Enters only when net edge after fee + slippage clears minEdge (e.g. >= 4.5pp)
   *   - Capped by real depth within <= 1c, skip < $10, max $50-$75, plus regional correlation cap.
   */
  private async evaluateTakerEvent(
    event: WeatherEvent,
    scoredBuckets: ReadonlyArray<{ bm: WeatherBucketMarket; modelProb: number }>,
    books: ReadonlyMap<string, OrderBook>,
    forecastId: string,
    riskIn: WeatherRiskState,
    counters: WeatherCycleCounters,
  ): Promise<WeatherRiskState> {
    const cfg = this.deps.config;
    const limits = this.riskLimits();
    let risk = riskIn;

    // Evaluate highest-edge buckets first so limited city/regional capacity goes to the strongest edge.
    const ranked = scoredBuckets
      .map(({ bm, modelProb }) => {
        const book = books.get(bm.yesTokenId);
        if (!book) return null;
        const top = topOfBook(book);
        if (top.bestAsk === null) return null;
        const edgeRes = computeEdge(modelProb, top.bestAsk, bm.fees);
        return { bm, modelProb, book, top, edgeRes };
      })
      .filter((x): x is NonNullable<typeof x> => x !== null)
      .sort((a, b) => b.edgeRes.edge - a.edgeRes.edge);

    for (const { bm, modelProb, book, top, edgeRes } of ranked) {
      const spread = top.bestBid !== null && top.bestAsk !== null ? top.bestAsk - top.bestBid : 1;
      const marketMid = marketPriceMidOrAsk(top);

      if (edgeRes.edge < cfg.minEdge) continue;

      let status: 'traded' | 'suspect_edge' | 'wide_spread' | 'risk_blocked' | 'insufficient_liquidity' | 'below_threshold' | 'signal_only' =
        'below_threshold';
      let reason: string | null = null;
      let fill: ReturnType<typeof simulateBuy> = null;
      let suggestedStake = 0;

      if (edgeRes.edge > cfg.maxEdge) {
        status = 'suspect_edge';
        reason = `edge ${(edgeRes.edge * 100).toFixed(1)}pp exceeds sanity cap ${(cfg.maxEdge * 100).toFixed(0)}pp`;
      } else if (spread > cfg.maxSpread + EPS) {
        status = 'wide_spread';
        reason = `spread ${(spread * 100).toFixed(1)}c > ${(cfg.maxSpread * 100).toFixed(1)}c`;
      } else {
        const decision = checkWeatherRisk(
          risk,
          { tokenId: bm.yesTokenId, stationKey: event.station.key, region: event.station.region, targetDate: event.targetDate },
          limits,
        );
        if (!decision.ok) {
          status = 'risk_blocked';
          reason = decision.reason ?? 'risk cap';
        } else {
          const maxCostPerShare = Math.min(0.99, modelProb - cfg.minEdge);
          const usableDepth = askDepthWithin(book.asks, bm.fees, cfg.maxSlippage, maxCostPerShare);
          if (usableDepth < cfg.minStakeUsd) {
            status = 'insufficient_liquidity';
            reason = `ask depth $${usableDepth.toFixed(2)} within <=${(cfg.maxSlippage * 100).toFixed(0)}c below min $${cfg.minStakeUsd}`;
          } else {
            const cap = Math.min(decision.available, usableDepth);
            const sizing = sizeStake(
              { fairProb: modelProb, cost: edgeRes.cost, bankroll: risk.equity, available: cap },
              { kellyMultiplier: cfg.kellyFraction, maxStakePct: cfg.maxStakePct, maxStakeUsd: cfg.maxStakeUsd, minStakeUsd: cfg.minStakeUsd },
            );
            suggestedStake = sizing.stake;
            if (sizing.stake < cfg.minStakeUsd) {
              status = 'insufficient_liquidity';
              reason = `sized stake $${sizing.stake.toFixed(2)} below min $${cfg.minStakeUsd}`;
            } else {
              const maxPrice = top.bestAsk! + cfg.maxSlippage;
              fill = simulateBuy(book.asks, sizing.stake, bm.fees, maxCostPerShare, maxPrice);
              if (!fill || fill.cost < cfg.minStakeUsd) {
                status = 'insufficient_liquidity';
                reason = 'fill below minimum stake after walking ask book';
                fill = null;
              } else {
                const fillAllInPerShare = fill.cost / fill.shares;
                const netEdgeAfterSlippage = modelProb - fillAllInPerShare;
                if (netEdgeAfterSlippage < cfg.minEdge - EPS) {
                  status = 'below_threshold';
                  reason = `net edge ${(netEdgeAfterSlippage * 100).toFixed(2)}pp after slippage < ${(cfg.minEdge * 100).toFixed(1)}pp`;
                  fill = null;
                } else if (!cfg.paperTradingEnabled) {
                  status = 'signal_only';
                  reason = 'PAPER_TRADING_ENABLED=false';
                } else {
                  status = 'traded';
                }
              }
            }
          }
        }
      }

      const signalId = await this.deps.store.insertSignal({
        strategy: 'weather_pm_taker',
        stationKey: event.station.key,
        region: event.station.region,
        targetDate: event.targetDate,
        eventId: event.eventId,
        marketId: bm.marketId,
        tokenId: bm.yesTokenId,
        bucketLabel: bm.bucket.label,
        forecastId,
        modelProb,
        marketPrice: marketMid,
        bestBid: top.bestBid,
        bestAsk: top.bestAsk,
        feePerShare: edgeRes.fee,
        cost: fill ? fill.cost / fill.shares : edgeRes.cost,
        edge: fill ? modelProb - fill.cost / fill.shares : edgeRes.edge,
        ev: fill ? (modelProb * fill.shares) / fill.cost - 1 : edgeRes.ev,
        suggestedStake: fill ? round2(fill.cost) : round2(suggestedStake),
        status,
        reason,
      });
      if (signalId === null) continue;
      counters.signals++;

      if (status !== 'traded' || !fill) continue;
      const cost = round2(fill.cost);
      const shares = round4(fill.shares);
      const allIn = cost / shares;
      const trade = await this.deps.store.openTrade({
        strategy: 'weather_pm_taker',
        signalId,
        makerOrderId: null,
        stationKey: event.station.key,
        region: event.station.region,
        targetDate: event.targetDate,
        targetDayEndUtc: event.targetDayEndUtc,
        eventId: event.eventId,
        eventTitle: event.title,
        marketId: bm.marketId,
        tokenId: bm.yesTokenId,
        bucketLabel: bm.bucket.label,
        outcomeIndex: bm.yesOutcomeIndex,
        shares,
        avgPrice: round4(fill.avgPrice),
        fees: round4(fill.fees),
        cost,
        estimatedRebateUsd: 0,
        modelProb,
        marketPriceAtEntry: marketMid,
        edgeAtEntry: modelProb - allIn,
        evAtEntry: (modelProb * shares) / cost - 1,
      });
      risk = applyWeatherOpen(risk, {
        tokenId: bm.yesTokenId,
        stationKey: event.station.key,
        region: event.station.region,
        targetDate: event.targetDate,
        cost: trade.cost,
      });
      counters.takerTrades++;
      this.deps.logger.info('weather taker trade opened', {
        station: event.station.key,
        targetDate: event.targetDate,
        bucket: bm.bucket.label,
        cost: trade.cost,
        modelProb: round4(modelProb),
        avgPrice: trade.avgPrice,
        fees: trade.fees,
      });
    }

    return risk;
  }

  /**
   * Computes a post-only maker quote (0% fee) strictly below bestAsk and within `makerMaxBelowBid` of bestBid.
   */
  private quoteMakerLimit(
    modelProb: number,
    bm: WeatherBucketMarket,
    top: { bestBid: number | null; bestAsk: number | null },
  ): { ok: true; limit: number; edge: number; ev: number } | { ok: false; status: 'wide_spread' | 'suspect_edge' | 'below_threshold' | 'too_far_from_book'; reason: string } {
    const cfg = this.deps.config;
    if (top.bestBid === null || top.bestAsk === null) {
      return { ok: false, status: 'wide_spread', reason: 'no two-sided book' };
    }
    if (top.bestAsk - top.bestBid > cfg.maxSpread + EPS) {
      return { ok: false, status: 'wide_spread', reason: `spread ${((top.bestAsk - top.bestBid) * 100).toFixed(1)}c > limit` };
    }
    const takerEdgeAtAsk = modelProb - top.bestAsk;
    if (takerEdgeAtAsk > cfg.maxEdge) {
      return { ok: false, status: 'suspect_edge', reason: `edge ${(takerEdgeAtAsk * 100).toFixed(1)}pp at ask exceeds sanity cap` };
    }
    const tick = bm.tickSize || 0.01;
    // Highest price strictly below bestAsk that still leaves >= minEdge net probability edge (0% maker fee).
    const maxLimit = Math.min(modelProb - cfg.minEdge, top.bestAsk - tick);
    const limit = roundTick(maxLimit, tick);
    if (!(limit > 0 && limit < top.bestAsk - EPS)) {
      return { ok: false, status: 'below_threshold', reason: 'no post-only tick clears minimum edge' };
    }
    if (limit < top.bestBid - cfg.makerMaxBelowBid - EPS) {
      return { ok: false, status: 'too_far_from_book', reason: `limit ${limit} is more than ${cfg.makerMaxBelowBid} below bid ${top.bestBid}` };
    }
    return { ok: true, limit, edge: modelProb - limit, ev: modelProb / limit - 1 };
  }

  /** Evaluates `weather_pm_maker` (0% fee + queue-aware fills) on one city-day event. */
  private async evaluateMakerEvent(
    event: WeatherEvent,
    scoredBuckets: ReadonlyArray<{ bm: WeatherBucketMarket; modelProb: number }>,
    books: ReadonlyMap<string, OrderBook>,
    forecastId: string,
    riskIn: WeatherRiskState,
    counters: WeatherCycleCounters,
  ): Promise<WeatherRiskState> {
    const cfg = this.deps.config;
    const limits = this.riskLimits();
    let risk = riskIn;

    const candidates = scoredBuckets
      .map(({ bm, modelProb }) => {
        const book = books.get(bm.yesTokenId);
        if (!book) return null;
        const top = topOfBook(book);
        const quote = this.quoteMakerLimit(modelProb, bm, top);
        if (!quote.ok) return null;
        return { bm, modelProb, book, top, quote };
      })
      .filter((x): x is NonNullable<typeof x> => x !== null)
      // Prefer quotes closest to (or improving) bestBid, tie-breaking by higher edge.
      .sort((a, b) => {
        const d = b.quote.limit - (b.top.bestBid ?? 0) - (a.quote.limit - (a.top.bestBid ?? 0));
        return Math.abs(d) > EPS ? d : b.quote.edge - a.quote.edge;
      });

    for (const { bm, modelProb, book, top, quote } of candidates) {
      const marketMid = marketPriceMidOrAsk(top);
      const decision = checkWeatherRisk(
        risk,
        { tokenId: bm.yesTokenId, stationKey: event.station.key, region: event.station.region, targetDate: event.targetDate },
        limits,
      );

      let status: 'order_placed' | 'risk_blocked' | 'insufficient_liquidity' | 'signal_only' = 'order_placed';
      let reason: string | null = null;
      let shares = 0;

      if (!decision.ok) {
        status = 'risk_blocked';
        reason = decision.reason ?? 'risk cap';
      } else {
        const usableDepth = Math.min(
          bidDepthWithin(book.bids, cfg.maxSlippage),
          askDepthWithin(book.asks, bm.fees, cfg.maxSlippage),
        );
        if (usableDepth < cfg.minStakeUsd) {
          status = 'insufficient_liquidity';
          reason = `two-sided depth $${usableDepth.toFixed(2)} within <=${(cfg.maxSlippage * 100).toFixed(0)}c below min $${cfg.minStakeUsd}`;
        } else {
          const cap = Math.min(decision.available, usableDepth);
          const sizing = sizeStake(
            { fairProb: modelProb, cost: quote.limit, bankroll: risk.equity, available: cap },
            { kellyMultiplier: cfg.kellyFraction, maxStakePct: cfg.maxStakePct, maxStakeUsd: cfg.maxStakeUsd, minStakeUsd: cfg.minStakeUsd },
          );
          shares = sharesFor(sizing.stake, quote.limit, { sizeStep: 0.01, minOrderSize: bm.minOrderSize });
          if (shares <= 0 || shares * quote.limit < cfg.minStakeUsd) {
            status = 'insufficient_liquidity';
            reason = `order $${(shares * quote.limit).toFixed(2)} below minimum $${cfg.minStakeUsd}`;
            shares = 0;
          } else if (!cfg.paperTradingEnabled) {
            status = 'signal_only';
            reason = 'PAPER_TRADING_ENABLED=false';
          }
        }
      }

      const signalId = await this.deps.store.insertSignal({
        strategy: 'weather_pm_maker',
        stationKey: event.station.key,
        region: event.station.region,
        targetDate: event.targetDate,
        eventId: event.eventId,
        marketId: bm.marketId,
        tokenId: bm.yesTokenId,
        bucketLabel: bm.bucket.label,
        forecastId,
        modelProb,
        marketPrice: marketMid,
        bestBid: top.bestBid,
        bestAsk: top.bestAsk,
        feePerShare: 0,
        cost: quote.limit,
        edge: quote.edge,
        ev: quote.ev,
        suggestedStake: round2(shares * quote.limit),
        status,
        reason,
      });
      if (signalId === null) continue;
      counters.signals++;

      if (status !== 'order_placed' || shares <= 0) continue;

      const queueAheadShares = queueAheadAtPrice(book.bids, quote.limit);
      await this.deps.store.insertMakerOrder({
        strategy: 'weather_pm_maker',
        signalId,
        stationKey: event.station.key,
        region: event.station.region,
        targetDate: event.targetDate,
        targetDayEndUtc: event.targetDayEndUtc,
        eventId: event.eventId,
        eventTitle: event.title,
        marketId: bm.marketId,
        conditionId: bm.conditionId,
        tokenId: bm.yesTokenId,
        bucketLabel: bm.bucket.label,
        outcomeIndex: bm.yesOutcomeIndex,
        limitPrice: quote.limit,
        sizeShares: shares,
        modelProb,
        marketPriceAtEntry: marketMid,
        forecastId,
        queueAheadShares,
        placedAt: this.now().toISOString(),
        lastPrintTs: Math.floor(this.now().getTime() / 1000),
      });
      risk = applyWeatherOpen(risk, {
        tokenId: bm.yesTokenId,
        stationKey: event.station.key,
        region: event.station.region,
        targetDate: event.targetDate,
        cost: round2(shares * quote.limit),
      });
      counters.makerOrdersPlaced++;
      this.deps.logger.info('weather maker order placed', {
        station: event.station.key,
        targetDate: event.targetDate,
        bucket: bm.bucket.label,
        limit: quote.limit,
        shares,
        queueAheadShares,
        modelProb: round4(modelProb),
      });
    }

    return risk;
  }

  /** Reprices or cancels resting weather maker orders when a fresh forecast shifts the fair quote. */
  private async reviewEventMakerOrders(
    event: WeatherEvent,
    scoredBuckets: ReadonlyArray<{ bm: WeatherBucketMarket; modelProb: number }>,
    books: ReadonlyMap<string, OrderBook>,
    forecastId: string,
    counters: WeatherCycleCounters,
  ): Promise<void> {
    const openOrders = (await this.deps.store.listMakerOrders({ status: 'open' })).filter((o) => o.eventId === event.eventId);
    if (openOrders.length === 0) return;

    const byToken = new Map(scoredBuckets.map((x) => [x.bm.yesTokenId, x]));
    for (const o of openOrders) {
      const scored = byToken.get(o.tokenId);
      const book = books.get(o.tokenId);
      if (!scored || !book) {
        await this.closeMakerOrder(o, 0, o.lastPrintTs, 'cancelled', 'forecast_removed', o.queueConsumedShares, counters);
        continue;
      }
      const quote = this.quoteMakerLimit(scored.modelProb, scored.bm, topOfBook(book));
      if (!quote.ok || Math.abs(quote.limit - o.limitPrice) >= EPS) {
        const reason = !quote.ok ? 'fair_moved' : 'repriced';
        await this.closeMakerOrder(o, 0, o.lastPrintTs, 'cancelled', reason, o.queueConsumedShares, counters);
      } else {
        await this.deps.store.updateMakerOrder(o.id, { modelProb: scored.modelProb, forecastId });
      }
    }
  }

  /**
   * Processes resting `weather_pm_maker` orders using strictly honest queue-aware / price-through fills
   * matching PR #4 (`applyPrintsQueue` — ZERO phantom first-touch fills).
   */
  async processOpenMakerOrders(counters?: WeatherCycleCounters): Promise<void> {
    const now = this.now();
    const nowSec = Math.floor(now.getTime() / 1000);
    for (const o of await this.deps.store.listMakerOrders({ status: 'open' })) {
      const endMs = Date.parse(o.targetDayEndUtc);
      const cancelCutoffMs = endMs - this.deps.config.makerCancelLeadHours * 3_600_000;
      const until = Math.min(nowSec, Math.floor(endMs / 1000));
      const prints = await this.deps.api.fetchPrints(o.conditionId, o.tokenId, o.lastPrintTs);
      const r = applyPrintsQueue(o, prints, until);

      if (r.filledShares >= o.sizeShares - EPS) {
        await this.closeMakerOrder(o, o.sizeShares, r.lastPrintTs, 'filled', null, r.queueConsumedShares, counters);
        continue;
      }
      if (now.getTime() >= cancelCutoffMs) {
        await this.closeMakerOrder(o, r.filledShares, r.lastPrintTs, 'cancelled', 'window_closed', r.queueConsumedShares, counters);
        continue;
      }
      if (r.queueConsumedShares !== o.queueConsumedShares || r.lastPrintTs !== o.lastPrintTs) {
        await this.deps.store.updateMakerOrder(o.id, { queueConsumedShares: r.queueConsumedShares, lastPrintTs: r.lastPrintTs });
      }
    }
  }

  private async closeMakerOrder(
    o: WeatherMakerOrderRecord,
    filledShares: number,
    lastPrintTs: number,
    status: 'filled' | 'cancelled',
    reason: string | null,
    queueConsumedShares: number,
    counters?: WeatherCycleCounters,
  ): Promise<void> {
    if (filledShares > 0) {
      const cost = round2(filledShares * o.limitPrice);
      const rebateEst = round4(weatherMakerRebateEstimate(o.limitPrice, filledShares));
      await this.deps.store.openTrade({
        strategy: 'weather_pm_maker',
        signalId: o.signalId,
        makerOrderId: o.id,
        stationKey: o.stationKey,
        region: o.region,
        targetDate: o.targetDate,
        targetDayEndUtc: o.targetDayEndUtc,
        eventId: o.eventId,
        eventTitle: o.eventTitle,
        marketId: o.marketId,
        tokenId: o.tokenId,
        bucketLabel: o.bucketLabel,
        outcomeIndex: o.outcomeIndex,
        shares: round4(filledShares),
        avgPrice: o.limitPrice,
        fees: 0,
        cost,
        estimatedRebateUsd: rebateEst,
        modelProb: o.modelProb,
        marketPriceAtEntry: o.marketPriceAtEntry,
        edgeAtEntry: o.modelProb - o.limitPrice,
        evAtEntry: (o.modelProb * filledShares) / cost - 1,
      });
      this.deps.logger.info('weather maker fill booked', {
        station: o.stationKey,
        targetDate: o.targetDate,
        bucket: o.bucketLabel,
        shares: filledShares,
        limit: o.limitPrice,
        cost,
        estimatedRebateUsd: rebateEst,
      });
    }
    await this.deps.store.updateMakerOrder(o.id, {
      filledShares,
      lastPrintTs,
      queueConsumedShares,
      status,
      cancelReason: reason,
      closedAt: this.now().toISOString(),
    });
    if (counters) {
      if (status === 'filled') counters.makerOrdersFilled++;
      else counters.makerOrdersCancelled++;
    }
  }

  /**
   * Settles resolved open weather trades from Polymarket Gamma resolution, verifies routine METAR
   * highs from AviationWeather (excluding SPECI), and records head-to-head Brier & log-loss scores.
   */
  async settleOpenTrades(): Promise<number> {
    const open = await this.deps.store.listTrades({ status: 'open' });
    if (open.length === 0) return 0;

    const marketCache = new Map<string, ReturnType<typeof toPmMarket>>();
    const metarCache = new Map<string, { maxTempC: number | null; settlementValue: number | null }>();
    let settled = 0;

    for (const trade of open) {
      if (!marketCache.has(trade.marketId)) {
        marketCache.set(trade.marketId, toPmMarket(await this.deps.api.fetchMarket(trade.marketId)));
      }
      const pmMarket = marketCache.get(trade.marketId)!;
      const base = computeSettlement(
        { outcomeIndex: trade.outcomeIndex, shares: trade.shares, cost: trade.cost },
        pmMarket,
      );
      if (!base) continue;

      // Verify observed routine METAR high (non-blocking if AviationWeather archive window has rolled past 72h).
      const metarKey = `${trade.stationKey}:${trade.targetDate}`;
      let metar = metarCache.get(metarKey);
      if (!metar) {
        const station = WEATHER_STATIONS_BY_KEY[trade.stationKey];
        if (station) {
          try {
            const anchor = new Date(Date.parse(trade.targetDayEndUtc) + 6 * 3_600_000);
            const obs = await this.deps.api.fetchRoutineMetarObservations(station.icao, anchor, 36);
            const summary = dailyMaxFromObservations(obs, trade.targetDate, station.timezone, station.unit);
            metar = { maxTempC: summary.maxTempC, settlementValue: summary.settlementValue };
          } catch {
            metar = { maxTempC: null, settlementValue: null };
          }
        } else {
          metar = { maxTempC: null, settlementValue: null };
        }
        metarCache.set(metarKey, metar);
      }

      const won = base.resolutionPrice >= 0.5;
      const accuracy = scoreSettledBucket(trade.modelProb, trade.marketPriceAtEntry, won);
      await this.deps.store.settleTrade(trade.id, {
        payout: base.payout,
        pnl: base.pnl,
        resolutionPrice: base.resolutionPrice,
        observedMetarMaxC: metar.maxTempC,
        observedSettlementValue: metar.settlementValue,
        modelBrier: accuracy.modelBrier,
        marketBrier: accuracy.marketBrier,
        modelLogLoss: accuracy.modelLogLoss,
        marketLogLoss: accuracy.marketLogLoss,
      });
      settled++;
      this.deps.logger.info('weather trade settled', {
        strategy: trade.strategy,
        station: trade.stationKey,
        targetDate: trade.targetDate,
        bucket: trade.bucketLabel,
        pnl: base.pnl,
        modelBrier: round4(accuracy.modelBrier),
        marketBrier: round4(accuracy.marketBrier),
        observedSettlementValue: metar.settlementValue,
      });
    }

    return settled;
  }
}

export { WEATHER_TAKER_FEES };
