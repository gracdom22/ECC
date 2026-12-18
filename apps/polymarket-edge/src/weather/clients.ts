import { z } from 'zod';
import { fetchBook } from '../clients/clob.js';
import { fetchMarket, GammaEventSchema, type GammaEvent } from '../clients/gamma.js';
import { fetchJson } from '../clients/http.js';
import { fetchPolymarketPrints } from '../clients/polyTrades.js';
import type { WeatherModelKey } from './calibration.js';
import { parseRawMetarFeed, type MetarObservation } from './metar.js';
import type { WeatherStation } from './stations.js';

const GAMMA_BASE = 'https://gamma-api.polymarket.com';
const ENSEMBLE_BASE = 'https://ensemble-api.open-meteo.com/v1/ensemble';
const FORECAST_BASE = 'https://api.open-meteo.com/v1/forecast';
const AWC_METAR_BASE = 'https://aviationweather.gov/api/data/metar';
const NWS_BASE = 'https://api.weather.gov';

const ENSEMBLE_MODELS = ['ecmwf_ifs025', 'ecmwf_aifs025', 'icon_seamless', 'gfs_seamless', 'gem_global'] as const;

/** Maps Open-Meteo Ensemble response column suffixes back to our canonical WeatherModelKey. */
function canonicalEnsembleKey(suffix: string): WeatherModelKey | null {
  if (suffix.startsWith('ecmwf_ifs025')) return 'ecmwf_ifs025';
  if (suffix.startsWith('ecmwf_aifs025')) return 'ecmwf_aifs025';
  if (suffix.startsWith('icon_seamless')) return 'icon_seamless';
  if (suffix.startsWith('ncep_gefs') || suffix.startsWith('gfs_seamless')) return 'gfs_seamless';
  if (suffix.startsWith('gem_global')) return 'gem_global';
  return null;
}

export interface EnsembleDailyForecast {
  targetDate: string;
  modelMeans: Partial<Record<WeatherModelKey, number>>;
  /** Standard deviation across all individual ensemble members (194 members). */
  memberStdC: number;
  memberCount: number;
  nwsHighC: number | null;
}

const EnsembleRespSchema = z
  .object({
    daily: z.record(z.string(), z.array(z.union([z.number(), z.string(), z.null()]))),
  })
  .passthrough();

const UsHighResRespSchema = z
  .object({
    daily: z.record(z.string(), z.array(z.union([z.number(), z.string(), z.null()]))),
  })
  .passthrough();

const NwsPointsSchema = z
  .object({
    properties: z.object({ forecast: z.string().url() }).passthrough(),
  })
  .passthrough();

const NwsForecastSchema = z
  .object({
    properties: z
      .object({
        periods: z.array(
          z
            .object({
              startTime: z.string(),
              isDaytime: z.boolean(),
              temperature: z.number(),
              temperatureUnit: z.string(),
            })
            .passthrough(),
        ),
      })
      .passthrough(),
  })
  .passthrough();

function std(xs: readonly number[]): number {
  if (xs.length <= 1) return 0;
  const m = xs.reduce((a, b) => a + b, 0) / xs.length;
  return Math.sqrt(xs.reduce((s, x) => s + (x - m) ** 2, 0) / (xs.length - 1));
}

/** Fetches open Polymarket weather events for a single audited station series (read-only). */
export async function fetchWeatherSeriesEvents(seriesId: string): Promise<GammaEvent[]> {
  const url = `${GAMMA_BASE}/events?series_id=${encodeURIComponent(seriesId)}&closed=false&limit=20&order=endDate&ascending=true`;
  const { data } = await fetchJson(url, z.array(GammaEventSchema));
  return data;
}

/**
 * Fetches 194-member Open-Meteo Ensemble daily max forecasts (ecmwf_ifs025, ecmwf_aifs025,
 * icon_seamless, gfs_seamless, gem_global), plus US HRRR/NBM and NOAA NWS for US stations.
 * 100% free ($0/mo).
 */
export async function fetchStationForecasts(station: WeatherStation): Promise<Map<string, EnsembleDailyForecast>> {
  const ensUrl =
    `${ENSEMBLE_BASE}?latitude=${station.lat}&longitude=${station.lon}` +
    `&daily=temperature_2m_max&forecast_days=4&timezone=${encodeURIComponent(station.timezone)}` +
    `&models=${ENSEMBLE_MODELS.join(',')}`;
  const { data: ens } = await fetchJson(ensUrl, EnsembleRespSchema, { timeoutMs: 25_000 });
  const dates = (ens.daily.time ?? []).map(String);

  // Group member values by (dateIdx, canonicalModelKey) and collect all members per day.
  const out = new Map<string, EnsembleDailyForecast>();
  for (let di = 0; di < dates.length; di++) {
    const targetDate = dates[di]!;
    const byModel = new Map<WeatherModelKey, number[]>();
    const allMembers: number[] = [];

    for (const [col, series] of Object.entries(ens.daily)) {
      if (col === 'time') continue;
      const suffix = col.replace(/^temperature_2m_max(?:_member\d+)?_/, '');
      const key = canonicalEnsembleKey(suffix);
      if (!key) continue;
      const v = series[di];
      if (typeof v !== 'number' || !Number.isFinite(v)) continue;
      allMembers.push(v);
      let arr = byModel.get(key);
      if (!arr) {
        arr = [];
        byModel.set(key, arr);
      }
      arr.push(v);
    }

    const modelMeans: Partial<Record<WeatherModelKey, number>> = {};
    for (const [key, vals] of byModel.entries()) {
      modelMeans[key] = vals.reduce((a, b) => a + b, 0) / vals.length;
    }

    out.set(targetDate, {
      targetDate,
      modelMeans,
      memberStdC: std(allMembers),
      memberCount: allMembers.length,
      nwsHighC: null,
    });
  }

  // Enrich US stations with NOAA HRRR + NBM (via free Open-Meteo) and official NOAA/NWS forecast.
  if (station.isUs) {
    try {
      const usUrl =
        `${FORECAST_BASE}?latitude=${station.lat}&longitude=${station.lon}` +
        `&daily=temperature_2m_max&forecast_days=4&timezone=${encodeURIComponent(station.timezone)}` +
        `&models=ncep_nbm_conus,gfs_hrrr`;
      const { data: us } = await fetchJson(usUrl, UsHighResRespSchema, { timeoutMs: 15_000, retries: 1 });
      const usDates = (us.daily.time ?? []).map(String);
      for (let i = 0; i < usDates.length; i++) {
        const rec = out.get(usDates[i]!);
        if (!rec) continue;
        const nbm = us.daily.temperature_2m_max_ncep_nbm_conus?.[i];
        const hrrr = us.daily.temperature_2m_max_gfs_hrrr?.[i];
        if (typeof nbm === 'number' && Number.isFinite(nbm)) rec.modelMeans.ncep_nbm_conus = nbm;
        if (typeof hrrr === 'number' && Number.isFinite(hrrr)) rec.modelMeans.gfs_hrrr = hrrr;
      }
    } catch {
      // Non-fatal: convex EMOS gracefully redistributes weights over the 5 global models if HRRR/NBM is transiently down.
    }

    try {
      const nwsHeaders = { 'user-agent': 'polymarket-edge-paper/0.1 (weather-research)', accept: 'application/geo+json' };
      const { data: pts } = await fetchJson(`${NWS_BASE}/points/${station.lat},${station.lon}`, NwsPointsSchema, {
        headers: nwsHeaders,
        timeoutMs: 10_000,
        retries: 1,
      });
      const { data: fc } = await fetchJson(pts.properties.forecast, NwsForecastSchema, {
        headers: nwsHeaders,
        timeoutMs: 10_000,
        retries: 1,
      });
      for (const p of fc.properties.periods) {
        if (!p.isDaytime) continue;
        const day = p.startTime.slice(0, 10);
        const rec = out.get(day);
        if (!rec) continue;
        rec.nwsHighC = p.temperatureUnit === 'F' ? ((p.temperature - 32) * 5) / 9 : p.temperature;
      }
    } catch {
      // Non-fatal diagnostic reference.
    }
  }

  return out;
}

/**
 * Fetches raw METAR/SPECI feed from AviationWeather Center (Polymarket's exact settlement source).
 * Parsing with `parseRawMetarFeed` + `dailyMaxFromObservations` enforces SPECI exclusion verbatim.
 */
export async function fetchRoutineMetarObservations(icao: string, anchorUtc: Date, hours = 36): Promise<MetarObservation[]> {
  const dateParam = anchorUtc.toISOString().replace(/\.\d{3}Z$/, 'Z');
  const url = `${AWC_METAR_BASE}?ids=${encodeURIComponent(icao)}&format=raw&date=${encodeURIComponent(dateParam)}&hours=${hours}`;
  const res = await fetch(url, {
    headers: { 'user-agent': 'polymarket-edge-paper/0.1' },
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`AviationWeather METAR HTTP ${res.status} for ${icao}`);
  const text = await res.text();
  return parseRawMetarFeed(text, anchorUtc);
}

export interface WeatherApi {
  fetchWeatherSeriesEvents: typeof fetchWeatherSeriesEvents;
  fetchStationForecasts: typeof fetchStationForecasts;
  fetchRoutineMetarObservations: typeof fetchRoutineMetarObservations;
  fetchBook: typeof fetchBook;
  fetchMarket: typeof fetchMarket;
  fetchPrints: typeof fetchPolymarketPrints;
}

export function createLiveWeatherApi(): WeatherApi {
  return {
    fetchWeatherSeriesEvents,
    fetchStationForecasts,
    fetchRoutineMetarObservations,
    fetchBook,
    fetchMarket,
    fetchPrints: fetchPolymarketPrints,
  };
}
