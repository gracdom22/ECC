import { z } from 'zod';
import { fetchJson } from './http.js';

/** Public, unauthenticated market data only. Nothing here can place or cancel orders. */
const KALSHI_BASE = 'https://api.elections.kalshi.com/trade-api/v2';

const dollars = z.union([z.string(), z.number()]).transform((v) => Number(v));

export const KalshiMarketSchema = z
  .object({
    ticker: z.string(),
    event_ticker: z.string(),
    title: z.string().default(''),
    yes_sub_title: z.string().default(''),
    status: z.string(),
    yes_ask_dollars: dollars.nullish(),
    no_ask_dollars: dollars.nullish(),
    yes_bid_dollars: dollars.nullish(),
    no_bid_dollars: dollars.nullish(),
    price_ranges: z.array(z.object({ start: dollars, end: dollars, step: dollars }).passthrough()).nullish(),
    result: z.string().nullish(),
    settlement_value_dollars: dollars.nullish(),
    /** Spread/total threshold; with strike_type "greater", YES means strictly above it. */
    floor_strike: z.number().nullish(),
    strike_type: z.string().nullish(),
  })
  .passthrough();

export const KalshiEventSchema = z
  .object({
    event_ticker: z.string(),
    series_ticker: z.string(),
    title: z.string(),
    markets: z.array(KalshiMarketSchema).default([]),
  })
  .passthrough();

export const KalshiMilestoneSchema = z
  .object({
    title: z.string().default(''),
    start_date: z.string().nullish(),
    primary_event_tickers: z.array(z.string()).nullish(),
  })
  .passthrough();

const EventsPageSchema = z.object({
  events: z.array(KalshiEventSchema).default([]),
  milestones: z.array(KalshiMilestoneSchema).nullish(),
  cursor: z.string().nullish(),
});

const SeriesSchema = z.object({
  series: z.object({ ticker: z.string(), fee_type: z.string().nullish(), fee_multiplier: z.number().nullish() }).passthrough(),
});

const level = z.tuple([dollars, dollars]);
export const KalshiBookSchema = z.object({
  orderbook_fp: z.object({ yes_dollars: z.array(level).nullish(), no_dollars: z.array(level).nullish() }).passthrough(),
});

export const KalshiTradeSchema = z
  .object({
    ticker: z.string(),
    trade_id: z.string(),
    created_time: z.string(),
    count_fp: dollars,
    yes_price_dollars: dollars,
    no_price_dollars: dollars,
  })
  .passthrough();

const TradesPageSchema = z.object({ trades: z.array(KalshiTradeSchema).default([]), cursor: z.string().nullish() });

export type KalshiMarket = z.infer<typeof KalshiMarketSchema>;
export type KalshiEvent = z.infer<typeof KalshiEventSchema>;
export type KalshiMilestone = z.infer<typeof KalshiMilestoneSchema>;
export type KalshiBookRaw = z.infer<typeof KalshiBookSchema>['orderbook_fp'];
export type KalshiTrade = z.infer<typeof KalshiTradeSchema>;

export async function fetchKalshiEvents(seriesTicker: string): Promise<{ events: KalshiEvent[]; milestones: KalshiMilestone[] }> {
  const events: KalshiEvent[] = [];
  const milestones: KalshiMilestone[] = [];
  let cursor: string | null | undefined;
  for (let page = 0; page < 10; page++) {
    const url = `${KALSHI_BASE}/events?series_ticker=${encodeURIComponent(seriesTicker)}&status=open&with_nested_markets=true&with_milestones=true&limit=200${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`;
    const { data } = await fetchJson(url, EventsPageSchema);
    events.push(...data.events);
    milestones.push(...(data.milestones ?? []));
    cursor = data.cursor;
    if (!cursor || data.events.length === 0) break;
  }
  return { events, milestones };
}

export async function fetchKalshiSeriesFees(seriesTicker: string): Promise<{ feeType: string; feeMultiplier: number }> {
  const { data } = await fetchJson(`${KALSHI_BASE}/series/${encodeURIComponent(seriesTicker)}`, SeriesSchema);
  return { feeType: data.series.fee_type ?? 'quadratic', feeMultiplier: data.series.fee_multiplier ?? 1 };
}

export async function fetchKalshiBook(ticker: string): Promise<KalshiBookRaw> {
  const { data } = await fetchJson(`${KALSHI_BASE}/markets/${encodeURIComponent(ticker)}/orderbook`, KalshiBookSchema);
  return data.orderbook_fp;
}

export async function fetchKalshiMarket(ticker: string): Promise<KalshiMarket> {
  const { data } = await fetchJson(`${KALSHI_BASE}/markets/${encodeURIComponent(ticker)}`, z.object({ market: KalshiMarketSchema }));
  return data.market;
}

/** Public prints on one market since `sinceTs` (epoch seconds), newest first. */
export async function fetchKalshiTrades(ticker: string, sinceTs: number): Promise<KalshiTrade[]> {
  const out: KalshiTrade[] = [];
  let cursor: string | null | undefined;
  for (let page = 0; page < 20; page++) {
    const url = `${KALSHI_BASE}/markets/trades?ticker=${encodeURIComponent(ticker)}&min_ts=${Math.floor(sinceTs)}&limit=1000${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`;
    const { data } = await fetchJson(url, TradesPageSchema);
    out.push(...data.trades);
    cursor = data.cursor;
    if (!cursor || data.trades.length === 0) break;
  }
  return out;
}
