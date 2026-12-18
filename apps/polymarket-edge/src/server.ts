import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import type { AppConfig } from './config.js';
import { breakdown, summarizeStrategy, toBetRows, type BetLike, type BreakdownRow, type StrategySummary } from './dashboard.js';
import type { RefreshTier } from './budget.js';
import { EXTRA_LEAGUES, LEAGUES, MINOR_LEAGUES } from './leagues.js';
import type { Logger } from './logger.js';
import type { OddsBudgetReport, Scanner } from './scanner.js';
import { isEnabled, isMinorStrategy, MINOR_STRATEGIES, STRATEGIES } from './strategies/common.js';
import type { AnyStrategyId, MakerOrderRecord, StrategyStore } from './store/strategyTypes.js';
import type { SignalRecord, Store, TradeRecord } from './store/types.js';
import { buildWeatherState, renderWeatherSection, type WeatherDashboardState } from './weather/dashboard.js';
import type { WeatherRunner } from './weather/runner.js';
import type { WeatherStore } from './weather/store.js';

export function escapeHtml(s: unknown): string {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}

const usd = (x: number | null) => (x === null ? '-' : `$${x.toFixed(2)}`);
const pct = (x: number) => `${(x * 100).toFixed(2)}%`;

export interface MinorLeaguesDashboardState {
  enabled: boolean;
  leagues: string[];
  startingBankroll: number;
  maxStakeUsd: number;
  minStakeUsd: number;
  maxSlippage: number;
  strategies: StrategySummary[];
}

export interface DashboardState {
  generatedAt: string;
  paperOnly: true;
  persistence: Store['kind'];
  startingBankroll: number;
  cash: number;
  openExposure: number;
  equity: number;
  realizedPnl: number;
  openTrades: TradeRecord[];
  settledTrades: TradeRecord[];
  signals: SignalRecord[];
  lastCycle: Scanner['lastReport'];
  /** Original taker first, then each extra strategy (and minor-league strategies when active). */
  strategies: StrategySummary[];
  /** Minor-league $3,000 h2h-only experiment summary. */
  minorLeagues: MinorLeaguesDashboardState;
  /** Every strategy's bets with their closing line value, newest first. */
  bets: BetLike[];
  makerOrders: MakerOrderRecord[];
  budget: (OddsBudgetReport & { monthlyBudget: number; reserve: number; refreshTiers: RefreshTier[] }) | null;
  /** Results per strategy and market type / league, across every bet (not just the latest 100). */
  byMarketType: BreakdownRow[];
  byLeague: BreakdownRow[];
  /** Isolated daily highest-temperature paper-trading experiment ($5,000 bankroll, $0/mo free data). */
  weather: WeatherDashboardState;
}

const legacyBet = (t: TradeRecord, leagues: ReadonlyMap<string, string>): BetLike => ({ ...t, strategy: 'pm_taker', marketType: 'moneyline', league: leagues.get(t.id) ?? null });

export async function buildState(
  store: Store,
  scanner: Scanner,
  config: AppConfig,
  strategyStore?: StrategyStore,
  weatherStore?: WeatherStore,
  weatherRunner?: WeatherRunner,
): Promise<DashboardState> {
  const [cash, trades, signals] = await Promise.all([store.getCash(), store.listTrades({ limit: 500 }), store.recentSignals(50)]);
  const openTrades = trades.filter((t) => t.status === 'open');
  const settledTrades = trades.filter((t) => t.status === 'settled');
  const openExposure = openTrades.reduce((s, t) => s + t.cost, 0);
  const leagues = strategyStore ? await strategyStore.legacyTradeLeagues() : new Map<string, string>();
  const legacyBets = trades.map((t) => legacyBet(t, leagues));
  const summaries = [
    summarizeStrategy({ strategy: 'pm_taker', enabled: config.strategy.paperTradingEnabled, startingBankroll: config.risk.startingBankroll, cash, bets: legacyBets, restingOrders: [] }),
  ];
  let extBets: BetLike[] = [];
  let makerOrders: MakerOrderRecord[] = [];
  const minorSummaries: StrategySummary[] = [];
  if (strategyStore) {
    const [extTrades, orders] = await Promise.all([strategyStore.listStrategyTrades(), strategyStore.listMakerOrders({ status: 'open' })]);
    extBets = extTrades;
    makerOrders = orders;
    for (const strategy of STRATEGIES) {
      summaries.push(
        summarizeStrategy({
          strategy,
          enabled: isEnabled(config, strategy),
          startingBankroll: config.strategies.startingBankroll,
          cash: await strategyStore.getStrategyCash(strategy),
          bets: extTrades.filter((t) => t.strategy === strategy),
          restingOrders: orders.filter((o) => o.strategy === strategy),
        }),
      );
    }
    const hasMinorData = extTrades.some((t) => isMinorStrategy(t.strategy)) || orders.some((o) => isMinorStrategy(o.strategy));
    if (config.minor.enabled || hasMinorData) {
      for (const strategy of MINOR_STRATEGIES) {
        const s = summarizeStrategy({
          strategy,
          enabled: isEnabled(config, strategy),
          startingBankroll: config.minor.startingBankroll,
          cash: await strategyStore.getStrategyCash(strategy),
          bets: extTrades.filter((t) => t.strategy === strategy),
          restingOrders: orders.filter((o) => o.strategy === strategy),
        });
        minorSummaries.push(s);
        summaries.push(s);
      }
    }
  }
  const b = scanner.lastReport?.oddsBudget ?? null;
  return {
    generatedAt: new Date().toISOString(),
    paperOnly: true,
    persistence: store.kind,
    startingBankroll: config.risk.startingBankroll,
    cash,
    openExposure,
    equity: cash + openExposure,
    realizedPnl: settledTrades.reduce((s, t) => s + (t.pnl ?? 0), 0),
    openTrades,
    settledTrades: settledTrades.slice(0, 50),
    signals,
    lastCycle: scanner.lastReport,
    strategies: summaries,
    minorLeagues: {
      enabled: config.minor.enabled,
      leagues: config.minor.leagues.map((l) => l.key),
      startingBankroll: config.minor.startingBankroll,
      maxStakeUsd: config.minor.maxStakeUsd,
      minStakeUsd: config.minor.minStakeUsd,
      maxSlippage: config.minor.maxSlippage,
      strategies: minorSummaries,
    },
    bets: toBetRows(legacyBets, extBets, 100),
    makerOrders,
    budget: b ? { ...b, monthlyBudget: config.odds.monthlyBudget, reserve: config.odds.reserve, refreshTiers: config.odds.refreshTiers } : null,
    byMarketType: breakdown([...legacyBets, ...extBets], 'marketType'),
    byLeague: breakdown([...legacyBets, ...extBets], 'league'),
    weather: await buildWeatherState(config.weather, weatherStore, weatherRunner?.lastCounters ?? null),
  };
}

const ODDS_MODE_ES: Record<string, string> = {
  enabled: 'activas',
  missing_key: 'SIN CLAVE (solo Polymarket, no se generan señales)',
  invalid_key: 'CLAVE RECHAZADA por The Odds API',
  budget_exhausted: 'presupuesto mensual agotado (se reanuda el día 1 del mes)',
  budget_paced: 'en pausa por ritmo de gasto: se reparten los créditos por el mes y se reanuda sola en unas horas',
};

const STRATEGY_ES: Record<AnyStrategyId, string> = {
  pm_taker: 'Polymarket tomador (original)',
  pm_taker_plus: 'Polymarket tomador ampliado (hándicaps, totales y más ligas)',
  pm_maker: 'Polymarket creador (órdenes límite)',
  kalshi_taker: 'Kalshi tomador',
  kalshi_maker: 'Kalshi creador (órdenes límite)',
  minor_pm_taker: 'Ligas menores · Polymarket tomador (tope libro ≤1¢)',
  minor_pm_maker: 'Ligas menores · Polymarket creador (cola realista)',
  minor_kalshi_taker: 'Ligas menores · Kalshi tomador (tope libro ≤1¢)',
  minor_kalshi_maker: 'Ligas menores · Kalshi creador (cola realista)',
};

const MARKET_ES: Record<string, string> = { moneyline: 'ganador', spreads: 'hándicap', totals: 'total (más/menos)' };
const LEAGUE_NAMES: Record<string, string> = Object.fromEntries([...Object.values(LEAGUES), ...Object.values(EXTRA_LEAGUES), ...Object.values(MINOR_LEAGUES)].map((l) => [l.key, l.name]));
const leagueName = (key: string | null | undefined) => (key ? (LEAGUE_NAMES[key] ?? key) : '?');

const signedPct = (x: number | null | undefined) => (x == null ? '-' : `${x >= 0 ? '+' : ''}${(x * 100).toFixed(2)}%`);
const when = (iso: string) => escapeHtml(iso.slice(0, 16).replace('T', ' '));

const BET_HEAD =
  '<tr><th>Fecha</th><th>Estrategia</th><th>Liga / tipo</th><th>Mercado</th><th>Selección</th><th>Precio</th><th>Coste</th><th>EV entrada</th><th>Prob. al cierre</th><th>CLV</th><th>PnL</th></tr>';

function betRows(bets: BetLike[], settled: boolean): string {
  if (bets.length === 0) return `<tr><td colspan="11">Ninguna todavía</td></tr>`;
  return bets
    .map(
      (t) => `<tr><td>${when(t.createdAt)}</td><td>${escapeHtml(STRATEGY_ES[t.strategy])}</td><td>${escapeHtml(`${leagueName(t.league)} · ${MARKET_ES[t.marketType ?? 'moneyline']}`)}</td><td>${escapeHtml(t.question)}</td><td>${escapeHtml(t.selection)}</td>
<td>${t.avgPrice.toFixed(3)}</td><td>${usd(t.cost)}</td><td>${pct(t.evAtEntry)}</td><td>${t.closingFairProb == null ? '-' : pct(t.closingFairProb)}</td><td>${signedPct(t.clv)}</td><td>${settled ? usd(t.pnl) : '-'}</td></tr>`,
    )
    .join('');
}

function strategyRows(rows: StrategySummary[]): string {
  return rows
    .map(
      (r) => `<tr><td>${escapeHtml(STRATEGY_ES[r.strategy])}</td><td>${r.enabled ? 'sí' : 'no'}</td><td>${usd(r.cash)}</td><td>${usd(r.openExposure)}</td><td>${usd(r.resting)}</td>
<td>${usd(r.equity)}</td><td>${r.wins} / ${r.losses}</td><td>${usd(r.staked)}</td><td>${usd(r.pnl)}</td><td>${signedPct(r.roi)}</td><td>${signedPct(r.avgClv)} (${r.clvCount})</td></tr>`,
    )
    .join('');
}

function breakdownRows(rows: BreakdownRow[], label: (group: string) => string): string {
  if (rows.length === 0) return `<tr><td colspan="9">Ninguna apuesta todavía</td></tr>`;
  return rows
    .map(
      (r) => `<tr><td>${escapeHtml(STRATEGY_ES[r.strategy])}</td><td>${escapeHtml(label(r.group))}</td><td>${r.open}</td><td>${r.settled}</td><td>${r.wins}</td>
<td>${usd(r.staked)}</td><td>${usd(r.pnl)}</td><td>${signedPct(r.roi)}</td><td>${signedPct(r.avgClv)} (${r.clvCount})</td></tr>`,
    )
    .join('');
}

const BREAKDOWN_HEAD = (what: string) =>
  `<tr><th>Estrategia</th><th>${what}</th><th>Abiertas</th><th>Cerradas</th><th>Ganadas</th><th>Apostado (cerradas)</th><th>PnL</th><th>Rendimiento</th><th>CLV medio (n)</th></tr>`;

function minorLeaguesSection(m: MinorLeaguesDashboardState): string {
  if (!m.enabled && m.strategies.length === 0) return '';
  const leaguesLabel = m.leagues.length > 0 ? m.leagues.map(leagueName).join(', ') : 'ninguna';
  const slipCents = (m.maxSlippage * 100).toFixed(0);
  return `<h2>Experimento ligas menores (solo h2h)</h2>
<small>Banca inicial independiente de ${usd(m.startingBankroll)} por estrategia | Tope por apuesta: ${usd(m.maxStakeUsd)} o profundidad real ≤${slipCents}¢ (mín. ${usd(m.minStakeUsd)}) | Creadores con cola realista (solo llenan al cruzar por debajo del límite o agotar la cola visible + tamaño). Ligas: ${escapeHtml(leaguesLabel)}.</small>
<table><tr><th>Estrategia</th><th>Activa</th><th>Efectivo</th><th>En juego</th><th>Reservado en órdenes</th><th>Patrimonio</th><th>Ganadas / perdidas</th><th>Apostado (cerradas)</th><th>PnL</th><th>Rendimiento</th><th>CLV medio (n)</th></tr>${strategyRows(m.strategies)}</table>`;
}

function orderRows(orders: MakerOrderRecord[]): string {
  if (orders.length === 0) return `<tr><td colspan="8">Ninguna abierta</td></tr>`;
  return orders
    .map(
      (o) => `<tr><td>${when(o.placedAt)}</td><td>${escapeHtml(STRATEGY_ES[o.strategy])}</td><td>${escapeHtml(o.question)}</td><td>${escapeHtml(o.selection)}</td>
<td>${o.limitPrice.toFixed(3)}</td><td>${o.filledShares} / ${o.sizeShares}${o.fillMode === 'queue' ? ` (cola ${o.queueConsumedShares}/${o.queueAheadShares})` : ''}</td><td>${pct(o.fairProb)}</td><td>${when(o.startTime)}</td></tr>`,
    )
    .join('');
}

function budgetLine(b: DashboardState['budget']): string {
  if (!b) return '';
  const tiers = b.refreshTiers.length
    ? ` | Cerca del inicio: ${b.refreshTiers.map((t) => `cada ${t.everyMin} min a menos de ${t.withinMin} min`).join(', ')}`
    : '';
  return `<p>Créditos The Odds API (${b.monthlyBudget} al mes): ${b.usedThisMonth} de ${b.monthlyBudget} usados este mes |
Restantes según la API: ${b.apiRemaining ?? '-'} | Disponibles ahora: ${b.available} (reserva ${b.reserve}) | Refresco cada ${b.refreshHours} h${escapeHtml(tiers)}</p>`;
}

function signalRows(signals: SignalRecord[]): string {
  if (signals.length === 0) return `<tr><td colspan="7">Ninguna todavía</td></tr>`;
  return signals
    .map(
      (s) => `<tr><td>${escapeHtml(s.createdAt.slice(0, 16).replace('T', ' '))}</td><td>${escapeHtml(s.question)}</td><td>${escapeHtml(s.selection)}</td>
<td>${pct(s.fairProb)}</td><td>${s.bestAsk.toFixed(3)}</td><td>${pct(s.ev)}</td><td>${escapeHtml(s.status)}${s.reason ? ` - ${escapeHtml(s.reason)}` : ''}</td></tr>`,
    )
    .join('');
}

export function renderDashboard(s: DashboardState): string {
  const c = s.lastCycle;
  const roi = (s.equity - s.startingBankroll) / s.startingBankroll;
  return `<!doctype html><html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="refresh" content="60"><title>Polymarket Edge (simulación)</title>
<style>body{font-family:system-ui,sans-serif;margin:24px;background:#0f172a;color:#e2e8f0}h1{margin:0 0 4px}small{color:#94a3b8}
.cards{display:flex;gap:12px;flex-wrap:wrap;margin:16px 0}.card{background:#1e293b;padding:12px 16px;border-radius:8px;min-width:150px}
.card b{display:block;font-size:22px}table{width:100%;border-collapse:collapse;margin:8px 0 24px;font-size:13px}
th,td{padding:6px 8px;border-bottom:1px solid #334155;text-align:left}th{color:#94a3b8}.warn{background:#7c2d12;padding:8px 12px;border-radius:6px}</style></head>
<body><h1>Polymarket Edge</h1><small>Simulación (paper trading). Ningún dinero real. Ninguna orden se envía a Polymarket.</small>
${s.persistence === 'memory' ? '<p class="warn">Sin base de datos: falta SUPABASE_SECRET_KEY. Los datos se pierden al reiniciar.</p>' : ''}
<h2>Estrategia original (Polymarket tomador)</h2>
<div class="cards">
<div class="card">Banca inicial<b>${usd(s.startingBankroll)}</b></div>
<div class="card">Efectivo<b>${usd(s.cash)}</b></div>
<div class="card">En juego<b>${usd(s.openExposure)}</b></div>
<div class="card">Patrimonio<b>${usd(s.equity)}</b></div>
<div class="card">Resultado cerrado<b>${usd(s.realizedPnl)}</b></div>
<div class="card">Rentabilidad<b>${pct(roi)}</b></div>
</div>
<p>Último ciclo: ${c ? escapeHtml(c.finishedAt.slice(0, 19).replace('T', ' ')) + ' UTC' : 'pendiente'} |
Cuotas Pinnacle: ${escapeHtml(ODDS_MODE_ES[c?.oddsMode ?? ''] ?? '-')} |
Partidos vistos: ${c ? Object.values(c.gamesByLeague).reduce((a, b) => a + b, 0) : 0} |
Emparejados: ${c?.matched ?? 0} | Errores: ${c?.errors.length ?? 0}</p>
${budgetLine(s.budget)}
<h2>Comparativa de estrategias</h2>
<small>Cada estrategia tiene su propia banca virtual. CLV = probabilidad justa de Pinnacle al cierre / precio pagado - 1: si es positivo de forma sostenida, la ventaja es real.</small>
<table><tr><th>Estrategia</th><th>Activa</th><th>Efectivo</th><th>En juego</th><th>Reservado en órdenes</th><th>Patrimonio</th><th>Ganadas / perdidas</th><th>Apostado (cerradas)</th><th>PnL</th><th>Rendimiento</th><th>CLV medio (n)</th></tr>${strategyRows(s.strategies.filter((r) => r.strategy === 'pm_taker' || !isMinorStrategy(r.strategy)))}</table>
${minorLeaguesSection(s.minorLeagues)}
${renderWeatherSection(s.weather, escapeHtml)}
<h2>Resultados por tipo de mercado</h2><small>Ganador = moneyline; hándicap = spread; total = más/menos puntos o goles.</small>
<table>${BREAKDOWN_HEAD('Tipo de mercado')}${breakdownRows(s.byMarketType, (g) => MARKET_ES[g] ?? g)}</table>
<h2>Resultados por liga</h2><table>${BREAKDOWN_HEAD('Liga')}${breakdownRows(s.byLeague, leagueName)}</table>
<h2>Apuestas simuladas abiertas</h2><table>${BET_HEAD}${betRows(s.bets.filter((b) => b.status === 'open'), false)}</table>
<h2>Apuestas simuladas cerradas</h2><table>${BET_HEAD}${betRows(s.bets.filter((b) => b.status === 'settled'), true)}</table>
<h2>Órdenes límite simuladas (abiertas)</h2><small>Nunca se envían: solo se dan por llenadas si una operación pública se imprime a nuestro precio o mejor.</small>
<table><tr><th>Colocada</th><th>Estrategia</th><th>Mercado</th><th>Selección</th><th>Límite</th><th>Llenado / tamaño</th><th>Prob. justa</th><th>Empieza</th></tr>${orderRows(s.makerOrders)}</table>
<h2>Últimas señales +EV</h2><table><tr><th>Fecha</th><th>Mercado</th><th>Selección</th><th>Prob. justa</th><th>Ask</th><th>EV</th><th>Estado</th></tr>${signalRows(s.signals)}</table>
</body></html>`;
}

function authorized(req: IncomingMessage, password: string | undefined): boolean {
  if (!password) return true;
  const header = req.headers.authorization ?? '';
  if (!header.startsWith('Basic ')) return false;
  const decoded = Buffer.from(header.slice(6), 'base64').toString('utf8');
  const given = Buffer.from(decoded.slice(decoded.indexOf(':') + 1));
  const expected = Buffer.from(password);
  return given.length === expected.length && timingSafeEqual(given, expected);
}

export function startServer(
  config: AppConfig,
  store: Store,
  scanner: Scanner,
  logger: Logger,
  strategyStore?: StrategyStore,
  weatherStore?: WeatherStore,
  weatherRunner?: WeatherRunner,
): Server {
  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    res.setHeader('x-content-type-options', 'nosniff');
    res.setHeader('content-security-policy', "default-src 'none'; style-src 'unsafe-inline'");
    if (url.pathname === '/healthz') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true, lastCycle: scanner.lastReport?.finishedAt ?? null }));
      return;
    }
    if (req.method !== 'GET') {
      res.writeHead(405).end();
      return;
    }
    if (!authorized(req, config.dashboardPassword)) {
      res.writeHead(401, { 'www-authenticate': 'Basic realm="polymarket-edge"' }).end();
      return;
    }
    try {
      if (url.pathname === '/api/state') {
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(await buildState(store, scanner, config, strategyStore, weatherStore, weatherRunner)));
      } else if (url.pathname === '/') {
        res
          .writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
          .end(renderDashboard(await buildState(store, scanner, config, strategyStore, weatherStore, weatherRunner)));
      } else {
        res.writeHead(404).end();
      }
    } catch (err) {
      logger.error('dashboard error', { error: err instanceof Error ? err.message : String(err) });
      res.writeHead(500).end('error');
    }
  });
  server.listen(config.port, () => logger.info('dashboard listening', { port: config.port }));
  return server;
}
