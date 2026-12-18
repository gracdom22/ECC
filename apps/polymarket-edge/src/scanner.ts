import { closingSportsDue, effectiveRefreshHours, oddsBudget, pickSportsToFetch, quotaForMonth, type BudgetState, type SportDemand } from './budget.js';
import type { fetchBook } from './clients/clob.js';
import type { fetchMarket, fetchSeriesEvents } from './clients/gamma.js';
import { HttpError } from './clients/http.js';
import type { fetchSharpOdds, OddsMarketKey } from './clients/oddsApi.js';
import type { AppConfig } from './config.js';
import { applyOpen, buildRiskState, checkRisk, type RiskState } from './engine/risk.js';
import { SCREEN_EV, selectionLabel } from './engine/screen.js';
import { computeSettlement } from './engine/settle.js';
import { fairBookFor, gateQuote, planTrade, quoteFromBook, tokenFairProb, type Quote } from './engine/signals.js';
import type { League } from './leagues.js';
import type { Logger } from './logger.js';
import { computeEdge } from './math/edge.js';
import { matchGames, type GameMatch } from './matching/match.js';
import { parsePolymarketLines } from './polymarket/lines.js';
import { parseGame, toPmMarket } from './polymarket/parse.js';
import type { Store } from './store/types.js';
import type { MatchedGame, StrategyCounters } from './strategies/common.js';
import type { StrategyRunner } from './strategies/runner.js';
import type { OddsEvent, PmGame, PmToken } from './types.js';

export interface ScannerApi {
  fetchSeriesEvents: typeof fetchSeriesEvents;
  fetchBook: typeof fetchBook;
  fetchSharpOdds: typeof fetchSharpOdds;
  fetchMarket: typeof fetchMarket;
}

export interface ScannerDeps {
  config: AppConfig;
  store: Store;
  logger: Logger;
  api: ScannerApi;
  now?: () => Date;
  /** Extra strategies on their own bankrolls; the original taker behaves identically with or without them. */
  strategies?: StrategyRunner;
}

export type OddsMode = 'enabled' | 'missing_key' | 'invalid_key' | 'budget_exhausted' | 'budget_paced';

export interface OddsBudgetReport {
  usedThisMonth: number;
  apiRemaining: number | null;
  available: number;
  pool: number;
  state: BudgetState;
  refreshHours: number;
}

export interface CycleReport {
  startedAt: string;
  finishedAt: string;
  persistence: Store['kind'];
  oddsMode: OddsMode;
  gamesByLeague: Record<string, number>;
  oddsFetched: string[];
  oddsCreditsAvailable: number | null;
  oddsBudget: OddsBudgetReport | null;
  /** Sports fetched shortly before kickoff to record a closing line for open bets. */
  closingFetched: string[];
  matched: number;
  unmatched: number;
  signals: number;
  trades: number;
  settled: number;
  strategies: StrategyCounters | null;
  errors: string[];
}

export { selectionLabel };

function monthStart(now: Date): string {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString();
}

export class Scanner {
  private readonly now: () => Date;
  private oddsKeyRejected = false;
  lastReport: CycleReport | null = null;

  constructor(private readonly deps: ScannerDeps) {
    this.now = deps.now ?? (() => new Date());
  }

  async init(): Promise<void> {
    await this.deps.store.ensureBankroll(this.deps.config.risk.startingBankroll);
    await this.deps.strategies?.init();
  }

  async runCycle(): Promise<CycleReport> {
    const { config, logger } = this.deps;
    const report: CycleReport = {
      startedAt: this.now().toISOString(),
      finishedAt: '',
      persistence: this.deps.store.kind,
      oddsMode: !config.odds.apiKey ? 'missing_key' : this.oddsKeyRejected ? 'invalid_key' : 'enabled',
      gamesByLeague: {},
      oddsFetched: [],
      oddsCreditsAvailable: null,
      oddsBudget: null,
      closingFetched: [],
      matched: 0,
      unmatched: 0,
      signals: 0,
      trades: 0,
      settled: 0,
      strategies: null,
      errors: [],
    };
    const fail = (where: string, err: unknown) => {
      const msg = `${where}: ${err instanceof Error ? err.message : String(err)}`;
      report.errors.push(msg);
      logger.error('cycle step failed', { where, error: msg });
    };

    try {
      report.settled = await this.settleOpenTrades();
    } catch (err) {
      fail('settlement', err);
    }
    await this.deps.strategies?.beforeOdds(fail);

    const gamesByLeague = new Map<string, PmGame[]>();
    for (const league of this.allLeagues()) {
      try {
        const games = await this.loadGames(league, config.leagues.includes(league));
        gamesByLeague.set(league.key, games);
        report.gamesByLeague[league.key] = games.length;
      } catch (err) {
        fail(`polymarket ${league.key}`, err);
      }
    }

    if (report.oddsMode === 'missing_key') {
      logger.warn('ODDS_API_KEY not set: running Polymarket-only (no fair prices, no signals, no new paper trades)');
    } else if (report.oddsMode === 'enabled') {
      try {
        await this.oddsStep(gamesByLeague, report, fail);
      } catch (err) {
        fail('odds', err);
      }
    }
    if (this.deps.strategies) {
      await this.deps.strategies.afterOdds(fail);
      report.strategies = { ...this.deps.strategies.counters };
    }

    report.finishedAt = this.now().toISOString();
    this.lastReport = report;
    logger.info('cycle complete', { ...report, errors: report.errors.length });
    return report;
  }

  /** The original taker's leagues, then extra leagues, then minor leagues (only when enabled). */
  private allLeagues(): League[] {
    if (!this.deps.strategies) return this.deps.config.leagues;
    return [...this.deps.config.leagues, ...this.deps.config.extraLeagues, ...this.deps.config.minor.leagues];
  }

  private isMinorLeague(league: League): boolean {
    return this.deps.config.minor.leagues.some((l) => l.key === league.key);
  }

  /** Extra/minor-league games stay out of the original taker's tables; minor leagues are h2h-only. */
  private async loadGames(league: League, legacy: boolean): Promise<PmGame[]> {
    const { config, store } = this.deps;
    const events = await this.deps.api.fetchSeriesEvents(league.polymarketSeriesId, this.now(), config.polyLookaheadHours);
    const withLines = config.odds.lineMarkets && Boolean(this.deps.strategies) && !this.isMinorLeague(league);
    const games: PmGame[] = [];
    for (const e of events) {
      const parsed = parseGame(e, league);
      if (!parsed) continue;
      const game = withLines ? { ...parsed, lineTokens: parsePolymarketLines(e, parsed) } : parsed;
      if (legacy) await store.upsertGame(game);
      games.push(game);
    }
    return games;
  }

  /** Credits per request: one per market. Minor leagues ALWAYS fetch h2h only (1 credit/call). */
  private oddsMarketsFor(league: League): OddsMarketKey[] {
    if (this.isMinorLeague(league)) return ['h2h'];
    return this.deps.config.odds.lineMarkets && this.deps.strategies ? ['h2h', 'spreads', 'totals'] : ['h2h'];
  }

  async settleOpenTrades(): Promise<number> {
    const open = await this.deps.store.listTrades({ status: 'open' });
    const markets = new Map<string, ReturnType<typeof toPmMarket>>();
    let settled = 0;
    for (const trade of open) {
      if (!markets.has(trade.marketId)) markets.set(trade.marketId, toPmMarket(await this.deps.api.fetchMarket(trade.marketId)));
      const s = computeSettlement(trade, markets.get(trade.marketId)!);
      if (!s) continue;
      await this.deps.store.settleTrade(trade.id, s);
      settled++;
      this.deps.logger.info('paper trade settled', { tradeId: trade.id, selection: trade.selection, payout: s.payout, pnl: s.pnl });
    }
    return settled;
  }

  private async oddsStep(gamesByLeague: Map<string, PmGame[]>, report: CycleReport, fail: (where: string, err: unknown) => void): Promise<void> {
    const { config, store, strategies, logger } = this.deps;
    const now = this.now();
    const [usedThisMonth, quota] = await Promise.all([store.oddsCreditsUsedSince(monthStart(now)), store.lastOddsQuota()]);
    const apiRemaining = quotaForMonth(quota, now);
    const budget = oddsBudget({ now, monthlyBudget: config.odds.monthlyBudget, reserve: config.odds.reserve, burstDays: config.odds.burstDays, usedThisMonth, apiRemaining });
    report.oddsCreditsAvailable = budget.available;

    const horizon = now.getTime() + config.odds.lookaheadHours * 3600_000;
    const earliest = now.getTime() + config.strategy.minMinutesToStart * 60_000;
    const inWindow = (g: PmGame) => {
      const t = Date.parse(g.startTime);
      return t >= earliest && t <= horizon;
    };
    const demand: SportDemand[] = [];
    const upcomingByLeague = new Map<string, PmGame[]>();
    const leagues = this.allLeagues();
    const marketsBySport = new Map<string, OddsMarketKey[]>(leagues.map((l) => [l.oddsSportKey, this.oddsMarketsFor(l)]));
    const costBySport = new Map<string, number>(leagues.map((l) => [l.oddsSportKey, marketsBySport.get(l.oddsSportKey)!.length]));
    const plan = { tiers: config.odds.refreshTiers, costBySport };
    for (const league of leagues) {
      const upcoming = (gamesByLeague.get(league.key) ?? []).filter(inWindow);
      const starts = [...upcoming, ...(strategies?.kalshiGamesFor(league.key).filter(inWindow) ?? [])].map((g) => g.startTime).sort();
      if (starts.length === 0) continue;
      upcomingByLeague.set(league.key, upcoming);
      demand.push({
        sportKey: league.oddsSportKey,
        nextStart: starts[0]!,
        lastFetch: await store.lastOddsFetch(league.oddsSportKey),
        cost: costBySport.get(league.oddsSportKey) ?? 1,
      });
    }
    const totalDemandCost = demand.reduce((s, d) => s + (d.cost ?? 1), 0);
    const avgCost = demand.length > 0 ? totalDemandCost / demand.length : 1;
    const refreshHours = effectiveRefreshHours(config.odds.refreshHours, config.odds.minRefreshHours, budget.available, demand.length, avgCost);
    report.oddsBudget = { usedThisMonth, apiRemaining, available: budget.available, pool: budget.pool, state: budget.state, refreshHours };

    let closing: string[] = [];
    let closingCost = 0;
    if (strategies) {
      const targets = (await strategies.closingTargets()).filter((t) => leagues.some((l) => l.oddsSportKey === t.sportKey));
      const lastFetch = new Map<string, string | null>();
      for (const sport of new Set(targets.map((t) => t.sportKey))) lastFetch.set(sport, await store.lastOddsFetch(sport));
      for (const sport of closingSportsDue(targets, now, config.odds.closingWindowMin, lastFetch)) {
        const c = costBySport.get(sport) ?? 1;
        if (closingCost + c > budget.pool) continue;
        closing.push(sport);
        closingCost += c;
      }
    }
    const toFetch = pickSportsToFetch(demand, now, refreshHours, Math.max(budget.available, closingCost), closing, plan);
    if (demand.length > 0 && budget.state === 'exhausted') report.oddsMode = 'budget_exhausted';
    else if (budget.state === 'paced' && pickSportsToFetch(demand, now, refreshHours, totalDemandCost, [], plan).length > 0) report.oddsMode = 'budget_paced';

    for (const sportKey of toFetch) {
      const league = leagues.find((l) => l.oddsSportKey === sportKey)!;
      const markets = marketsBySport.get(sportKey) ?? ['h2h'];
      const res = await this.fetchOdds(sportKey, new Date(horizon), markets);
      if (res === null) break;
      report.oddsFetched.push(sportKey);
      if (closing.includes(sportKey)) report.closingFetched.push(sportKey);
      const games = upcomingByLeague.get(league.key) ?? [];
      const { matched, snapshotByOddsId } = config.leagues.includes(league) ? await this.evaluateLeague(games, res.events, report) : await this.snapshotOnly(games, res.events);
      await strategies?.onOdds(league, res.events, matched, snapshotByOddsId, fail);
      if (res.remaining !== null && res.remaining <= config.odds.reserve) {
        logger.warn('Odds API quota at the reserve; no more fetches this month', { remaining: res.remaining });
        break;
      }
    }
  }

  private async fetchOdds(sportKey: string, commenceTo: Date, markets: readonly OddsMarketKey[]): Promise<{ events: OddsEvent[]; remaining: number | null } | null> {
    const { config, store, logger } = this.deps;
    const cost = markets.length;
    try {
      const res = await this.deps.api.fetchSharpOdds({
        apiKey: config.odds.apiKey!,
        sportKey,
        region: config.odds.region,
        bookmaker: config.odds.bookmaker,
        commenceTo,
        markets,
      });
      await store.recordApiCall({ provider: 'odds_api', endpoint: sportKey, status: 200, cost: res.quota.last ?? cost, remaining: res.quota.remaining, used: res.quota.used });
      return { events: res.events, remaining: res.quota.remaining };
    } catch (err) {
      const status = err instanceof HttpError ? err.status : 0;
      await store.recordApiCall({ provider: 'odds_api', endpoint: sportKey, status, cost: status === 401 ? 0 : cost, remaining: null, used: null });
      if (status === 401 || status === 403) {
        this.oddsKeyRejected = true;
        logger.error('The Odds API rejected ODDS_API_KEY; odds disabled until restart');
        return null;
      }
      throw err;
    }
  }

  /** Extra leagues: no original-taker evaluation, just the sharp snapshot and the matches the newer strategies need. */
  private async snapshotOnly(games: PmGame[], events: OddsEvent[]): Promise<{ matched: MatchedGame[]; snapshotByOddsId: Map<string, string> }> {
    const { config, store } = this.deps;
    const matches = matchGames(games, events, { timeToleranceMin: config.matchTimeToleranceMin, threshold: 0.75, ambiguityMargin: 0.05 });
    const scoreByOdds = new Map(matches.map((m) => [m.odds.id, m.score]));
    const snapshotByOddsId = new Map<string, string>();
    for (const ev of events) {
      const id = await store.insertOddsSnapshot({
        oddsEventId: ev.id,
        sportKey: ev.sportKey,
        bookmaker: ev.bookmaker,
        commenceTime: ev.commenceTime,
        homeTeam: ev.homeTeam,
        awayTeam: ev.awayTeam,
        outcomes: ev.outcomes,
        fairProbs: null,
        overround: null,
        devigMethod: null,
        bookmakerLastUpdate: ev.bookmakerLastUpdate,
        eventId: null,
        matchScore: scoreByOdds.get(ev.id) ?? null,
      });
      snapshotByOddsId.set(ev.id, id);
    }
    return { matched: matches.map((match) => ({ match, snapshotId: snapshotByOddsId.get(match.odds.id)! })), snapshotByOddsId };
  }

  private async evaluateLeague(games: PmGame[], events: OddsEvent[], report: CycleReport): Promise<{ matched: MatchedGame[]; snapshotByOddsId: Map<string, string> }> {
    const { config, store } = this.deps;
    const matches = matchGames(games, events, {
      timeToleranceMin: config.matchTimeToleranceMin,
      threshold: 0.75,
      ambiguityMargin: 0.05,
    });
    report.matched += matches.length;
    report.unmatched += games.length - matches.length;
    const matchedOddsIds = new Set(matches.map((m) => m.odds.id));
    const snapshotByOddsId = new Map<string, string>();

    for (const ev of events.filter((e) => !matchedOddsIds.has(e.id))) {
      const id = await store.insertOddsSnapshot({
        oddsEventId: ev.id,
        sportKey: ev.sportKey,
        bookmaker: ev.bookmaker,
        commenceTime: ev.commenceTime,
        homeTeam: ev.homeTeam,
        awayTeam: ev.awayTeam,
        outcomes: ev.outcomes,
        fairProbs: null,
        overround: null,
        devigMethod: null,
        bookmakerLastUpdate: ev.bookmakerLastUpdate,
        eventId: null,
        matchScore: null,
      });
      snapshotByOddsId.set(ev.id, id);
    }

    const matched: MatchedGame[] = [];
    let risk = buildRiskState(await store.getCash(), await store.listTrades(), config.risk.startingBankroll, this.now());
    for (const match of matches) {
      const r = await this.evaluateMatch(match, risk, report);
      risk = r.risk;
      snapshotByOddsId.set(match.odds.id, r.snapshotId);
      matched.push({ match, snapshotId: r.snapshotId });
    }
    return { matched, snapshotByOddsId };
  }

  private async evaluateMatch(match: GameMatch, riskIn: RiskState, report: CycleReport): Promise<{ risk: RiskState; snapshotId: string }> {
    const { config, store, api, logger } = this.deps;
    let risk = riskIn;
    const fair = fairBookFor(match, config.strategy.devigMethod);
    const snapshotId = await store.insertOddsSnapshot({
      oddsEventId: match.odds.id,
      sportKey: match.odds.sportKey,
      bookmaker: match.odds.bookmaker,
      commenceTime: match.odds.commenceTime,
      homeTeam: match.odds.homeTeam,
      awayTeam: match.odds.awayTeam,
      outcomes: match.odds.outcomes,
      fairProbs: fair ? Object.fromEntries(fair.fair) : null,
      overround: fair?.overround ?? null,
      devigMethod: fair?.method ?? null,
      bookmakerLastUpdate: match.odds.bookmakerLastUpdate,
      eventId: match.game.eventId,
      matchScore: match.score,
    });
    if (!fair) return { risk, snapshotId };

    const quotes: Array<{ token: PmToken; fairProb: number; quote: Quote; book: Awaited<ReturnType<ScannerApi['fetchBook']>> }> = [];
    for (const token of match.game.tokens) {
      const fairProb = tokenFairProb(match, token, fair);
      if (fairProb === null || fairProb <= 0 || fairProb >= 1 || token.gammaAsk === null) continue;
      if (computeEdge(fairProb, token.gammaAsk, token.fees).ev < SCREEN_EV) continue;
      const book = await api.fetchBook(token.tokenId);
      const quote = quoteFromBook(fairProb, token, book);
      if (quote && quote.edge.ev > 0) quotes.push({ token, fairProb, quote, book });
    }
    quotes.sort((a, b) => b.quote.edge.ev - a.quote.edge.ev);

    for (const { token, fairProb, quote, book } of quotes) {
      const selection = selectionLabel(match.game, token);
      const gate = gateQuote(quote, token, { now: this.now(), gameStart: match.game.startTime, bookmakerLastUpdate: match.odds.bookmakerLastUpdate }, config.strategy);
      const decision = checkRisk(risk, match.game.eventId, config.risk);
      const plan = gate ? null : planTrade(fairProb, quote, token, book, risk.equity, decision, config.strategy);
      const status = gate?.status ?? plan!.status;
      const reason = gate?.reason ?? (plan && plan.status !== 'traded' ? plan.reason : null);
      const signalId = await store.insertSignal({
        eventId: match.game.eventId,
        marketId: token.marketId,
        tokenId: token.tokenId,
        question: token.question,
        selection,
        oddsSnapshotId: snapshotId,
        fairProb,
        bestAsk: quote.bestAsk,
        bestBid: quote.bestBid,
        feePerShare: quote.edge.fee,
        cost: quote.edge.cost,
        ev: quote.edge.ev,
        edge: quote.edge.edge,
        fullKelly: plan?.fullKelly ?? 0,
        suggestedStake: plan?.stake ?? 0,
        status,
        reason,
      });
      if (signalId === null) continue;
      report.signals++;
      if (plan?.status !== 'traded') continue;

      const trade = await store.openTrade({
        signalId,
        eventId: match.game.eventId,
        marketId: token.marketId,
        tokenId: token.tokenId,
        question: token.question,
        selection,
        outcomeIndex: token.outcomeIndex,
        shares: Math.floor(plan.fill.shares * 1e4) / 1e4,
        avgPrice: plan.fill.avgPrice,
        fees: plan.fill.fees,
        cost: Math.round(plan.fill.cost * 100) / 100,
        fairProb,
        evAtEntry: plan.evAtFill,
      });
      risk = applyOpen(risk, match.game.eventId, trade.cost);
      report.trades++;
      logger.info('paper trade opened', { tradeId: trade.id, game: match.game.title, selection, cost: trade.cost, ev: plan.evAtFill });
    }
    return { risk, snapshotId };
  }
}
