import { evaluateGoNoGo, type GoNoGoEvaluation } from './scoring.js';
import type { WeatherConfig, WeatherCycleCounters } from './runner.js';
import {
  WEATHER_STRATEGIES,
  type WeatherMakerOrderRecord,
  type WeatherSignalRecord,
  type WeatherStore,
  type WeatherStrategyId,
  type WeatherTradeRecord,
} from './store.js';

export interface WeatherStrategySummary {
  strategy: WeatherStrategyId;
  enabled: boolean;
  startingBankroll: number;
  cash: number;
  openExposure: number;
  resting: number;
  equity: number;
  openCount: number;
  settledCount: number;
  wins: number;
  losses: number;
  staked: number;
  pnl: number;
  roi: number | null;
  estimatedRebatesUsd: number;
  goNoGo: GoNoGoEvaluation;
}

export interface WeatherDashboardState {
  enabled: boolean;
  stations: string[];
  startingBankroll: number;
  maxStakeUsd: number;
  minStakeUsd: number;
  maxRegionalExposureUsd: number;
  maxSlippage: number;
  minEdge: number;
  leadWindowHours: [number, number];
  lastCycle: WeatherCycleCounters | null;
  strategies: WeatherStrategySummary[];
  openTrades: WeatherTradeRecord[];
  settledTrades: WeatherTradeRecord[];
  makerOrders: WeatherMakerOrderRecord[];
  recentSignals: WeatherSignalRecord[];
}

export function summarizeWeatherStrategy(args: {
  strategy: WeatherStrategyId;
  enabled: boolean;
  startingBankroll: number;
  cash: number;
  trades: readonly WeatherTradeRecord[];
  restingOrders: readonly WeatherMakerOrderRecord[];
}): WeatherStrategySummary {
  const open = args.trades.filter((t) => t.status === 'open');
  const settled = args.trades.filter((t) => t.status === 'settled');
  const openExposure = open.reduce((s, t) => s + t.cost, 0);
  const resting = args.restingOrders.reduce((s, o) => s + Math.max(0, o.sizeShares - o.filledShares) * o.limitPrice, 0);
  const staked = settled.reduce((s, t) => s + t.cost, 0);
  const pnl = settled.reduce((s, t) => s + (t.pnl ?? 0), 0);
  const wins = settled.filter((t) => (t.pnl ?? 0) > 0).length;
  const losses = settled.filter((t) => (t.pnl ?? 0) <= 0).length;
  const estimatedRebatesUsd = args.trades.reduce((s, t) => s + t.estimatedRebateUsd, 0);

  return {
    strategy: args.strategy,
    enabled: args.enabled,
    startingBankroll: args.startingBankroll,
    cash: args.cash,
    openExposure,
    resting,
    equity: args.cash + openExposure,
    openCount: open.length,
    settledCount: settled.length,
    wins,
    losses,
    staked,
    pnl,
    roi: staked > 0 ? pnl / staked : null,
    estimatedRebatesUsd,
    goNoGo: evaluateGoNoGo(settled),
  };
}

export async function buildWeatherState(
  config: WeatherConfig,
  store?: WeatherStore,
  lastCycle: WeatherCycleCounters | null = null,
): Promise<WeatherDashboardState> {
  if (!store) {
    return {
      enabled: config.enabled,
      stations: config.stations.map((s) => `${s.city} (${s.icao})`),
      startingBankroll: config.startingBankroll,
      maxStakeUsd: config.maxStakeUsd,
      minStakeUsd: config.minStakeUsd,
      maxRegionalExposureUsd: config.maxRegionalExposureUsd,
      maxSlippage: config.maxSlippage,
      minEdge: config.minEdge,
      leadWindowHours: [config.minLeadHours, config.maxLeadHours],
      lastCycle,
      strategies: [],
      openTrades: [],
      settledTrades: [],
      makerOrders: [],
      recentSignals: [],
    };
  }

  const [allTrades, openOrders, recentSignals] = await Promise.all([
    store.listTrades({ limit: 5000 }),
    store.listMakerOrders({ status: 'open', limit: 200 }),
    store.recentSignals(30),
  ]);

  const strategies: WeatherStrategySummary[] = [];
  if (config.enabled || allTrades.length > 0 || openOrders.length > 0) {
    for (const strategy of WEATHER_STRATEGIES) {
      const enabled = config.enabled && (strategy === 'weather_pm_taker' ? config.takerEnabled : config.makerEnabled);
      strategies.push(
        summarizeWeatherStrategy({
          strategy,
          enabled,
          startingBankroll: config.startingBankroll,
          cash: await store.getCash(strategy),
          trades: allTrades.filter((t) => t.strategy === strategy),
          restingOrders: strategy === 'weather_pm_maker' ? openOrders : [],
        }),
      );
    }
  }

  return {
    enabled: config.enabled,
    stations: config.stations.map((s) => `${s.city} (${s.icao})`),
    startingBankroll: config.startingBankroll,
    maxStakeUsd: config.maxStakeUsd,
    minStakeUsd: config.minStakeUsd,
    maxRegionalExposureUsd: config.maxRegionalExposureUsd,
    maxSlippage: config.maxSlippage,
    minEdge: config.minEdge,
    leadWindowHours: [config.minLeadHours, config.maxLeadHours],
    lastCycle,
    strategies,
    openTrades: allTrades.filter((t) => t.status === 'open').slice(0, 50),
    settledTrades: allTrades.filter((t) => t.status === 'settled').slice(0, 50),
    makerOrders: openOrders.slice(0, 50),
    recentSignals,
  };
}

const WEATHER_STRATEGY_ES: Record<WeatherStrategyId, string> = {
  weather_pm_taker: 'Clima · Polymarket tomador (tarifa 0,50 %, libro ≤1¢)',
  weather_pm_maker: 'Clima · Polymarket creador (0 % + cola realista)',
};

const VERDICT_ES: Record<GoNoGoEvaluation['verdict'], string> = {
  insufficient_sample: 'En recogida (<300)',
  go: 'LUZ VERDE',
  no_go: 'LUZ ROJA',
};

const usd = (x: number | null) => (x === null ? '-' : `$${x.toFixed(2)}`);
const signedPct = (x: number | null | undefined) => (x == null ? '-' : `${x >= 0 ? '+' : ''}${(x * 100).toFixed(2)}%`);
const num4 = (x: number | null | undefined) => (x == null ? '-' : x.toFixed(4));

export function renderWeatherSection(w: WeatherDashboardState, escapeHtml: (s: unknown) => string): string {
  if (!w.enabled && w.strategies.length === 0) {
    return `<h2>Experimento clima diario</h2>
<small>Desactivado (WEATHER_ENABLED=false). Banca virtual prevista: ${usd(w.startingBankroll)} por estrategia | 0 $/mes en datos (Open-Meteo Ensemble + NOAA/NWS + AviationWeather METAR rutinario sin SPECI) | Estaciones calibradas fuera de muestra: ${w.stations.length}.</small>`;
  }

  const rows = w.strategies
    .map(
      (r) => `<tr><td>${escapeHtml(WEATHER_STRATEGY_ES[r.strategy])}</td><td>${r.enabled ? 'sí' : 'no'}</td><td>${usd(r.cash)}</td><td>${usd(r.openExposure)}</td><td>${usd(r.resting)}</td><td>${usd(r.equity)}</td><td>${r.wins} / ${r.losses}</td><td>${usd(r.pnl)}</td><td>${signedPct(r.roi)}</td><td>${usd(r.estimatedRebatesUsd)}</td><td>${num4(r.goNoGo.avgModelBrier)} / ${num4(r.goNoGo.avgMarketBrier)}</td><td>${num4(r.goNoGo.avgModelLogLoss)} / ${num4(r.goNoGo.avgMarketLogLoss)}</td><td>${escapeHtml(VERDICT_ES[r.goNoGo.verdict])} (${r.goNoGo.settledCount}/${r.goNoGo.minSampleTarget})</td></tr>`,
    )
    .join('');

  const tradeRows = [...w.openTrades, ...w.settledTrades].slice(0, 25);
  const tradesHtml =
    tradeRows.length === 0
      ? '<tr><td colspan="10">Ninguna apuesta de clima todavía</td></tr>'
      : tradeRows
          .map(
            (t) =>
              `<tr><td>${escapeHtml(t.targetDate)}</td><td>${escapeHtml(WEATHER_STRATEGY_ES[t.strategy])}</td><td>${escapeHtml(t.stationKey)} (${escapeHtml(t.region)})</td><td>${escapeHtml(t.bucketLabel)}</td><td>${(t.modelProb * 100).toFixed(1)}%</td><td>${t.avgPrice.toFixed(3)}</td><td>${usd(t.cost)}</td><td>${t.observedSettlementValue === null ? '-' : String(t.observedSettlementValue)}</td><td>${t.status === 'settled' ? usd(t.pnl) : 'abierta'}</td><td>${t.modelBrier === null ? '-' : `${t.modelBrier.toFixed(3)} / ${t.marketBrier?.toFixed(3) ?? '-'}`}</td></tr>`,
          )
          .join('');

  return `<h2>Experimento clima diario</h2>
<small>Aislado de deportes (0 llamadas a The Odds API, fuentes gratuitas 0 $/mes). Banca virtual: ${usd(w.startingBankroll)} por estrategia | Tope por tramo: ${usd(w.maxStakeUsd)} (mín. ${usd(w.minStakeUsd)}, profundidad ≤${(w.maxSlippage * 100).toFixed(0)}¢) | Tope correlación regional/día: ${usd(w.maxRegionalExposureUsd)} | Ventana: ${w.leadWindowHours[0]}–${w.leadWindowHours[1]} h previas | Ventaja mín.: ${(w.minEdge * 100).toFixed(1)} pp | Estaciones activas (${w.stations.length}): ${escapeHtml(w.stations.join(', '))}.</small>
<table><tr><th>Estrategia clima</th><th>Activa</th><th>Efectivo</th><th>En juego</th><th>Reservado</th><th>Patrimonio</th><th>Gan. / perd.</th><th>PnL</th><th>Rendimiento</th><th>Reembolso est. (25 %)</th><th>Brier mod. / mkt</th><th>LogLoss mod. / mkt</th><th>Veredicto 6 sem.</th></tr>${rows}</table>
<h3>Últimas apuestas de clima diario</h3>
<table><tr><th>Fecha objetivo</th><th>Estrategia</th><th>Estación (región)</th><th>Tramo</th><th>Prob. modelo</th><th>Precio</th><th>Coste</th><th>METAR obs.</th><th>PnL</th><th>Brier mod. / mkt</th></tr>${tradesHtml}</table>`;
}
