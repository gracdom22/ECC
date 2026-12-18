import { bucketContainsInt, bucketProbability, buildEvaluationBuckets } from './buckets.js';
import { roundForUnit } from './metar.js';
import type { TempUnit } from './stations.js';

export const GLOBAL_MODEL_KEYS = ['ecmwf_ifs025', 'ecmwf_aifs025', 'icon_seamless', 'gfs_seamless', 'gem_global'] as const;
export const US_EXTRA_MODEL_KEYS = ['ncep_nbm_conus', 'gfs_hrrr'] as const;

export type GlobalModelKey = (typeof GLOBAL_MODEL_KEYS)[number];
export type WeatherModelKey = GlobalModelKey | (typeof US_EXTRA_MODEL_KEYS)[number];

export interface ForecastDaySample {
  /** Local calendar date YYYY-MM-DD. */
  date: string;
  /** Day-of-year (1..366). */
  dayOfYear: number;
  /** Day-1 lead predicted daily max (°C) by model key (null if missing on that day). */
  models: Partial<Record<WeatherModelKey, number>>;
  /** Observed routine METAR daily max (°C, raw tenths or whole °C). */
  observedMaxC: number;
}

export interface StationCalibration {
  stationKey: string;
  icao: string;
  unit: TempUnit;
  /** Ordered model keys used by this station's regression. */
  modelKeys: WeatherModelKey[];
  /** Constant bias intercept (°C). */
  intercept: number;
  /** Per-model weights (same order as `modelKeys`, sum close to 1). */
  weights: number[];
  /** Seasonal annual harmonic coefficients: sin(2π·doy/365.25), cos(2π·doy/365.25). */
  sinCoef: number;
  cosCoef: number;
  /** EMOS variance model: sigma^2 = varBase + varSpreadCoef * spread^2 (floor at minSigmaC^2). */
  varBase: number;
  varSpreadCoef: number;
  minSigmaC: number;
  /** Training & out-of-sample validation metadata. */
  trainedOn: { startDate: string; endDate: string; n: number };
  testedOn: { startDate: string; endDate: string; n: number };
  oosMetrics: CalibrationComparison;
  /** True iff station passes the mandatory out-of-sample calibration gate. */
  passedGate: boolean;
  gateReason: string;
}

export interface AccuracyMetrics {
  n: number;
  /** Mean Absolute Error in °C. */
  maeC: number;
  /** Root Mean Squared Error in °C. */
  rmseC: number;
  /** Mean signed bias (predicted - observed) in °C. */
  biasC: number;
  /** Multi-class Brier score over 11 realistic Polymarket buckets: mean(sum_k (p_k - y_k)^2). */
  multiClassBrier: number;
  /** Average per-bucket binary Brier score: multiClassBrier / 11. */
  perBucketBrier: number;
  /** Categorical log-loss of the true winning bucket: mean(-ln(max(p_true, 1e-6))). */
  logLoss: number;
  /** Gaussian continuous negative log-likelihood. */
  gaussianNll: number;
  /** Empirical coverage of nominal 80% prediction interval. */
  coverage80: number;
}

export interface CalibrationComparison {
  calibrated: AccuracyMetrics;
  rawEnsemble: AccuracyMetrics;
  /** Improvements (positive = calibrated is BETTER than raw). */
  maeImprovementC: number;
  brierImprovement: number;
  logLossImprovement: number;
}

export function dayOfYearFromIso(dateStr: string): number {
  const [y, m, d] = dateStr.split('-').map(Number);
  const start = Date.UTC(y!, 0, 1);
  const cur = Date.UTC(y!, (m! - 1), d!);
  return Math.floor((cur - start) / 86_400_000) + 1;
}

function mean(xs: readonly number[]): number {
  return xs.reduce((a, b) => a + b, 0) / xs.length;
}

function sampleStd(xs: readonly number[]): number {
  if (xs.length <= 1) return 0;
  const m = mean(xs);
  const v = xs.reduce((s, x) => s + (x - m) ** 2, 0) / (xs.length - 1);
  return Math.sqrt(Math.max(0, v));
}

/**
 * Solves A * x = b via Gaussian elimination with partial pivoting.
 * Throws if the matrix is singular.
 */
export function solveLinearSystem(A: number[][], b: number[]): number[] {
  const n = b.length;
  const M = A.map((row, i) => [...row, b[i]!]);

  for (let col = 0; col < n; col++) {
    let pivotRow = col;
    let pivotAbs = Math.abs(M[col]![col]!);
    for (let r = col + 1; r < n; r++) {
      const a = Math.abs(M[r]![col]!);
      if (a > pivotAbs) {
        pivotAbs = a;
        pivotRow = r;
      }
    }
    if (pivotAbs < 1e-12) throw new Error('Singular matrix in linear solver');
    if (pivotRow !== col) {
      const tmp = M[col]!;
      M[col] = M[pivotRow]!;
      M[pivotRow] = tmp;
    }
    const diag = M[col]![col]!;
    for (let j = col; j <= n; j++) M[col]![j] = M[col]![j]! / diag;
    for (let r = 0; r < n; r++) {
      if (r === col) continue;
      const factor = M[r]![col]!;
      for (let j = col; j <= n; j++) M[r]![j] = M[r]![j]! - factor * M[col]![j]!;
    }
  }
  return M.map((row) => row[n]!);
}

/**
 * Raw uncalibrated baseline: equal-weighted mean of available models + raw inter-model spread
 * (floored at 0.5°C so raw log-loss doesn't explode to infinity when models happen to agree).
 */
export function rawEnsemblePrediction(
  models: Partial<Record<WeatherModelKey, number>>,
  modelKeys: readonly WeatherModelKey[],
  withinMemberStdC?: number,
): { muC: number; sigmaC: number; spreadC: number } | null {
  const vals: number[] = [];
  for (const k of modelKeys) {
    const v = models[k];
    if (v !== undefined && Number.isFinite(v)) vals.push(v);
  }
  if (vals.length === 0) return null;
  const muC = mean(vals);
  const spreadC = sampleStd(vals);
  const combinedSpread = withinMemberStdC !== undefined && withinMemberStdC > 0
    ? Math.sqrt(spreadC * spreadC + withinMemberStdC * withinMemberStdC)
    : spreadC;
  return { muC, sigmaC: Math.max(0.5, combinedSpread), spreadC };
}

/**
 * Applies a fitted StationCalibration to live (or historical) model forecasts.
 * Gracefully handles a missing model on a given day by redistributing its weight proportionally
 * across the remaining present models (preserving the sum of weights).
 */
export function predictCalibrated(
  cal: Pick<StationCalibration, 'modelKeys' | 'intercept' | 'weights' | 'sinCoef' | 'cosCoef' | 'varBase' | 'varSpreadCoef' | 'minSigmaC'>,
  models: Partial<Record<WeatherModelKey, number>>,
  dayOfYear: number,
  extraSpreadC = 0,
): { muC: number; sigmaC: number; spreadC: number; modelsUsed: number } | null {
  const presentVals: number[] = [];
  const presentWeights: number[] = [];
  let totalWeightAll = 0;
  let totalWeightPresent = 0;

  for (let i = 0; i < cal.modelKeys.length; i++) {
    const w = cal.weights[i]!;
    totalWeightAll += w;
    const v = models[cal.modelKeys[i]!];
    if (v !== undefined && Number.isFinite(v)) {
      presentVals.push(v);
      presentWeights.push(w);
      totalWeightPresent += w;
    }
  }
  if (presentVals.length === 0) return null;

  // Redistribute weights if any model is missing so mean stays unbiased.
  let weightedSum = 0;
  if (Math.abs(totalWeightPresent) > 1e-6) {
    const scale = totalWeightAll / totalWeightPresent;
    for (let i = 0; i < presentVals.length; i++) weightedSum += presentWeights[i]! * scale * presentVals[i]!;
  } else {
    weightedSum = mean(presentVals);
  }

  const angle = (2 * Math.PI * dayOfYear) / 365.25;
  const muC = cal.intercept + weightedSum + cal.sinCoef * Math.sin(angle) + cal.cosCoef * Math.cos(angle);
  const spreadC = sampleStd(presentVals);
  const effSpreadSq = spreadC * spreadC + extraSpreadC * extraSpreadC;
  const variance = Math.max(cal.minSigmaC * cal.minSigmaC, cal.varBase + cal.varSpreadCoef * effSpreadSq);

  return { muC, sigmaC: Math.sqrt(variance), spreadC, modelsUsed: presentVals.length };
}

/**
 * Projects a vector onto the probability simplex {w >= 0, sum(w) = 1} (Duchi et al. 2008).
 */
export function projectToSimplex(v: readonly number[]): number[] {
  const n = v.length;
  const u = [...v].sort((a, b) => b - a);
  let cssv = 0;
  let rho = 0;
  for (let i = 0; i < n; i++) {
    cssv += u[i]!;
    const t = (cssv - 1) / (i + 1);
    if (u[i]! - t > 0) rho = i + 1;
  }
  const theta = (u.slice(0, rho).reduce((a, b) => a + b, 0) - 1) / rho;
  return v.map((x) => Math.max(0, x - theta));
}

/**
 * Fits a canonical convex-weight EMOS calibration model strictly on `trainSamples`:
 *   1. Mean equation (projected gradient descent enforcing w_j >= 0, sum(w_j) = 1,
 *      with L2 shrinkage toward equal weights 1/m and mild L2 regularization on seasonal harmonics
 *      to prevent seasonal overfitting and eliminate temperature-scale drift across seasons):
 *        mu = b0 + sum_j w_j * x_j + b_sin * sin(2π*doy/365.25) + b_cos * cos(2π*doy/365.25)
 *   2. Variance equation fitted by minimizing Gaussian negative log-likelihood on training residuals:
 *        sigma^2 = c + d * s^2,  c >= minSigmaC^2, d >= 0
 */
export function fitStationEmos(
  stationKey: string,
  icao: string,
  unit: TempUnit,
  modelKeys: readonly WeatherModelKey[],
  trainSamples: readonly ForecastDaySample[],
  testSamples: readonly ForecastDaySample[],
  opts: { ridgeLambda?: number; harmonicLambda?: number; minSigmaC?: number } = {},
): StationCalibration {
  const ridgeLambda = opts.ridgeLambda ?? 40;
  const harmonicLambda = opts.harmonicLambda ?? 20;
  const minSigmaC = opts.minSigmaC ?? 0.6;

  const m = modelKeys.length;
  const rows: { x: number[]; sin: number; cos: number; y: number; spread: number }[] = [];
  for (const s of trainSamples) {
    const present = modelKeys.map((k) => s.models[k]).filter((v): v is number => v !== undefined && Number.isFinite(v));
    if (present.length < Math.min(2, m)) continue;
    const dayMean = mean(present);
    const angle = (2 * Math.PI * s.dayOfYear) / 365.25;
    const xModels = modelKeys.map((k) => {
      const v = s.models[k];
      return v !== undefined && Number.isFinite(v) ? v : dayMean;
    });
    rows.push({ x: xModels, sin: Math.sin(angle), cos: Math.cos(angle), y: s.observedMaxC, spread: sampleStd(present) });
  }
  if (rows.length < 30) throw new Error(`Insufficient training samples for ${stationKey}: ${rows.length}`);

  // Alternating closed-form (b0, sin, cos) + projected-gradient simplex step for convex weights w.
  const n = rows.length;
  let weights = Array.from({ length: m }, () => 1 / m);
  let intercept = 0;
  let sinCoef = 0;
  let cosCoef = 0;

  // Precompute 3x3 design matrix for [1, sin, cos] + harmonic ridge.
  const H: number[][] = [
    [0, 0, 0],
    [0, harmonicLambda, 0],
    [0, 0, harmonicLambda],
  ];
  for (const r of rows) {
    const h = [1, r.sin, r.cos];
    for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) H[i]![j] = H[i]![j]! + h[i]! * h[j]!;
  }

  const updateBiasHarmonics = () => {
    const rhs = [0, 0, 0];
    for (const r of rows) {
      let wx = 0;
      for (let j = 0; j < m; j++) wx += weights[j]! * r.x[j]!;
      const resid = r.y - wx;
      rhs[0] = rhs[0]! + resid;
      rhs[1] = rhs[1]! + resid * r.sin;
      rhs[2] = rhs[2]! + resid * r.cos;
    }
    const sol = solveLinearSystem(H, rhs);
    intercept = sol[0]!;
    sinCoef = sol[1]!;
    cosCoef = sol[2]!;
  };

  // Compute Lipschitz bound on gradient w.r.t. w (centered per row around row mean for tight conditioning).
  let maxNormSq = 0;
  for (const r of rows) {
    const xm = mean(r.x);
    let s = 0;
    for (let j = 0; j < m; j++) s += (r.x[j]! - xm) ** 2;
    maxNormSq += s;
  }
  const lr = 0.5 / Math.max(1, (2 * maxNormSq) / n + (2 * ridgeLambda) / n);

  updateBiasHarmonics();
  for (let iter = 0; iter < 150; iter++) {
    const grad = Array.from({ length: m }, (_, j) => (2 * ridgeLambda * (weights[j]! - 1 / m)) / n);
    for (const r of rows) {
      let pred = intercept + sinCoef * r.sin + cosCoef * r.cos;
      for (let j = 0; j < m; j++) pred += weights[j]! * r.x[j]!;
      const err = pred - r.y;
      const scale = (2 * err) / n;
      for (let j = 0; j < m; j++) grad[j] = grad[j]! + scale * r.x[j]!;
    }
    weights = projectToSimplex(weights.map((w, j) => w - lr * grad[j]!));
    if (iter % 5 === 4) updateBiasHarmonics();
  }
  updateBiasHarmonics();

  // Compute training residuals with finite-sample DOF inflation (n / (n - p)) so sigma isn't under-dispersed.
  const effParams = 3 + (m - 1);
  const dofScale = rows.length / Math.max(1, rows.length - effParams);
  const resSq: number[] = [];
  const spreadSq: number[] = [];
  for (const r of rows) {
    let pred = intercept + sinCoef * r.sin + cosCoef * r.cos;
    for (let j = 0; j < m; j++) pred += weights[j]! * r.x[j]!;
    resSq.push((r.y - pred) ** 2 * dofScale);
    spreadSq.push(r.spread ** 2);
  }

  // Fit EMOS variance: sigma^2 = c + d * spread^2 by minimizing Gaussian NLL over (c, d).
  const meanResSq = mean(resSq);
  const nll = (c: number, d: number): number => {
    let sum = 0;
    for (let i = 0; i < resSq.length; i++) {
      const v = Math.max(minSigmaC * minSigmaC, c + d * spreadSq[i]!);
      sum += 0.5 * (Math.log(2 * Math.PI * v) + resSq[i]! / v);
    }
    return sum / resSq.length;
  };

  let bestC = Math.max(minSigmaC * minSigmaC, meanResSq);
  let bestD = 0;
  let bestLoss = nll(bestC, bestD);

  const cMax = Math.max(meanResSq * 3, 9);
  for (let ci = 0; ci <= 40; ci++) {
    const c = minSigmaC * minSigmaC + ((cMax - minSigmaC * minSigmaC) * ci) / 40;
    for (let di = 0; di <= 30; di++) {
      const d = (di * 3.0) / 30;
      const loss = nll(c, d);
      if (loss < bestLoss) {
        bestLoss = loss;
        bestC = c;
        bestD = d;
      }
    }
  }
  let stepC = (cMax - minSigmaC * minSigmaC) / 40;
  let stepD = 0.1;
  for (let iter = 0; iter < 25; iter++) {
    let improved = false;
    for (const [dc, dd] of [
      [stepC, 0],
      [-stepC, 0],
      [0, stepD],
      [0, -stepD],
      [stepC, stepD],
      [-stepC, -stepD],
      [stepC, -stepD],
      [-stepC, stepD],
    ]) {
      const nc = Math.max(minSigmaC * minSigmaC, bestC + dc!);
      const nd = Math.max(0, bestD + dd!);
      const loss = nll(nc, nd);
      if (loss < bestLoss - 1e-9) {
        bestLoss = loss;
        bestC = nc;
        bestD = nd;
        improved = true;
      }
    }
    if (!improved) {
      stepC *= 0.5;
      stepD *= 0.5;
    }
  }

  const partialCal = {
    modelKeys: [...modelKeys],
    intercept,
    weights,
    sinCoef,
    cosCoef,
    varBase: bestC,
    varSpreadCoef: bestD,
    minSigmaC,
  };

  const oosMetrics = evaluateOutOfSample(partialCal, unit, testSamples);

  // Strict mandatory out-of-sample calibration gate:
  // Calibrated EMOS must strictly beat raw ensemble on Brier AND log-loss AND match/beat MAE (>= 0).
  const beatsBrier = oosMetrics.brierImprovement > 0;
  const beatsLogLoss = oosMetrics.logLossImprovement > 0;
  const beatsOrMatchesMae = oosMetrics.maeImprovementC >= 0;
  const passedGate = beatsBrier && beatsLogLoss && beatsOrMatchesMae && oosMetrics.calibrated.n >= 90;

  const reasons: string[] = [];
  if (oosMetrics.calibrated.n < 90) reasons.push(`insufficient OOS days (${oosMetrics.calibrated.n} < 90)`);
  if (!beatsBrier) reasons.push(`OOS Brier worse by ${(-oosMetrics.brierImprovement).toFixed(4)}`);
  if (!beatsLogLoss) reasons.push(`OOS log-loss worse by ${(-oosMetrics.logLossImprovement).toFixed(4)}`);
  if (!beatsOrMatchesMae) reasons.push(`OOS MAE worse by ${(-oosMetrics.maeImprovementC).toFixed(3)}°C`);

  return {
    stationKey,
    icao,
    unit,
    ...partialCal,
    trainedOn: {
      startDate: trainSamples[0]?.date ?? '',
      endDate: trainSamples[trainSamples.length - 1]?.date ?? '',
      n: rows.length,
    },
    testedOn: {
      startDate: testSamples[0]?.date ?? '',
      endDate: testSamples[testSamples.length - 1]?.date ?? '',
      n: oosMetrics.calibrated.n,
    },
    oosMetrics,
    passedGate,
    gateReason: passedGate ? 'PASS (beats raw OOS on Brier, log-loss, and MAE)' : `FAIL: ${reasons.join('; ')}`,
  };
}

/**
 * Evaluates calibrated EMOS vs raw equal-weight ensemble strictly out-of-sample on `testSamples`,
 * computing MAE, RMSE, bias, 11-bucket multi-class Brier score, categorical log-loss, Gaussian NLL,
 * and 80% interval empirical coverage.
 */
export function evaluateOutOfSample(
  cal: Pick<StationCalibration, 'modelKeys' | 'intercept' | 'weights' | 'sinCoef' | 'cosCoef' | 'varBase' | 'varSpreadCoef' | 'minSigmaC'>,
  unit: TempUnit,
  testSamples: readonly ForecastDaySample[],
): CalibrationComparison {
  const calAcc = createAcc();
  const rawAcc = createAcc();

  for (const s of testSamples) {
    const rawPred = rawEnsemblePrediction(s.models, cal.modelKeys);
    const calPred = predictCalibrated(cal, s.models, s.dayOfYear);
    if (!rawPred || !calPred) continue;

    // Anchor the 11-bucket Polymarket grid on the raw forecast center (exact realistic market creation!).
    const centerInt = roundForUnit(rawPred.muC, unit);
    const buckets = buildEvaluationBuckets(centerInt, unit);
    const settledInt = roundForUnit(s.observedMaxC, unit);

    updateAcc(calAcc, calPred.muC, calPred.sigmaC, s.observedMaxC, settledInt, buckets);
    updateAcc(rawAcc, rawPred.muC, rawPred.sigmaC, s.observedMaxC, settledInt, buckets);
  }

  const calibrated = finalizeAcc(calAcc);
  const rawEnsemble = finalizeAcc(rawAcc);
  return {
    calibrated,
    rawEnsemble,
    maeImprovementC: rawEnsemble.maeC - calibrated.maeC,
    brierImprovement: rawEnsemble.multiClassBrier - calibrated.multiClassBrier,
    logLossImprovement: rawEnsemble.logLoss - calibrated.logLoss,
  };
}

interface MetricAccumulator {
  n: number;
  sumAbsErr: number;
  sumSqErr: number;
  sumBias: number;
  sumBrier: number;
  sumLogLoss: number;
  sumNll: number;
  in80: number;
}

function createAcc(): MetricAccumulator {
  return { n: 0, sumAbsErr: 0, sumSqErr: 0, sumBias: 0, sumBrier: 0, sumLogLoss: 0, sumNll: 0, in80: 0 };
}

function updateAcc(
  acc: MetricAccumulator,
  muC: number,
  sigmaC: number,
  observedMaxC: number,
  settledInt: number,
  buckets: ReturnType<typeof buildEvaluationBuckets>,
): void {
  const err = muC - observedMaxC;
  acc.n++;
  acc.sumAbsErr += Math.abs(err);
  acc.sumSqErr += err * err;
  acc.sumBias += err;
  acc.sumNll += 0.5 * (Math.log(2 * Math.PI * sigmaC * sigmaC) + (err * err) / (sigmaC * sigmaC));
  if (Math.abs(err) <= 1.28155 * sigmaC) acc.in80++;

  let brier = 0;
  let trueProb = 1e-6;
  for (const b of buckets) {
    const prob = bucketProbability(b, muC, sigmaC);
    const won = bucketContainsInt(b, settledInt) ? 1 : 0;
    brier += (prob - won) ** 2;
    if (won === 1) trueProb = Math.max(prob, 1e-6);
  }
  acc.sumBrier += brier;
  acc.sumLogLoss += -Math.log(trueProb);
}

function finalizeAcc(acc: MetricAccumulator): AccuracyMetrics {
  const n = Math.max(1, acc.n);
  return {
    n: acc.n,
    maeC: acc.sumAbsErr / n,
    rmseC: Math.sqrt(acc.sumSqErr / n),
    biasC: acc.sumBias / n,
    multiClassBrier: acc.sumBrier / n,
    perBucketBrier: acc.sumBrier / n / 11,
    logLoss: acc.sumLogLoss / n,
    gaussianNll: acc.sumNll / n,
    coverage80: acc.in80 / n,
  };
}
