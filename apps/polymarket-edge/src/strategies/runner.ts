import type { AppConfig } from '../config.js';
import { computePendingClv } from '../jobs/clv.js';
import type { League } from '../leagues.js';
import type { Logger } from '../logger.js';
import { matchGames } from '../matching/match.js';
import type { ClosingTarget, StrategyStore } from '../store/strategyTypes.js';
import type { OddsEvent, PmGame } from '../types.js';
import { emptyCounters, MINOR_STRATEGIES, STRATEGIES, type MatchedGame, type StrategyContext, type StrategyCounters, type VenueApi } from './common.js';
import { placeMakerOrders, processMakerOrders, reviewMakerOrders } from './maker.js';
import { runTaker } from './taker.js';

export interface KalshiVenue extends VenueApi {
  /** Winner markets, plus spread/total tokens when `withLines`. */
  loadGames(league: League, withLines?: boolean): Promise<PmGame[]>;
}

export interface StrategyRunnerDeps {
  config: AppConfig;
  store: StrategyStore;
  logger: Logger;
  now: () => Date;
  lastOddsFetch(sportKey: string): Promise<string | null>;
  venues: { polymarket: VenueApi; kalshi: KalshiVenue };
}

type Fail = (where: string, err: unknown) => void;

/** Runs the extra strategies around the original taker's cycle. Nothing here touches the original taker's tables. */
export class StrategyRunner {
  private kalshiGames = new Map<string, PmGame[]>();
  counters: StrategyCounters = emptyCounters();

  constructor(private readonly deps: StrategyRunnerDeps) {}

  private ctx(): StrategyContext {
    const { config, store, logger, now, lastOddsFetch } = this.deps;
    return { config, store, logger, now, lastOddsFetch, counters: this.counters };
  }

  private get kalshiOn(): boolean {
    return this.deps.config.strategies.kalshiTaker || this.deps.config.strategies.kalshiMaker;
  }

  private get minorKalshiOn(): boolean {
    return this.deps.config.minor.kalshiTaker || this.deps.config.minor.kalshiMaker;
  }

  private isMinorLeague(league: League): boolean {
    return this.deps.config.minor.leagues.some((l) => l.key === league.key);
  }

  async init(): Promise<void> {
    for (const s of STRATEGIES) await this.deps.store.ensureStrategyBankroll(s, this.deps.config.strategies.startingBankroll);
    if (this.deps.config.minor.enabled) {
      for (const s of MINOR_STRATEGIES) await this.deps.store.ensureStrategyBankroll(s, this.deps.config.minor.startingBankroll);
    }
  }

  /** Settles finished bets, refreshes Kalshi games and works resting orders. Runs before any odds are fetched. */
  async beforeOdds(fail: Fail): Promise<void> {
    this.counters = emptyCounters();
    const ctx = this.ctx();
    const venues = this.deps.venues;
    try {
      for (const t of await this.deps.store.listStrategyTrades({ status: 'open' })) {
        const s = await venues[t.venue].settle(t);
        if (!s) continue;
        await this.deps.store.settleStrategyTrade(t.id, s);
        this.counters.settled++;
      }
    } catch (err) {
      fail('strategies settlement', err);
    }
    this.kalshiGames.clear();
    if (this.kalshiOn) {
      for (const league of [...this.deps.config.leagues, ...this.deps.config.extraLeagues]) {
        try {
          this.kalshiGames.set(league.key, await venues.kalshi.loadGames(league, this.deps.config.odds.lineMarkets));
        } catch (err) {
          fail(`kalshi ${league.key}`, err);
        }
      }
    }
    if (this.minorKalshiOn) {
      for (const league of this.deps.config.minor.leagues) {
        try {
          this.kalshiGames.set(league.key, await venues.kalshi.loadGames(league, false));
        } catch (err) {
          fail(`kalshi ${league.key}`, err);
        }
      }
    }
    try {
      await processMakerOrders(ctx, venues, { fillMode: 'touch' });
    } catch (err) {
      fail('maker orders', err);
    }
  }

  kalshiGamesFor(leagueKey: string): PmGame[] {
    return this.kalshiGames.get(leagueKey) ?? [];
  }

  closingTargets(): Promise<ClosingTarget[]> {
    return this.deps.store.listClosingTargets();
  }

  /**
   * Called once per fresh sharp line for a league, with the Polymarket games matched to it (by the
   * original taker for its own leagues, by the scanner alone for extra/minor leagues).
   */
  async onOdds(league: League, events: readonly OddsEvent[], pmMatches: readonly MatchedGame[], snapshotByOddsId: ReadonlyMap<string, string>, fail: Fail): Promise<void> {
    const ctx = this.ctx();
    const { polymarket, kalshi } = this.deps.venues;
    if (this.isMinorLeague(league)) {
      try {
        await processMakerOrders(ctx, this.deps.venues, { fillMode: 'queue', league: league.key });
      } catch (err) {
        fail(`minor maker orders ${league.key}`, err);
      }
      try {
        await runTaker(ctx, polymarket, 'minor_pm_taker', pmMatches);
      } catch (err) {
        fail(`minor_pm_taker ${league.key}`, err);
      }
      try {
        await reviewMakerOrders(ctx, polymarket, 'minor_pm_maker', pmMatches);
        await placeMakerOrders(ctx, polymarket, 'minor_pm_maker', pmMatches);
      } catch (err) {
        fail(`minor_pm_maker ${league.key}`, err);
      }
      await this.runKalshi(league, events, snapshotByOddsId, fail, true);
      return;
    }

    const extra = this.deps.config.extraLeagues.some((l) => l.key === league.key);
    try {
      await runTaker(ctx, polymarket, 'pm_taker_plus', pmMatches, extra ? undefined : (t) => t.line !== undefined);
    } catch (err) {
      fail(`pm_taker_plus ${league.key}`, err);
    }
    try {
      await reviewMakerOrders(ctx, polymarket, 'pm_maker', pmMatches);
      await placeMakerOrders(ctx, polymarket, 'pm_maker', pmMatches);
    } catch (err) {
      fail(`pm_maker ${league.key}`, err);
    }
    const kalshiMatched = await this.runKalshi(league, events, snapshotByOddsId, fail, false);
    try {
      await this.recordLines(events, [...pmMatches, ...kalshiMatched]);
    } catch (err) {
      fail(`line snapshots ${league.key}`, err);
    }
  }

  private async runKalshi(
    league: League,
    events: readonly OddsEvent[],
    snapshotByOddsId: ReadonlyMap<string, string>,
    fail: Fail,
    minor: boolean,
  ): Promise<MatchedGame[]> {
    const nowMs = this.deps.now().getTime();
    const games = this.kalshiGamesFor(league.key).filter((g) => Date.parse(g.startTime) > nowMs);
    if (games.length === 0) return [];
    const ctx = this.ctx();
    const { kalshi } = this.deps.venues;
    const opts = { timeToleranceMin: this.deps.config.matchTimeToleranceMin, threshold: 0.75, ambiguityMargin: 0.05 };
    const matched: MatchedGame[] = matchGames(games, events, opts)
      .map((match) => ({ match, snapshotId: snapshotByOddsId.get(match.odds.id) }))
      .filter((m): m is MatchedGame => m.snapshotId !== undefined);
    const earliest = nowMs + this.deps.config.strategy.minMinutesToStart * 60_000;
    const tradable = matched.filter((m) => Date.parse(m.match.game.startTime) >= earliest);
    const takerStrat = minor ? 'minor_kalshi_taker' : 'kalshi_taker';
    const makerStrat = minor ? 'minor_kalshi_maker' : 'kalshi_maker';
    try {
      await runTaker(ctx, kalshi, takerStrat, tradable);
    } catch (err) {
      fail(`${takerStrat} ${league.key}`, err);
    }
    try {
      await reviewMakerOrders(ctx, kalshi, makerStrat, matched);
      await placeMakerOrders(ctx, kalshi, makerStrat, tradable);
    } catch (err) {
      fail(`${makerStrat} ${league.key}`, err);
    }
    return matched;
  }

  /**
   * Stores the sharp spread/total lines of events a strategy could bet now or already holds, so line
   * bets get a closing price. Other events are skipped to keep the table small.
   */
  private async recordLines(events: readonly OddsEvent[], matched: readonly MatchedGame[]): Promise<void> {
    if (!this.deps.config.odds.lineMarkets || !events.some((e) => e.lines?.length)) return;
    const wanted = new Set(matched.map((m) => m.match.odds.id));
    for (const t of await this.deps.store.listClosingTargets()) wanted.add(t.oddsEventId);
    for (const e of events) {
      if (!wanted.has(e.id) || !e.lines?.length) continue;
      for (const market of ['spreads', 'totals'] as const) {
        const outcomes = e.lines.filter((l) => l.market === market);
        if (outcomes.length === 0) continue;
        await this.deps.store.insertLineSnapshot({ oddsEventId: e.id, sportKey: e.sportKey, market, commenceTime: e.commenceTime, bookmakerLastUpdate: e.bookmakerLastUpdate, outcomes });
      }
    }
  }

  /** Remaining queue-mode maker orders (for non-fetched cycles) + closing line value for every bet whose game has started. */
  async afterOdds(fail: Fail): Promise<void> {
    try {
      await processMakerOrders(this.ctx(), this.deps.venues, { fillMode: 'queue' });
    } catch (err) {
      fail('minor maker orders', err);
    }
    try {
      const r = await computePendingClv({
        store: this.deps.store,
        devigMethod: this.deps.config.strategy.devigMethod,
        now: this.deps.now(),
        logger: this.deps.logger,
        pushProbMax: this.deps.config.strategies.pushProbMax,
      });
      this.counters.clvRecorded = r.recorded;
    } catch (err) {
      fail('clv', err);
    }
  }
}
