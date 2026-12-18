const CLAMP_EPS = 1e-6;

function clampProb(p: number): number {
  return Math.max(CLAMP_EPS, Math.min(1 - CLAMP_EPS, p));
}

/** Binary Brier score: (p - y)^2, lower is better (0 = perfect). */
export function binaryBrierScore(prob: number, won: boolean): number {
  const y = won ? 1 : 0;
  const d = prob - y;
  return d * d;
}

/** Binary log-loss: -[y*ln(p) + (1-y)*ln(1-p)], lower is better. */
export function binaryLogLoss(prob: number, won: boolean): number {
  const p = clampProb(prob);
  return won ? -Math.log(p) : -Math.log(1 - p);
}

export interface TradeAccuracyScore {
  modelBrier: number;
  marketBrier: number;
  modelLogLoss: number;
  marketLogLoss: number;
  /** Positive means our calibrated model beat Polymarket's price at decision time. */
  brierEdge: number;
  /** Positive means our calibrated model beat Polymarket's price at decision time. */
  logLossEdge: number;
}

/**
 * Computes head-to-head probabilistic accuracy (Brier score & log-loss) of our calibrated model
 * against Polymarket's market price at decision time on a settled binary bucket contract.
 */
export function scoreSettledBucket(modelProb: number, marketPriceAtEntry: number, won: boolean): TradeAccuracyScore {
  const modelBrier = binaryBrierScore(modelProb, won);
  const marketBrier = binaryBrierScore(marketPriceAtEntry, won);
  const modelLogLoss = binaryLogLoss(modelProb, won);
  const marketLogLoss = binaryLogLoss(marketPriceAtEntry, won);
  return {
    modelBrier,
    marketBrier,
    modelLogLoss,
    marketLogLoss,
    brierEdge: marketBrier - modelBrier,
    logLossEdge: marketLogLoss - modelLogLoss,
  };
}

export interface GoNoGoEvaluation {
  settledCount: number;
  minSampleTarget: number;
  avgModelBrier: number | null;
  avgMarketBrier: number | null;
  brierSkillVsMarket: number | null;
  avgModelLogLoss: number | null;
  avgMarketLogLoss: number | null;
  logLossGainVsMarket: number | null;
  roi: number | null;
  verdict: 'insufficient_sample' | 'go' | 'no_go';
}

export function evaluateGoNoGo(
  settled: ReadonlyArray<{
    cost: number;
    pnl: number | null;
    modelBrier: number | null;
    marketBrier: number | null;
    modelLogLoss: number | null;
    marketLogLoss: number | null;
  }>,
  minSampleTarget = 300,
): GoNoGoEvaluation {
  const n = settled.length;
  const scored = settled.filter(
    (t) => t.modelBrier !== null && t.marketBrier !== null && t.modelLogLoss !== null && t.marketLogLoss !== null,
  );
  const staked = settled.reduce((s, t) => s + t.cost, 0);
  const pnl = settled.reduce((s, t) => s + (t.pnl ?? 0), 0);
  const roi = staked > 0 ? pnl / staked : null;

  if (scored.length === 0) {
    return {
      settledCount: n,
      minSampleTarget,
      avgModelBrier: null,
      avgMarketBrier: null,
      brierSkillVsMarket: null,
      avgModelLogLoss: null,
      avgMarketLogLoss: null,
      logLossGainVsMarket: null,
      roi,
      verdict: 'insufficient_sample',
    };
  }

  const avgModelBrier = scored.reduce((s, t) => s + t.modelBrier!, 0) / scored.length;
  const avgMarketBrier = scored.reduce((s, t) => s + t.marketBrier!, 0) / scored.length;
  const avgModelLogLoss = scored.reduce((s, t) => s + t.modelLogLoss!, 0) / scored.length;
  const avgMarketLogLoss = scored.reduce((s, t) => s + t.marketLogLoss!, 0) / scored.length;
  const brierSkillVsMarket = avgMarketBrier > 0 ? 1 - avgModelBrier / avgMarketBrier : 0;
  const logLossGainVsMarket = avgMarketLogLoss - avgModelLogLoss;

  let verdict: GoNoGoEvaluation['verdict'] = 'insufficient_sample';
  if (n >= minSampleTarget) {
    verdict = avgModelBrier < avgMarketBrier && avgModelLogLoss < avgMarketLogLoss && (roi ?? -1) >= 0.025 ? 'go' : 'no_go';
  }

  return {
    settledCount: n,
    minSampleTarget,
    avgModelBrier,
    avgMarketBrier,
    brierSkillVsMarket,
    avgModelLogLoss,
    avgMarketLogLoss,
    logLossGainVsMarket,
    roi,
    verdict,
  };
}
