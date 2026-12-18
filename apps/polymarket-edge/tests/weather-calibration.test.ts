import { describe, expect, it } from 'vitest';
import {
  bucketContainsInt,
  bucketProbability,
  buildEvaluationBuckets,
  normalCdf,
  parseTempBucket,
} from '../src/weather/buckets.js';
import {
  dayOfYearFromIso,
  fitStationEmos,
  GLOBAL_MODEL_KEYS,
  predictCalibrated,
  projectToSimplex,
  rawEnsemblePrediction,
  type ForecastDaySample,
} from '../src/weather/calibration.js';
import {
  EXCLUDED_STATION_CALIBRATIONS,
  INCLUDED_WEATHER_STATION_KEYS,
  STATION_CALIBRATIONS,
} from '../src/weather/calibrationData.js';
import { ALL_CANDIDATE_STATIONS, resolveWeatherStations } from '../src/weather/stations.js';

describe('parseTempBucket & bucket probability math', () => {
  it('parses all Polymarket °C and °F bucket formats including negatives and full questions', () => {
    expect(parseTempBucket('5°C or below')).toEqual({ label: '5°C or below', unit: 'C', minInt: null, maxInt: 5 });
    expect(parseTempBucket('-4°C or below')).toEqual({ label: '-4°C or below', unit: 'C', minInt: null, maxInt: -4 });
    expect(parseTempBucket('−2°C')).toEqual({ label: '−2°C', unit: 'C', minInt: -2, maxInt: -2 });
    expect(parseTempBucket('15°C or higher')).toEqual({ label: '15°C or higher', unit: 'C', minInt: 15, maxInt: null });
    expect(parseTempBucket('37°F or below')).toEqual({ label: '37°F or below', unit: 'F', minInt: null, maxInt: 37 });
    expect(parseTempBucket('46-47°F')).toEqual({ label: '46-47°F', unit: 'F', minInt: 46, maxInt: 47 });
    expect(parseTempBucket('56°F or higher')).toEqual({ label: '56°F or higher', unit: 'F', minInt: 56, maxInt: null });
    expect(parseTempBucket('Will the highest temperature in London be 11°C on December 19?')).toMatchObject({
      unit: 'C',
      minInt: 11,
      maxInt: 11,
    });
    expect(parseTempBucket('Will the highest temperature in NYC be between 46-47°F on December 19?')).toMatchObject({
      unit: 'F',
      minInt: 46,
      maxInt: 47,
    });
    expect(parseTempBucket('Will it rain in London?')).toBeNull();
  });

  it('partitions total probability to exactly 1.0 across 11-bucket °C and °F grids', () => {
    expect(normalCdf(0)).toBeCloseTo(0.5, 6);
    expect(normalCdf(1.959964)).toBeCloseTo(0.975, 5);

    const cBuckets = buildEvaluationBuckets(12, 'C');
    expect(cBuckets).toHaveLength(11);
    const cSum = cBuckets.reduce((s, b) => s + bucketProbability(b, 12.3, 1.15), 0);
    expect(cSum).toBeCloseTo(1.0, 6);
    expect(bucketContainsInt(cBuckets[0]!, 5)).toBe(true);
    expect(bucketContainsInt(cBuckets[0]!, 8)).toBe(false);
    expect(bucketContainsInt(cBuckets[10]!, 20)).toBe(true);

    const fBuckets = buildEvaluationBuckets(50, 'F');
    expect(fBuckets).toHaveLength(11);
    const fSum = fBuckets.reduce((s, b) => s + bucketProbability(b, 10.5, 1.4), 0);
    expect(fSum).toBeCloseTo(1.0, 6);
  });

  it('matches exact continuous half-up pre-image [k - 0.5, k + 0.5)', () => {
    const b = parseTempBucket('10°C')!;
    // For N(10, 1^2), P(9.5 <= X < 10.5) = Φ(0.5) - Φ(-0.5) ≈ 0.382925
    expect(bucketProbability(b, 10.0, 1.0)).toBeCloseTo(0.382925, 5);
    expect(() => bucketProbability(b, 10, 0)).toThrow();
  });
});

describe('EMOS statistical calibration & OOS gate', () => {
  function syntheticData(biasC: number, noiseSigma: number, count: number): ForecastDaySample[] {
    const out: ForecastDaySample[] = [];
    // Deterministic PRNG (LCG) for reproducible unit tests
    let seed = 1337;
    const randn = () => {
      const u1 = ((seed = (seed * 1664525 + 1013904223) >>> 0) + 1) / 4294967297;
      const u2 = ((seed = (seed * 1664525 + 1013904223) >>> 0) + 1) / 4294967297;
      return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
    };
    const start = Date.UTC(2025, 0, 1);
    for (let i = 0; i < count; i++) {
      const dt = new Date(start + i * 86_400_000).toISOString().slice(0, 10);
      const doy = dayOfYearFromIso(dt);
      const seasonal = 15 + 10 * Math.sin((2 * Math.PI * doy) / 365.25);
      const trueMax = seasonal + noiseSigma * randn();
      // Model 1 is accurate + systematic bias; others noisier + bias
      const models = {
        ecmwf_ifs025: trueMax - biasC + 0.6 * randn(),
        ecmwf_aifs025: trueMax - biasC + 0.35 * randn(),
        icon_seamless: trueMax - biasC + 0.7 * randn(),
        gfs_seamless: trueMax - biasC + 1.1 * randn(),
        gem_global: trueMax - biasC + 1.3 * randn(),
      };
      out.push({ date: dt, dayOfYear: doy, models, observedMaxC: Math.round(trueMax * 10) / 10 });
    }
    return out;
  }

  it('projects vectors cleanly onto the unit simplex', () => {
    const p = projectToSimplex([0.8, -0.3, 0.5, 0.2]);
    expect(p.every((x) => x >= 0)).toBe(true);
    expect(p.reduce((a, b) => a + b, 0)).toBeCloseTo(1, 6);
  });

  it('learns convex weights, removes bias, and passes strict OOS gate on biased synthetic station', () => {
    const samples = syntheticData(1.4, 0.9, 550);
    const train = samples.slice(0, 400);
    const test = samples.slice(400);
    const cal = fitStationEmos('test-city', 'XXXX', 'C', GLOBAL_MODEL_KEYS, train, test);

    expect(cal.passedGate).toBe(true);
    expect(cal.weights.every((w) => w >= 0)).toBe(true);
    expect(cal.weights.reduce((a, b) => a + b, 0)).toBeCloseTo(1, 5);
    expect(cal.intercept).toBeGreaterThan(1.0);
    expect(cal.oosMetrics.maeImprovementC).toBeGreaterThan(0.5);
    expect(cal.oosMetrics.brierImprovement).toBeGreaterThan(0.1);
    expect(cal.oosMetrics.logLossImprovement).toBeGreaterThan(0.3);

    // Graceful missing-model handling
    const partialPred = predictCalibrated(cal, { ecmwf_aifs025: 20, icon_seamless: 20.5 }, 180);
    expect(partialPred).not.toBeNull();
    expect(partialPred!.modelsUsed).toBe(2);
    expect(partialPred!.muC).toBeGreaterThan(21);
    expect(rawEnsemblePrediction({}, GLOBAL_MODEL_KEYS)).toBeNull();
  });

  it('fails the OOS gate when test set is too small (<90 days)', () => {
    const samples = syntheticData(1.0, 0.8, 120);
    const cal = fitStationEmos('tiny-city', 'YYYY', 'C', GLOBAL_MODEL_KEYS, samples.slice(0, 80), samples.slice(80));
    expect(cal.passedGate).toBe(false);
    expect(cal.gateReason).toContain('insufficient OOS days');
  });

  it('persists 19 OOS-passing stations, excludes Warsaw (OOS MAE) and Hong Kong (non-METAR)', () => {
    expect(INCLUDED_WEATHER_STATION_KEYS).toHaveLength(19);
    for (const key of INCLUDED_WEATHER_STATION_KEYS) {
      const c = STATION_CALIBRATIONS[key]!;
      expect(c.passedGate).toBe(true);
      expect(c.oosMetrics.brierImprovement).toBeGreaterThan(0);
      expect(c.oosMetrics.logLossImprovement).toBeGreaterThan(0);
      expect(c.oosMetrics.maeImprovementC).toBeGreaterThanOrEqual(0);
    }
    expect(EXCLUDED_STATION_CALIBRATIONS.warsaw?.passedGate).toBe(false);
    expect(ALL_CANDIDATE_STATIONS.some((s) => s.key === 'hong-kong')).toBe(false);
    expect(ALL_CANDIDATE_STATIONS.find((s) => s.key === 'nyc')?.icao).toBe('KLGA');

    const filtered = resolveWeatherStations(['london', 'warsaw', 'nyc'], new Set(INCLUDED_WEATHER_STATION_KEYS));
    expect(filtered.map((s) => s.key)).toEqual(['london', 'nyc']);
    expect(() => resolveWeatherStations(['atlantis'])).toThrow(/Unknown weather station/);
  });
});
