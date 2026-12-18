import { describe, expect, it } from 'vitest';
import type { GammaEvent } from '../src/clients/gamma.js';
import {
  WEATHER_MAKER_FEES,
  WEATHER_TAKER_FEES,
  weatherMakerFeePerShare,
  weatherMakerRebateEstimate,
  weatherTakerFeePerShare,
  weatherTakerFeeRateOfNotional,
} from '../src/weather/fees.js';
import { extractWeatherTargetDate, leadHoursToSettlement, parseWeatherEvent } from '../src/weather/parse.js';
import { applyWeatherOpen, buildWeatherRiskState, checkWeatherRisk, type WeatherRiskLimits } from '../src/weather/risk.js';
import { binaryBrierScore, binaryLogLoss, evaluateGoNoGo, scoreSettledBucket } from '../src/weather/scoring.js';
import { WEATHER_STATIONS_BY_KEY } from '../src/weather/stations.js';

describe('Polymarket weather_fees math', () => {
  it('matches live verified weather_fees (0.50% at p=0.50, 0% maker, 25% maker rebate estimate)', () => {
    expect(WEATHER_TAKER_FEES).toEqual({ rate: 0.01, exponent: 1 });
    expect(WEATHER_MAKER_FEES).toEqual({ rate: 0, exponent: 1 });

    // At p=0.50: feePerShare = 0.01 * 0.25 = $0.0025 -> 0.50% of notional
    expect(weatherTakerFeePerShare(0.5)).toBeCloseTo(0.0025, 8);
    expect(weatherTakerFeeRateOfNotional(0.5)).toBeCloseTo(0.005, 8);
    // At p=0.25: feePerShare = 0.01 * 0.1875 = $0.001875 -> 0.75% of notional
    expect(weatherTakerFeePerShare(0.25)).toBeCloseTo(0.001875, 8);
    expect(weatherTakerFeeRateOfNotional(0.25)).toBeCloseTo(0.0075, 8);
    expect(weatherTakerFeePerShare(0)).toBe(0);

    expect(weatherMakerFeePerShare()).toBe(0);
    // 25% of taker fee generated on 100 shares at p=0.50 = 0.25 * 0.0025 * 100 = $0.0625
    expect(weatherMakerRebateEstimate(0.5, 100)).toBeCloseTo(0.0625, 8);
    expect(weatherMakerRebateEstimate(0.5, 0)).toBe(0);
  });
});

describe('Weather risk caps & daily regional correlation limits', () => {
  const limits: WeatherRiskLimits = {
    startingBankroll: 5000,
    maxStakeUsd: 60,
    minStakeUsd: 10,
    maxStakePct: 0.015,
    maxCityDayExposureUsd: 75,
    maxRegionalExposureUsd: 120,
    maxOpenExposurePct: 0.25,
    maxDailyLossPct: 0.05,
    maxDrawdownPct: 0.3,
  };

  it('enforces per-city-day and daily regional correlation exposure caps across nearby cities', () => {
    const now = new Date('2026-12-18T12:00:00Z');
    let state = buildWeatherRiskState(5000, [], [], 5000, now);

    // 1. London ($60) in europe_west on 2026-12-19 -> allowed ($60)
    const d1 = checkWeatherRisk(state, { tokenId: 't1', stationKey: 'london', region: 'europe_west', targetDate: '2026-12-19' }, limits);
    expect(d1.ok).toBe(true);
    expect(d1.available).toBe(60);
    state = applyWeatherOpen(state, { tokenId: 't1', stationKey: 'london', region: 'europe_west', targetDate: '2026-12-19', cost: 60 });

    // Duplicate bucket blocked
    const dup = checkWeatherRisk(state, { tokenId: 't1', stationKey: 'london', region: 'europe_west', targetDate: '2026-12-19' }, limits);
    expect(dup.ok).toBe(false);
    expect(dup.reason).toContain('already positioned');

    // Second London bucket on same day capped to city-day headroom ($75 - $60 = $15)
    const d1b = checkWeatherRisk(state, { tokenId: 't1b', stationKey: 'london', region: 'europe_west', targetDate: '2026-12-19' }, limits);
    expect(d1b.ok).toBe(true);
    expect(d1b.available).toBe(15);

    // 2. Paris ($60) in same europe_west region on 2026-12-19 -> allowed ($60), reaches $120 regional cap!
    const d2 = checkWeatherRisk(state, { tokenId: 't2', stationKey: 'paris', region: 'europe_west', targetDate: '2026-12-19' }, limits);
    expect(d2.ok).toBe(true);
    expect(d2.available).toBe(60);
    state = applyWeatherOpen(state, { tokenId: 't2', stationKey: 'paris', region: 'europe_west', targetDate: '2026-12-19', cost: 60 });

    // 3. Amsterdam in same europe_west region on 2026-12-19 -> BLOCKED by regional correlation cap ($120/$120)!
    const d3 = checkWeatherRisk(state, { tokenId: 't3', stationKey: 'amsterdam', region: 'europe_west', targetDate: '2026-12-19' }, limits);
    expect(d3.ok).toBe(false);
    expect(d3.reason).toContain('regional correlation cap');

    // 4. Amsterdam on a DIFFERENT date (2026-12-20) or Madrid in europe_south -> ALLOWED!
    const d4 = checkWeatherRisk(state, { tokenId: 't4', stationKey: 'amsterdam', region: 'europe_west', targetDate: '2026-12-20' }, limits);
    expect(d4.ok).toBe(true);
    const d5 = checkWeatherRisk(state, { tokenId: 't5', stationKey: 'madrid', region: 'europe_south', targetDate: '2026-12-19' }, limits);
    expect(d5.ok).toBe(true);
  });

  it('halts on daily loss limit and drawdown limit', () => {
    const now = new Date('2026-12-18T12:00:00Z');
    const dailyLossState = buildWeatherRiskState(4700, [], [{ settledAt: '2026-12-18T10:00:00Z', pnl: -260 }], 5000, now);
    const r1 = checkWeatherRisk(dailyLossState, { tokenId: 't1', stationKey: 'nyc', region: 'na_northeast', targetDate: '2026-12-19' }, limits);
    expect(r1.ok).toBe(false);
    expect(r1.reason).toContain('daily loss');

    const drawdownState = buildWeatherRiskState(3400, [], [], 5000, now);
    const r2 = checkWeatherRisk(drawdownState, { tokenId: 't1', stationKey: 'nyc', region: 'na_northeast', targetDate: '2026-12-19' }, limits);
    expect(r2.ok).toBe(false);
    expect(r2.reason).toContain('drawdown');
  });
});

describe('Probabilistic accuracy scoring & 6-week Go/No-Go evaluation', () => {
  it('scores Brier & log-loss for calibrated model vs Polymarket price', () => {
    expect(binaryBrierScore(0.7, true)).toBeCloseTo(0.09, 6);
    expect(binaryLogLoss(0.7, true)).toBeCloseTo(-Math.log(0.7), 6);

    const sc = scoreSettledBucket(0.65, 0.5, true);
    expect(sc.brierEdge).toBeGreaterThan(0);
    expect(sc.logLossEdge).toBeGreaterThan(0);
  });

  it('evaluates insufficient_sample, go, and no_go verdicts accurately', () => {
    expect(evaluateGoNoGo([], 300).verdict).toBe('insufficient_sample');

    const winning = Array.from({ length: 300 }, () => ({
      cost: 50,
      pnl: 3, // +6% ROI
      modelBrier: 0.16,
      marketBrier: 0.21,
      modelLogLoss: 0.48,
      marketLogLoss: 0.58,
    }));
    const go = evaluateGoNoGo(winning, 300);
    expect(go.verdict).toBe('go');
    expect(go.brierSkillVsMarket).toBeGreaterThan(0.2);

    const losing = Array.from({ length: 300 }, () => ({
      cost: 50,
      pnl: -1,
      modelBrier: 0.23,
      marketBrier: 0.21,
      modelLogLoss: 0.62,
      marketLogLoss: 0.58,
    }));
    expect(evaluateGoNoGo(losing, 300).verdict).toBe('no_go');
  });
});

describe('Polymarket weather event parsing & ICAO/METAR rule guardrails', () => {
  const london = WEATHER_STATIONS_BY_KEY.london!;
  const nyc = WEATHER_STATIONS_BY_KEY.nyc!;

  const mkMarket = (id: string, label: string) => ({
    id,
    question: `Will the highest temperature in London be ${label} on December 19?`,
    conditionId: `cond-${id}`,
    slug: `slug-${id}`,
    outcomes: JSON.stringify(['Yes', 'No']),
    outcomePrices: JSON.stringify(['0.30', '0.70']),
    clobTokenIds: JSON.stringify([`yes-${id}`, `no-${id}`]),
    groupItemTitle: label,
    acceptingOrders: true,
    closed: false,
    feesEnabled: true,
    feeSchedule: { rate: 0.01, exponent: 1, takerOnly: true, rebateRate: 0.25 },
    orderPriceMinTickSize: 0.01,
    orderMinSize: 5,
  });

  it('extracts target dates and computes DST-aware lead hours to local end-of-day', () => {
    expect(extractWeatherTargetDate('highest-temperature-in-london-on-december-19-2026', 'Highest temperature in London on December 19?')).toBe('2026-12-19');
    expect(extractWeatherTargetDate('custom-slug', 'Highest temperature in NYC on December 19?', '2026-12-19T12:00:00Z')).toBe('2026-12-19');

    // 2026-12-18T18:00Z -> London (UTC+0) Dec 19 ends at 2026-12-20T00:00Z -> 30h lead!
    expect(leadHoursToSettlement('2026-12-19', 'Europe/London', new Date('2026-12-18T18:00:00Z'))).toBeCloseTo(30, 1);
    // NYC (UTC-5 in Dec) Dec 19 ends at 2026-12-20T05:00Z -> 35h lead!
    expect(leadHoursToSettlement('2026-12-19', 'America/New_York', new Date('2026-12-18T18:00:00Z'))).toBeCloseTo(35, 1);
  });

  it('accepts valid verified METAR event and rejects mismatched ICAO or non-METAR rules', () => {
    const validEvent = {
      id: 'ev-1',
      slug: 'highest-temperature-in-london-on-december-19-2026',
      title: 'Highest temperature in London on December 19?',
      endDate: '2026-12-19T12:00:00Z',
      closed: false,
      description: 'Highest temperature at London City Airport (EGLC) from routine (METAR) observations.',
      markets: [mkMarket('1', '10°C or below'), mkMarket('2', '11°C'), mkMarket('3', '12°C or higher')],
    } as unknown as GammaEvent;

    const parsed = parseWeatherEvent(validEvent, london);
    expect(parsed).not.toBeNull();
    expect(parsed!.targetDate).toBe('2026-12-19');
    expect(parsed!.buckets).toHaveLength(3);

    // Wrong station ICAO (KNYC instead of KLGA) -> REJECTED!
    const wrongStation = {
      ...validEvent,
      title: 'Highest temperature in NYC on December 19?',
      description: 'Highest temperature at Central Park (KNYC) from routine (METAR) observations.',
    } as unknown as GammaEvent;
    expect(parseWeatherEvent(wrongStation, nyc)).toBeNull();

    // Non-METAR rule (like Hong Kong Observatory) -> REJECTED!
    const nonMetar = {
      ...validEvent,
      description: 'Highest temperature recorded by London Observatory (EGLC) Daily Extract.',
    } as unknown as GammaEvent;
    expect(parseWeatherEvent(nonMetar, london)).toBeNull();
  });
});
