import { z } from 'zod';
import type { LineMarket, LineOutcome, OddsEvent } from '../types.js';
import { fetchJson } from './http.js';

const ODDS_BASE = 'https://api.the-odds-api.com/v4';

const OutcomeSchema = z.object({ name: z.string(), price: z.number(), point: z.number().nullish() });
const MarketSchema = z.object({ key: z.string(), last_update: z.string().nullish(), outcomes: z.array(OutcomeSchema) });
const BookmakerSchema = z.object({ key: z.string(), last_update: z.string().nullish(), markets: z.array(MarketSchema) });
export const EventSchema = z.object({
  id: z.string(),
  sport_key: z.string(),
  commence_time: z.string(),
  home_team: z.string(),
  away_team: z.string(),
  bookmakers: z.array(BookmakerSchema).default([]),
});

export interface OddsQuota {
  remaining: number | null;
  used: number | null;
  /** Credits charged for this request. */
  last: number | null;
}

export interface OddsFetchResult {
  events: OddsEvent[];
  quota: OddsQuota;
}

function headerNumber(headers: Headers, name: string): number | null {
  const v = headers.get(name);
  if (v === null) return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

export interface OddsRequest {
  apiKey: string;
  sportKey: string;
  region: string;
  bookmaker: string;
  commenceTo: Date;
  /** Defaults to h2h only. Each market costs one credit per region. */
  markets?: readonly OddsMarketKey[];
}

export type OddsMarketKey = 'h2h' | LineMarket;
const LINE_KEYS: readonly LineMarket[] = ['spreads', 'totals'];

/** Keeps events the bookmaker prices on h2h; spreads/totals ride along when present. */
export function toOddsEvents(data: readonly z.infer<typeof EventSchema>[], bookmaker: string): OddsEvent[] {
  const events: OddsEvent[] = [];
  for (const e of data) {
    const book = e.bookmakers.find((b) => b.key === bookmaker);
    const market = book?.markets.find((m) => m.key === 'h2h');
    if (!book || !market) continue;
    const lines: LineOutcome[] = [];
    for (const key of LINE_KEYS) {
      for (const o of book.markets.find((m) => m.key === key)?.outcomes ?? []) {
        if (o.point != null && Number.isFinite(o.point)) lines.push({ market: key, name: o.name, price: o.price, point: o.point });
      }
    }
    events.push({
      id: e.id,
      sportKey: e.sport_key,
      commenceTime: e.commence_time,
      homeTeam: e.home_team,
      awayTeam: e.away_team,
      bookmaker: book.key,
      bookmakerLastUpdate: market.last_update ?? book.last_update ?? null,
      outcomes: market.outcomes.map((o) => ({ name: o.name, price: o.price })),
      ...(lines.length > 0 ? { lines } : {}),
    });
  }
  return events;
}

/** Credits = markets x regions (h2h only: 1). Empty responses are free. */
export async function fetchSharpOdds(req: OddsRequest): Promise<OddsFetchResult> {
  const params = new URLSearchParams({
    apiKey: req.apiKey,
    regions: req.region,
    bookmakers: req.bookmaker,
    markets: (req.markets ?? ['h2h']).join(','),
    oddsFormat: 'decimal',
    dateFormat: 'iso',
    commenceTimeTo: req.commenceTo.toISOString().replace(/\.\d{3}Z$/, 'Z'),
  });
  const { data, headers } = await fetchJson(`${ODDS_BASE}/sports/${encodeURIComponent(req.sportKey)}/odds?${params}`, z.array(EventSchema), {
    retries: 0,
  });
  const events = toOddsEvents(data, req.bookmaker);
  return {
    events,
    quota: {
      remaining: headerNumber(headers, 'x-requests-remaining'),
      used: headerNumber(headers, 'x-requests-used'),
      last: headerNumber(headers, 'x-requests-last'),
    },
  };
}
