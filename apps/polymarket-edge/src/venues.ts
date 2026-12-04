import { fetchBook } from './clients/clob.js';
import { fetchMarket } from './clients/gamma.js';
import { fetchKalshiBook, fetchKalshiEvents, fetchKalshiMarket, fetchKalshiSeriesFees, fetchKalshiTrades, type KalshiEvent } from './clients/kalshi.js';
import { fetchPolymarketPrints } from './clients/polyTrades.js';
import { computeSettlement } from './engine/settle.js';
import { parseKalshiLines } from './kalshi/lines.js';
import { kalshiBook, kalshiFees, kalshiPrints, kalshiSettlement, parseKalshiEvent, splitKalshiToken } from './kalshi/parse.js';
import type { League } from './leagues.js';
import { toPmMarket } from './polymarket/parse.js';
import type { VenueApi } from './strategies/common.js';
import type { KalshiVenue } from './strategies/runner.js';
import type { LineMarket, PmGame } from './types.js';

/** Read-only public endpoints. No credentials, no order placement. */
export function polymarketVenue(): VenueApi {
  return {
    venue: 'polymarket',
    fetchBook,
    fetchPrints: (conditionId, tokenId, sinceTs) => fetchPolymarketPrints(conditionId, tokenId, sinceTs),
    settle: async (t) => computeSettlement(t, toPmMarket(await fetchMarket(t.marketId))),
  };
}

const FEES_TTL_MS = 24 * 3600_000;

export function kalshiVenue(opts: { now: () => Date; lookaheadHours: number }): KalshiVenue {
  const feeCache = new Map<string, { at: number; fees: ReturnType<typeof kalshiFees> }>();
  const feesFor = async (series: string) => {
    const hit = feeCache.get(series);
    if (hit && opts.now().getTime() - hit.at < FEES_TTL_MS) return hit.fees;
    const fees = kalshiFees(await fetchKalshiSeriesFees(series));
    feeCache.set(series, { at: opts.now().getTime(), fees });
    return fees;
  };
  return {
    venue: 'kalshi',
    fetchBook: async (tokenId) => kalshiBook(tokenId, await fetchKalshiBook(splitKalshiToken(tokenId).ticker)),
    fetchPrints: async (_feedKey, tokenId, sinceTs) => {
      const { ticker, side } = splitKalshiToken(tokenId);
      return kalshiPrints(await fetchKalshiTrades(ticker, sinceTs), side);
    },
    settle: async (t) => {
      const { ticker, side } = splitKalshiToken(t.tokenId);
      return kalshiSettlement(await fetchKalshiMarket(ticker), side, t);
    },
    loadGames: async (league: League, withLines = false): Promise<PmGame[]> => {
      const fees = await feesFor(league.kalshiSeries);
      const { events, milestones } = await fetchKalshiEvents(league.kalshiSeries);
      const now = opts.now().getTime();
      const out: PmGame[] = [];
      for (const e of events) {
        const milestone = milestones.find((m) => m.primary_event_tickers?.includes(e.event_ticker));
        const game = parseKalshiEvent(e, milestone, fees, league);
        if (!game) continue;
        const start = Date.parse(game.startTime);
        if (start >= now - 6 * 3600_000 && start <= now + opts.lookaheadHours * 3600_000) out.push(game);
      }
      if (!withLines || out.length === 0) return out;
      const lineEvents: Array<{ market: LineMarket; events: KalshiEvent[]; fees: ReturnType<typeof kalshiFees> }> = [];
      for (const [market, series] of [['spreads', league.kalshiSpreadSeries], ['totals', league.kalshiTotalSeries]] as const) {
        if (!series) continue;
        lineEvents.push({ market, events: (await fetchKalshiEvents(series)).events, fees: await feesFor(series) });
      }
      return out.map((game) => ({ ...game, lineTokens: lineEvents.flatMap((l) => l.events.flatMap((e) => parseKalshiLines(e, game, l.fees, l.market))) }));
    },
  };
}
