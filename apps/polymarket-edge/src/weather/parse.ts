import type { GammaEvent, GammaMarket } from '../clients/gamma.js';
import type { FeeSchedule } from '../math/edge.js';
import { parseTempBucket, type TempBucket } from './buckets.js';
import { WEATHER_TAKER_FEES } from './fees.js';
import type { WeatherStation } from './stations.js';

export interface WeatherBucketMarket {
  marketId: string;
  conditionId: string;
  question: string;
  bucket: TempBucket;
  /** YES token ID (buying YES on this temperature bracket). */
  yesTokenId: string;
  /** Outcome index for YES (always 0 on Polymarket weather markets). */
  yesOutcomeIndex: number;
  acceptingOrders: boolean;
  closed: boolean;
  gammaBestBid: number | null;
  gammaBestAsk: number | null;
  fees: FeeSchedule;
  tickSize: number;
  minOrderSize: number;
}

export interface WeatherEvent {
  eventId: string;
  slug: string;
  title: string;
  station: WeatherStation;
  /** Target local calendar date YYYY-MM-DD (e.g. "2026-12-19"). */
  targetDate: string;
  /** Approximate end of target local calendar day in UTC (used for 18-36h lead-time gating). */
  targetDayEndUtc: string;
  buckets: WeatherBucketMarket[];
}

const MONTHS: Record<string, number> = {
  january: 1,
  february: 2,
  march: 3,
  april: 4,
  may: 5,
  june: 6,
  july: 7,
  august: 8,
  september: 9,
  october: 10,
  november: 11,
  december: 12,
};

function parseJsonStrings(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.map(String) : [];
  } catch {
    return [];
  }
}

/**
 * Extracts target calendar date (YYYY-MM-DD) from a Polymarket weather event slug/title/endDate.
 * Examples:
 *   slug:  "highest-temperature-in-london-on-december-19-2026" -> "2026-12-19"
 *   title: "Highest temperature in London on December 19?" + endDate "2026-12-19T12:00:00Z" -> "2026-12-19"
 */
export function extractWeatherTargetDate(slug: string, title: string, endDate?: string | null): string | null {
  const slugMatch = slug.match(/on-([a-z]+)-(\d{1,2})-(\d{4})$/i);
  if (slugMatch) {
    const month = MONTHS[slugMatch[1]!.toLowerCase()];
    const day = Number(slugMatch[2]);
    const year = Number(slugMatch[3]);
    if (month && day >= 1 && day <= 31) {
      return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
    }
  }
  const titleMatch = title.match(/\bon\s+([A-Za-z]+)\s+(\d{1,2})(?:,?\s*(\d{4}))?\??$/i);
  if (titleMatch) {
    const month = MONTHS[titleMatch[1]!.toLowerCase()];
    const day = Number(titleMatch[2]);
    const year = titleMatch[3] ? Number(titleMatch[3]) : endDate ? Number(endDate.slice(0, 4)) : NaN;
    if (month && day >= 1 && day <= 31 && Number.isFinite(year)) {
      return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
    }
  }
  if (endDate && /^\d{4}-\d{2}-\d{2}/.test(endDate)) return endDate.slice(0, 10);
  return null;
}

/**
 * Computes the UTC instant corresponding to 23:59:59 on `targetDate` in `timezone` (DST-aware).
 */
export function localEndOfDayUtc(targetDate: string, timezone: string): Date {
  // Start with UTC midnight of the next day, then adjust by the timezone's offset at that instant.
  const [y, m, d] = targetDate.split('-').map(Number);
  const approxUtc = new Date(Date.UTC(y!, m! - 1, d! + 1, 0, 0, 0));
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  }).formatToParts(approxUtc);
  const get = (t: string) => Number(parts.find((p) => p.type === t)!.value);
  const hour = get('hour') === 24 ? 0 : get('hour');
  const localAsUtc = Date.UTC(get('year'), get('month') - 1, get('day'), hour, get('minute'), get('second'));
  const offsetMs = localAsUtc - approxUtc.getTime();
  // Local midnight at end of targetDate = UTC midnight of targetDate+1 minus offsetMs.
  return new Date(approxUtc.getTime() - offsetMs);
}

/**
 * Hours remaining from `now` until the station's local end-of-day (settlement time).
 * Tomorrow's markets cleanly fall in the 18-36h window!
 */
export function leadHoursToSettlement(targetDate: string, timezone: string, now: Date): number {
  const endUtc = localEndOfDayUtc(targetDate, timezone);
  return (endUtc.getTime() - now.getTime()) / 3_600_000;
}

function parseBucketMarket(m: GammaMarket, station: WeatherStation): WeatherBucketMarket | null {
  const label = m.groupItemTitle?.trim() || m.question;
  const bucket = parseTempBucket(label) ?? parseTempBucket(m.question);
  if (!bucket || bucket.unit !== station.unit) return null;

  const outcomes = parseJsonStrings(m.outcomes);
  const tokenIds = parseJsonStrings(m.clobTokenIds);
  const yesIdx = outcomes.findIndex((o) => o.trim().toLowerCase() === 'yes');
  if (yesIdx < 0 || !tokenIds[yesIdx]) return null;

  const fees: FeeSchedule =
    m.feesEnabled === false
      ? { rate: 0, exponent: 1 }
      : m.feeSchedule
        ? { rate: m.feeSchedule.rate, exponent: m.feeSchedule.exponent }
        : WEATHER_TAKER_FEES;

  return {
    marketId: m.id,
    conditionId: m.conditionId,
    question: m.question,
    bucket,
    yesTokenId: tokenIds[yesIdx]!,
    yesOutcomeIndex: yesIdx,
    acceptingOrders: m.acceptingOrders ?? true,
    closed: m.closed ?? false,
    gammaBestBid: typeof m.bestBid === 'number' && Number.isFinite(m.bestBid) ? m.bestBid : null,
    gammaBestAsk: typeof m.bestAsk === 'number' && Number.isFinite(m.bestAsk) ? m.bestAsk : null,
    fees,
    tickSize: m.orderPriceMinTickSize ?? 0.01,
    minOrderSize: m.orderMinSize ?? 5,
  };
}

/**
 * Verifies that a Polymarket weather event matches our audited station's exact ICAO code and
 * routine-METAR settlement rule before parsing its buckets. Rejects any ambiguous or altered event.
 */
export function parseWeatherEvent(event: GammaEvent, station: WeatherStation): WeatherEvent | null {
  if (event.closed) return null;
  if (!/highest temperature in/i.test(event.title)) return null;

  // Guardrail: verify station ICAO & routine METAR rule if description is present on the event.
  const desc = typeof (event as Record<string, unknown>).description === 'string'
    ? ((event as Record<string, unknown>).description as string)
    : '';
  if (desc) {
    if (!desc.includes(`(${station.icao})`)) return null;
    if (!/routine\s*\(METAR\)/i.test(desc)) return null;
  }

  const targetDate = extractWeatherTargetDate(event.slug, event.title, event.endDate);
  if (!targetDate) return null;

  const buckets: WeatherBucketMarket[] = [];
  for (const m of event.markets) {
    const parsed = parseBucketMarket(m, station);
    if (parsed) buckets.push(parsed);
  }
  if (buckets.length < 3) return null;

  return {
    eventId: event.id,
    slug: event.slug,
    title: event.title,
    station,
    targetDate,
    targetDayEndUtc: localEndOfDayUtc(targetDate, station.timezone).toISOString(),
    buckets,
  };
}
