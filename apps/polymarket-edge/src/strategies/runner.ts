import type { AppConfig } from '../config.js';
import { computePendingClv } from '../jobs/clv.js';
import type { League } from '../leagues.js';
import type { Logger } from '../logger.js';
import { matchGames } from '../matching/match.js';
import type { ClosingTarget, StrategyStore } from '../store/strategyTypes.js';
import type { OddsEvent, PmGame } from '../types.js';
import { emptyCounters, STRATEGIES, type MatchedGame, type StrategyContext, type StrategyCounters, type VenueApi } from './common.js';
import { placeMakerOrders, processMakerOrders, reviewMakerOrders } from './maker.js';
import { runTaker } from './taker.js';

export interface KalshiVenue extends VenueApi {
  loadGames(league: League): Promise<PmGame[]>;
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

  async init(): Promise<void> {
    for (const s of STRATEGIES) await this.deps.store.ensureStrategyBankroll(s, this.deps.config.strategies.startingBankroll);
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
      for (const league of this.deps.config.leagues) {
        try {
          this.kalshiGames.set(league.key, await venues.kalshi.loadGames(league));
        } catch (err) {
          fail(`kalshi ${league.key}`, err);
        }
      }
    }
    try {
      await processMakerOrders(ctx, venues);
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

  /** Called once per fresh sharp line for a league, with the games the original taker matched on Polymarket. */
  async onOdds(league: League, events: readonly OddsEvent[], pmMatches: readonly MatchedGame[], snapshotByOddsId: ReadonlyMap<string, string>, fail: Fail): Promise<void> {
    const ctx = this.ctx();
    const { polymarket, kalshi } = this.deps.venues;
    try {
      await reviewMakerOrders(ctx, polymarket, 'pm_maker', pmMatches);
      await placeMakerOrders(ctx, polymarket, 'pm_maker', pmMatches);
    } catch (err) {
      fail(`pm_maker ${league.key}`, err);
    }
    const games = this.kalshiGamesFor(league.key);
    if (games.length === 0) return;
    const opts = { timeToleranceMin: this.deps.config.matchTimeToleranceMin, threshold: 0.75, ambiguityMargin: 0.05 };
    const matched: MatchedGame[] = matchGames(games, events, opts)
      .map((match) => ({ match, snapshotId: snapshotByOddsId.get(match.odds.id) }))
      .filter((m): m is MatchedGame => m.snapshotId !== undefined);
    try {
      await runTaker(ctx, kalshi, 'kalshi_taker', matched);
    } catch (err) {
      fail(`kalshi_taker ${league.key}`, err);
    }
    try {
      await reviewMakerOrders(ctx, kalshi, 'kalshi_maker', matched);
      await placeMakerOrders(ctx, kalshi, 'kalshi_maker', matched);
    } catch (err) {
      fail(`kalshi_maker ${league.key}`, err);
    }
  }

  /** Closing line value for every bet whose game has started, across all strategies. */
  async afterOdds(fail: Fail): Promise<void> {
    try {
      const r = await computePendingClv({ store: this.deps.store, devigMethod: this.deps.config.strategy.devigMethod, now: this.deps.now(), logger: this.deps.logger });
      this.counters.clvRecorded = r.recorded;
    } catch (err) {
      fail('clv', err);
    }
  }
}
