/**
 * Reproducible calibration refresh script ($0/mo free sources only):
 *   1. Downloads ~24 months of routine METAR observations from IEM ASOS/METAR Archive
 *      (report_type=3, excluding SPECI) and computes exact daily local max using Polymarket's
 *      METAR parsing rules (T-remark in tenths °C, fallback body whole °C).
 *   2. Downloads ~24 months of genuine day-1 lead forecasts (temperature_2m_previous_day1)
 *      from Open-Meteo Previous-Runs API for the 5 global models (ecmwf_ifs025, ecmwf_aifs025,
 *      icon_seamless, gfs_seamless, gem_global) plus ncep_nbm_conus & gfs_hrrr for US cities.
 *   3. Fits per-station EMOS calibration strictly on the chronological training window
 *      (2025-01-01 .. 2026-03-31) and validates strictly out-of-sample (2026-04-01 .. 2026-12-15)
 *      on MAE, multi-class Brier score, and categorical log-loss against uncalibrated raw forecasts.
 *   4. Writes persisted per-station parameters to src/weather/calibrationData.ts and prints a
 *      full JSON summary to stdout (or --out-json <path>).
 */

import { writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import {
  dayOfYearFromIso,
  fitStationEmos,
  GLOBAL_MODEL_KEYS,
  US_EXTRA_MODEL_KEYS,
  type ForecastDaySample,
  type StationCalibration,
  type WeatherModelKey,
} from '../src/weather/calibration.js';
import { localDateKey, parseMetarLine } from '../src/weather/metar.js';
import { ALL_CANDIDATE_STATIONS, type WeatherStation } from '../src/weather/stations.js';

const START_DATE = '2025-01-01';
const SPLIT_DATE = '2026-04-01'; // train < SPLIT_DATE, test >= SPLIT_DATE
const END_DATE = '2026-12-15';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const PREV_RUN_API_NAME: Record<WeatherModelKey, string> = {
  ecmwf_ifs025: 'ecmwf_ifs025',
  ecmwf_aifs025: 'ecmwf_aifs025_single',
  icon_seamless: 'icon_seamless',
  gfs_seamless: 'gfs_seamless',
  gem_global: 'gem_seamless',
  ncep_nbm_conus: 'ncep_nbm_conus',
  gfs_hrrr: 'gfs_hrrr',
};

async function fetchWithRetry(url: string, retries = 4): Promise<string> {
  let lastErr: unknown;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const res = await fetch(url, {
        headers: { 'user-agent': 'polymarket-edge-weather-calibrator/0.1' },
        signal: AbortSignal.timeout(45_000),
      });
      if (res.ok) return await res.text();
      if (res.status !== 429 && res.status < 500) {
        throw new Error(`HTTP ${res.status} for ${url}`);
      }
      lastErr = new Error(`HTTP ${res.status} for ${url}`);
    } catch (err) {
      lastErr = err;
    }
    const backoff = 1500 * 2 ** attempt;
    console.error(`  retrying (${attempt + 1}/${retries}) after ${backoff}ms...`);
    await sleep(backoff);
  }
  throw lastErr;
}

/** Downloads routine METAR daily max (°C) per local date from IEM ASOS archive for a station. */
async function fetchIemDailyMax(station: WeatherStation): Promise<Map<string, { maxC: number; obsCount: number }>> {
  // Fetch with 1-day padding on each end to cover timezone offsets cleanly.
  const [y1, m1, d1] = [2024, 12, 31];
  const [y2, m2, d2] = [2026, 12, 17];
  const url =
    `https://mesonet.agron.iastate.edu/cgi-bin/request/asos.py?station=${encodeURIComponent(station.iemStation)}` +
    `&data=metar&year1=${y1}&month1=${m1}&day1=${d1}&year2=${y2}&month2=${m2}&day2=${d2}` +
    `&tz=Etc%2FUTC&format=onlycomma&latlon=no&elev=no&missing=M&trace=T&direct=no&report_type=3`;

  const csv = await fetchWithRetry(url);
  const byDay = new Map<string, { maxC: number; obsCount: number }>();

  for (const line of csv.split('\n').slice(1)) {
    if (!line.trim()) continue;
    const c1 = line.indexOf(',');
    if (c1 < 0) continue;
    const c2 = line.indexOf(',', c1 + 1);
    if (c2 < 0) continue;
    const validStr = line.slice(c1 + 1, c2).trim();
    const rawMetar = line.slice(c2 + 1).trim();
    if (!validStr || !rawMetar || rawMetar === 'M') continue;

    const parsed = parseMetarLine(rawMetar);
    if (parsed.isSpeci || parsed.tempC === null) continue;

    const utcDate = new Date(`${validStr.replace(' ', 'T')}:00Z`);
    if (Number.isNaN(utcDate.getTime())) continue;

    const localDay = localDateKey(utcDate, station.timezone);
    if (localDay < START_DATE || localDay > END_DATE) continue;

    const prev = byDay.get(localDay);
    if (!prev) byDay.set(localDay, { maxC: parsed.tempC, obsCount: 1 });
    else {
      prev.obsCount++;
      if (parsed.tempC > prev.maxC) prev.maxC = parsed.tempC;
    }
  }

  // Keep only complete days (>= 18 routine hourly observations) so partial outage days don't bias calibration.
  for (const [day, rec] of byDay.entries()) {
    if (rec.obsCount < 18) byDay.delete(day);
  }
  return byDay;
}

/** Downloads day-1 lead hourly forecasts from Open-Meteo Previous-Runs API and aggregates to local daily max. */
async function fetchDay1Forecasts(
  station: WeatherStation,
  modelKeys: readonly WeatherModelKey[],
): Promise<Map<string, Partial<Record<WeatherModelKey, number>>>> {
  const apiModels = modelKeys.map((k) => PREV_RUN_API_NAME[k]);
  const url =
    `https://previous-runs-api.open-meteo.com/v1/forecast?latitude=${station.lat}&longitude=${station.lon}` +
    `&start_date=${START_DATE}&end_date=${END_DATE}&hourly=temperature_2m_previous_day1` +
    `&timezone=${encodeURIComponent(station.timezone)}&models=${apiModels.join(',')}`;

  const text = await fetchWithRetry(url);
  const json = JSON.parse(text) as { hourly?: Record<string, Array<number | string | null>> };
  if (!json.hourly || !Array.isArray(json.hourly.time)) {
    throw new Error(`Missing hourly block for ${station.key}`);
  }

  const times = json.hourly.time as string[];
  const byDay = new Map<string, Partial<Record<WeatherModelKey, number>>>();
  const counts = new Map<string, Partial<Record<WeatherModelKey, number>>>();

  for (const key of modelKeys) {
    const colName = `temperature_2m_previous_day1_${PREV_RUN_API_NAME[key]}`;
    const series = json.hourly[colName] as Array<number | null> | undefined;
    if (!series) continue;
    for (let i = 0; i < times.length; i++) {
      const val = series[i];
      if (typeof val !== 'number' || !Number.isFinite(val)) continue;
      const day = times[i]!.slice(0, 10);
      let rec = byDay.get(day);
      if (!rec) {
        rec = {};
        byDay.set(day, rec);
      }
      let cnt = counts.get(day);
      if (!cnt) {
        cnt = {};
        counts.set(day, cnt);
      }
      cnt[key] = (cnt[key] ?? 0) + 1;
      if (rec[key] === undefined || val > rec[key]!) rec[key] = val;
    }
  }

  // Drop partial forecast days (< 20 hourly steps for a model).
  for (const [day, rec] of byDay.entries()) {
    const cnt = counts.get(day);
    for (const key of modelKeys) {
      if ((cnt?.[key] ?? 0) < 20) delete rec[key];
    }
  }
  return byDay;
}

function roundNum(x: number, digits = 6): number {
  const f = 10 ** digits;
  return Math.round(x * f) / f;
}

function cleanCalibration(c: StationCalibration): StationCalibration {
  return {
    ...c,
    intercept: roundNum(c.intercept, 6),
    weights: c.weights.map((w) => roundNum(w, 6)),
    sinCoef: roundNum(c.sinCoef, 6),
    cosCoef: roundNum(c.cosCoef, 6),
    varBase: roundNum(c.varBase, 6),
    varSpreadCoef: roundNum(c.varSpreadCoef, 6),
    minSigmaC: roundNum(c.minSigmaC, 4),
    oosMetrics: {
      calibrated: {
        n: c.oosMetrics.calibrated.n,
        maeC: roundNum(c.oosMetrics.calibrated.maeC, 4),
        rmseC: roundNum(c.oosMetrics.calibrated.rmseC, 4),
        biasC: roundNum(c.oosMetrics.calibrated.biasC, 4),
        multiClassBrier: roundNum(c.oosMetrics.calibrated.multiClassBrier, 5),
        perBucketBrier: roundNum(c.oosMetrics.calibrated.perBucketBrier, 6),
        logLoss: roundNum(c.oosMetrics.calibrated.logLoss, 5),
        gaussianNll: roundNum(c.oosMetrics.calibrated.gaussianNll, 5),
        coverage80: roundNum(c.oosMetrics.calibrated.coverage80, 4),
      },
      rawEnsemble: {
        n: c.oosMetrics.rawEnsemble.n,
        maeC: roundNum(c.oosMetrics.rawEnsemble.maeC, 4),
        rmseC: roundNum(c.oosMetrics.rawEnsemble.rmseC, 4),
        biasC: roundNum(c.oosMetrics.rawEnsemble.biasC, 4),
        multiClassBrier: roundNum(c.oosMetrics.rawEnsemble.multiClassBrier, 5),
        perBucketBrier: roundNum(c.oosMetrics.rawEnsemble.perBucketBrier, 6),
        logLoss: roundNum(c.oosMetrics.rawEnsemble.logLoss, 5),
        gaussianNll: roundNum(c.oosMetrics.rawEnsemble.gaussianNll, 5),
        coverage80: roundNum(c.oosMetrics.rawEnsemble.coverage80, 4),
      },
      maeImprovementC: roundNum(c.oosMetrics.maeImprovementC, 4),
      brierImprovement: roundNum(c.oosMetrics.brierImprovement, 5),
      logLossImprovement: roundNum(c.oosMetrics.logLossImprovement, 5),
    },
  };
}

async function main(): Promise<void> {
  const results: StationCalibration[] = [];
  const diagnostics: Array<{
    stationKey: string;
    city: string;
    icao: string;
    unit: string;
    region: string;
    metarDays: number;
    forecastDays: number;
    matchedDays: number;
    trainDays: number;
    testDays: number;
    passedGate: boolean;
    gateReason: string;
    cal: StationCalibration;
  }> = [];

  for (const station of ALL_CANDIDATE_STATIONS) {
    console.error(`[${station.key}] Fetching IEM METAR (${station.iemStation}) and Open-Meteo day-1 forecasts...`);
    const modelKeys: WeatherModelKey[] = station.isUs
      ? [...GLOBAL_MODEL_KEYS, ...US_EXTRA_MODEL_KEYS]
      : [...GLOBAL_MODEL_KEYS];

    const [metarDays, fcDays] = await Promise.all([
      fetchIemDailyMax(station),
      fetchDay1Forecasts(station, modelKeys),
    ]);

    const samples: ForecastDaySample[] = [];
    const dates = [...metarDays.keys()].sort();
    for (const date of dates) {
      const obs = metarDays.get(date);
      const fc = fcDays.get(date);
      if (!obs || !fc) continue;
      if (Object.keys(fc).length < 2) continue;
      samples.push({
        date,
        dayOfYear: dayOfYearFromIso(date),
        models: fc,
        observedMaxC: obs.maxC,
      });
    }

    const train = samples.filter((s) => s.date < SPLIT_DATE);
    const test = samples.filter((s) => s.date >= SPLIT_DATE);

    const cal = cleanCalibration(fitStationEmos(station.key, station.icao, station.unit, modelKeys, train, test));
    results.push(cal);
    diagnostics.push({
      stationKey: station.key,
      city: station.city,
      icao: station.icao,
      unit: station.unit,
      region: station.region,
      metarDays: metarDays.size,
      forecastDays: fcDays.size,
      matchedDays: samples.length,
      trainDays: train.length,
      testDays: test.length,
      passedGate: cal.passedGate,
      gateReason: cal.gateReason,
      cal,
    });

    const m = cal.oosMetrics;
    console.error(
      `  -> ${station.key.padEnd(13)} (${station.icao}) train=${train.length} test=${test.length} | ` +
        `MAE ${m.rawEnsemble.maeC.toFixed(2)}->${m.calibrated.maeC.toFixed(2)}°C | ` +
        `Brier ${m.rawEnsemble.multiClassBrier.toFixed(4)}->${m.calibrated.multiClassBrier.toFixed(4)} | ` +
        `LogLoss ${m.rawEnsemble.logLoss.toFixed(3)}->${m.calibrated.logLoss.toFixed(3)} | ` +
        `Cov80 ${(m.rawEnsemble.coverage80 * 100).toFixed(0)}%->${(m.calibrated.coverage80 * 100).toFixed(0)}% | ` +
        `${cal.passedGate ? 'PASS' : 'FAIL'}`,
    );

    // Polite rate limiting for IEM & Open-Meteo free endpoints.
    await sleep(1200);
  }

  const included = results.filter((r) => r.passedGate);
  const excluded = results.filter((r) => !r.passedGate);

  const generatedAt = new Date().toISOString();
  const outTs = `// Auto-generated by scripts/calibrate-weather.ts on ${generatedAt}.
// Sources: Open-Meteo Previous-Runs API (day-1 lead) + IEM ASOS/METAR Archive (routine METAR only, SPECI excluded).
// Chronological split: train ${START_DATE}..2026-03-31, strict out-of-sample test ${SPLIT_DATE}..${END_DATE}.

import type { StationCalibration } from './calibration.js';

export const CALIBRATION_METADATA = {
  generatedAt: ${JSON.stringify(generatedAt)},
  trainStart: ${JSON.stringify(START_DATE)},
  trainEnd: '2026-03-31',
  testStart: ${JSON.stringify(SPLIT_DATE)},
  testEnd: ${JSON.stringify(END_DATE)},
  includedStations: ${included.length},
  excludedStations: ${excluded.length},
} as const;

export const STATION_CALIBRATIONS: Readonly<Record<string, StationCalibration>> = ${JSON.stringify(
    Object.fromEntries(included.map((c) => [c.stationKey, c])),
    null,
    2,
  )};

export const EXCLUDED_STATION_CALIBRATIONS: Readonly<Record<string, StationCalibration>> = ${JSON.stringify(
    Object.fromEntries(excluded.map((c) => [c.stationKey, c])),
    null,
    2,
  )};

export const INCLUDED_WEATHER_STATION_KEYS: readonly string[] = Object.keys(STATION_CALIBRATIONS);
`;

  const tsPath = resolve(process.cwd(), 'src/weather/calibrationData.ts');
  await writeFile(tsPath, outTs, 'utf8');
  console.error(`\nWrote ${included.length} calibrated stations (${excluded.length} excluded) to ${tsPath}`);

  const outJsonFlag = process.argv.indexOf('--out-json');
  if (outJsonFlag >= 0 && process.argv[outJsonFlag + 1]) {
    const jsonPath = resolve(process.cwd(), process.argv[outJsonFlag + 1]!);
    await writeFile(jsonPath, JSON.stringify({ generatedAt, split: { START_DATE, SPLIT_DATE, END_DATE }, diagnostics }, null, 2), 'utf8');
    console.error(`Wrote full diagnostics JSON to ${jsonPath}`);
  } else {
    console.log(JSON.stringify({ generatedAt, split: { START_DATE, SPLIT_DATE, END_DATE }, diagnostics }, null, 2));
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
