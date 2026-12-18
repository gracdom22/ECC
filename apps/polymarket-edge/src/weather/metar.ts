import type { TempUnit } from './stations.js';

export interface ParsedMetarLine {
  /** True when the line starts with SPECI (excluded from Polymarket settlement). */
  isSpeci: boolean;
  /** Station ICAO code parsed from the report, if present. */
  icao: string | null;
  /** Day-of-month (1-31), hour (0-23), minute (0-59) from the DDHHMMZ group, if present. */
  dayOfMonth: number | null;
  hourUtc: number | null;
  minuteUtc: number | null;
  /** Temperature in Celsius (tenths precision from T-remark if present, else whole °C from body). */
  tempC: number | null;
  /** Which field supplied `tempC`. */
  tempSource: 'remark_t' | 'body' | null;
  /** Raw trimmed line. */
  raw: string;
}

export interface MetarObservation {
  /** Exact UTC timestamp of the observation. */
  observedAt: Date;
  /** Raw METAR text line. */
  raw: string;
}

export interface DailyMetarSummary {
  targetDate: string;
  unit: TempUnit;
  /** Number of routine (non-SPECI) observations with a valid temperature on `targetDate`. */
  routineCount: number;
  /** Number of SPECI observations ignored on `targetDate`. */
  speciExcludedCount: number;
  /** Highest routine METAR temperature in raw °C (tenths if T-remark present). */
  maxTempC: number | null;
  /** Rounded settlement value in the market's native unit (°C or °F) using Polymarket round-half-up. */
  settlementValue: number | null;
  /** True once at least one routine observation from a subsequent local date has been published. */
  hasNextDayObservation: boolean;
}

/**
 * Exact Polymarket rounding rule for °C markets:
 * "rounded to the nearest whole degree, with a value ending in exactly half rounded up to the
 * next higher whole degree."
 * Examples from Polymarket rules:
 *   13.9 -> 14, 17.4 -> 17, 16.5 -> 17, -1.7 -> -2, -8.5 -> -8.
 */
export function roundHalfUpCelsius(tempC: number): number {
  const tenths = Math.round(tempC * 10);
  return Math.floor((tenths + 5) / 10);
}

/**
 * Exact Polymarket conversion + rounding rule for °F markets:
 * "converted using °F = °C * 9/5 + 32 and rounded to the nearest whole degree, with a value ending
 * in exactly half rounded up to the next higher whole degree."
 * Examples from Polymarket rules:
 *   18.3°C -> 64.94°F -> 65°F
 *   17.8°C -> 64.04°F -> 64°F
 *   19.0°C -> 66.2°F  -> 66°F
 *   -22.5°C -> -8.5°F -> -8°F
 */
export function celsiusToRoundedFahrenheit(tempC: number): number {
  const tenthsC = Math.round(tempC * 10);
  // °F = (9 * tenthsC + 1600) / 50; add 0.5 (= 25/50) and take floor -> exact integer math.
  return Math.floor((9 * tenthsC + 1625) / 50);
}

export function roundForUnit(tempC: number, unit: TempUnit): number {
  return unit === 'F' ? celsiusToRoundedFahrenheit(tempC) : roundHalfUpCelsius(tempC);
}

/**
 * Parses a single raw METAR/SPECI line according to Polymarket's exact settlement rules:
 * 1. A line beginning with `SPECI` is a special observation and does NOT count.
 *    Every other report is routine (including `METAR`, `COR`, or unlabeled lines).
 * 2. Prefer the 8-digit hourly temperature remark `T[01]ddd[01]ddd` in the RMK section
 *    (tenths of °C; digit 1 = 0 positive / 1 negative).
 * 3. Fallback to the body `TT/DD` whole-degree Celsius group (`M` denotes negative).
 * 4. Disregard observations carrying no valid temperature in either place (e.g. `/////`).
 */
export function parseMetarLine(rawLine: string): ParsedMetarLine {
  const raw = rawLine.trim().replace(/\s+/g, ' ');
  const isSpeci = /^SPECI\b/i.test(raw);

  // Extract ICAO and DDHHMMZ timestamp from header tokens.
  const tokens = raw.split(' ');
  let idx = 0;
  while (idx < tokens.length && /^(?:METAR|SPECI|COR)$/i.test(tokens[idx]!)) idx++;
  const icao = idx < tokens.length && /^[A-Z0-9]{4}$/.test(tokens[idx]!) ? tokens[idx]! : null;

  let dayOfMonth: number | null = null;
  let hourUtc: number | null = null;
  let minuteUtc: number | null = null;
  const timeMatch = raw.match(/\b(\d{2})(\d{2})(\d{2})Z\b/);
  if (timeMatch) {
    dayOfMonth = Number(timeMatch[1]);
    hourUtc = Number(timeMatch[2]);
    minuteUtc = Number(timeMatch[3]);
  }

  // Split body vs RMK section.
  const rmkIdx = raw.search(/\bRMK\b/);
  const bodyPart = rmkIdx >= 0 ? raw.slice(0, rmkIdx) : raw;
  const rmkPart = rmkIdx >= 0 ? raw.slice(rmkIdx) : '';

  // 1) Hourly temperature remark T[01]ddd[01]ddd (exact 8 digits after T).
  const tMatch = rmkPart.match(/\bT([01])(\d{3})([01])(\d{3})\b/) ?? raw.match(/\bT([01])(\d{3})\d{4}\b/);
  if (tMatch) {
    const sign = tMatch[1] === '1' ? -1 : 1;
    const tenths = Number(tMatch[2]);
    return {
      isSpeci,
      icao,
      dayOfMonth,
      hourUtc,
      minuteUtc,
      tempC: (sign * tenths) / 10,
      tempSource: 'remark_t',
      raw,
    };
  }

  // 2) Fallback: body temperature/dewpoint group (e.g. 18/12, M11/M17, 05///, M00/M02).
  // Must appear as a standalone token in the body (never matching runway/visibility fractions like 1/2SM).
  const bodyTokens = bodyPart.split(' ');
  for (const tok of bodyTokens) {
    const m = tok.match(/^(M?)(\d{2})\/(?:(M?)(\d{2})|\/\/)?$/);
    if (!m) continue;
    const sign = m[1] === 'M' ? -1 : 1;
    const val = Number(m[2]);
    const tempC = val === 0 ? 0 : sign * val;
    return {
      isSpeci,
      icao,
      dayOfMonth,
      hourUtc,
      minuteUtc,
      tempC,
      tempSource: 'body',
      raw,
    };
  }

  return { isSpeci, icao, dayOfMonth, hourUtc, minuteUtc, tempC: null, tempSource: null, raw };
}

/** Converts a UTC Date to local YYYY-MM-DD in the given IANA timezone (DST-aware). */
export function localDateKey(date: Date, timezone: string): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date);
  const year = parts.find((p) => p.type === 'year')!.value;
  const month = parts.find((p) => p.type === 'month')!.value;
  const day = parts.find((p) => p.type === 'day')!.value;
  return `${year}-${month}-${day}`;
}

/**
 * Resolves a DDHHMMZ day/hour/minute from a raw METAR line into a UTC Date given a reference anchor
 * (the end of the requested AviationWeather window, handling month/year rollovers cleanly).
 */
export function inferMetarUtcDate(parsed: ParsedMetarLine, anchorUtc: Date): Date | null {
  if (parsed.dayOfMonth === null || parsed.hourUtc === null || parsed.minuteUtc === null) return null;
  let best: Date | null = null;
  let bestDiff = Infinity;
  // Check previous, current, and next UTC month to handle month/year rollovers safely.
  for (const monthDelta of [-1, 0, 1]) {
    const cand: Date = new Date(
      Date.UTC(anchorUtc.getUTCFullYear(), anchorUtc.getUTCMonth() + monthDelta, parsed.dayOfMonth, parsed.hourUtc, parsed.minuteUtc, 0),
    );
    if (cand.getUTCDate() !== parsed.dayOfMonth) continue;
    const diff = Math.abs(anchorUtc.getTime() - cand.getTime());
    if (diff < bestDiff) {
      bestDiff = diff;
      best = cand;
    }
  }
  return best;
}

/** Parses raw AviationWeather multi-line METAR text into timestamped MetarObservation items. */
export function parseRawMetarFeed(rawText: string, anchorUtc: Date): MetarObservation[] {
  const out: MetarObservation[] = [];
  for (const line of rawText.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const parsed = parseMetarLine(trimmed);
    const observedAt = inferMetarUtcDate(parsed, anchorUtc);
    if (!observedAt) continue;
    out.push({ observedAt, raw: trimmed });
  }
  return out;
}

/**
 * Computes the official Polymarket daily maximum temperature for `targetDate` (YYYY-MM-DD in
 * station local time) from a collection of timestamped METAR/SPECI observations.
 * Strictly excludes SPECI lines.
 */
export function dailyMaxFromObservations(
  observations: readonly MetarObservation[],
  targetDate: string,
  timezone: string,
  unit: TempUnit,
): DailyMetarSummary {
  let routineCount = 0;
  let speciExcludedCount = 0;
  let maxTempC: number | null = null;
  let hasNextDayObservation = false;

  for (const obs of observations) {
    const localDay = localDateKey(obs.observedAt, timezone);
    const parsed = parseMetarLine(obs.raw);
    if (localDay > targetDate) {
      if (!parsed.isSpeci) hasNextDayObservation = true;
      continue;
    }
    if (localDay !== targetDate) continue;
    if (parsed.isSpeci) {
      speciExcludedCount++;
      continue;
    }
    if (parsed.tempC === null) continue;
    routineCount++;
    if (maxTempC === null || parsed.tempC > maxTempC) maxTempC = parsed.tempC;
  }

  return {
    targetDate,
    unit,
    routineCount,
    speciExcludedCount,
    maxTempC,
    settlementValue: maxTempC === null ? null : roundForUnit(maxTempC, unit),
    hasNextDayObservation,
  };
}
