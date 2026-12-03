import { z } from 'zod';
import type { Print } from '../engine/maker.js';
import { fetchJson } from './http.js';

/** Public Data API v2 (v1 was retired). Default feed lists taker trades only, one row per match. */
const DATA_BASE = 'https://data-api.polymarket.com/v2';

const TradeSchema = z
  .object({
    token_id: z.string(),
    size: z.coerce.number(),
    price: z.coerce.number(),
    timestamp: z.coerce.number(),
    transaction_hash: z.string().nullish(),
  })
  .passthrough();

const PageSchema = z.object({
  data: z.array(TradeSchema).default([]),
  pagination: z.object({ has_more: z.boolean().nullish(), next_cursor: z.string().nullish() }).passthrough().nullish(),
});

/** Prints on one token since `sinceTs` (epoch seconds). Pages newest-first until older than `sinceTs`. */
export async function fetchPolymarketPrints(conditionId: string, tokenId: string, sinceTs: number): Promise<Print[]> {
  const seen = new Set<string>();
  const out: Print[] = [];
  let cursor: string | null | undefined;
  for (let page = 0; page < 20; page++) {
    const url = `${DATA_BASE}/trades?condition=${encodeURIComponent(conditionId)}&limit=500${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`;
    const { data } = await fetchJson(url, PageSchema);
    for (const t of data.data) {
      const key = `${t.transaction_hash ?? ''}:${t.token_id}:${t.timestamp}:${t.price}:${t.size}`;
      if (seen.has(key)) continue;
      seen.add(key);
      if (t.token_id === tokenId && t.timestamp > sinceTs) out.push({ ts: t.timestamp, price: t.price, size: t.size });
    }
    const oldest = data.data.at(-1)?.timestamp ?? 0;
    cursor = data.pagination?.has_more ? data.pagination.next_cursor : null;
    if (!cursor || oldest <= sinceTs) break;
  }
  return out;
}
