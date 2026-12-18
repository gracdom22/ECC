import { describe, expect, it } from 'vitest';
import {
  celsiusToRoundedFahrenheit,
  dailyMaxFromObservations,
  inferMetarUtcDate,
  localDateKey,
  parseMetarLine,
  parseRawMetarFeed,
  roundForUnit,
  roundHalfUpCelsius,
} from '../src/weather/metar.js';

describe('Polymarket METAR rounding rules (exact examples from live rules)', () => {
  it('rounds Celsius half-up toward +infinity', () => {
    expect(roundHalfUpCelsius(13.9)).toBe(14);
    expect(roundHalfUpCelsius(17.4)).toBe(17);
    expect(roundHalfUpCelsius(16.5)).toBe(17);
    expect(roundHalfUpCelsius(-1.7)).toBe(-2);
    expect(roundHalfUpCelsius(-8.5)).toBe(-8);
    expect(roundHalfUpCelsius(-0.5)).toBe(0);
    expect(roundHalfUpCelsius(0.0)).toBe(0);
  });

  it('converts Celsius to Fahrenheit and rounds half-up toward +infinity', () => {
    expect(celsiusToRoundedFahrenheit(18.3)).toBe(65); // 64.94°F
    expect(celsiusToRoundedFahrenheit(17.8)).toBe(64); // 64.04°F
    expect(celsiusToRoundedFahrenheit(19.0)).toBe(66); // 66.20°F
    expect(celsiusToRoundedFahrenheit(-22.5)).toBe(-8); // -8.50°F exact half -> -8
    expect(celsiusToRoundedFahrenheit(0.0)).toBe(32);
    expect(roundForUnit(18.3, 'F')).toBe(65);
    expect(roundForUnit(16.5, 'C')).toBe(17);
  });
});

describe('parseMetarLine & SPECI exclusion', () => {
  it('prefers 8-digit T-remark temperature in tenths of °C (positive and negative)', () => {
    const pos = parseMetarLine('METAR KLGA 181751Z 20005KT 10SM FEW030 14/02 A3016 RMK AO2 SLP214 T01390133');
    expect(pos.isSpeci).toBe(false);
    expect(pos.icao).toBe('KLGA');
    expect(pos.dayOfMonth).toBe(18);
    expect(pos.hourUtc).toBe(17);
    expect(pos.minuteUtc).toBe(51);
    expect(pos.tempC).toBeCloseTo(13.9, 6);
    expect(pos.tempSource).toBe('remark_t');

    const neg = parseMetarLine('METAR KORD 181251Z 30007KT 10SM CLR M02/M03 A3013 RMK AO2 SLP205 T10171022');
    expect(neg.isSpeci).toBe(false);
    expect(neg.tempC).toBeCloseTo(-1.7, 6);
    expect(neg.tempSource).toBe('remark_t');
  });

  it('falls back to whole-degree body TT/DD when T-remark is absent', () => {
    const warm = parseMetarLine('METAR LFPB 181330Z AUTO 19013KT 9999 OVC021 18/12 Q0997');
    expect(warm.isSpeci).toBe(false);
    expect(warm.tempC).toBe(18);
    expect(warm.tempSource).toBe('body');

    const cold = parseMetarLine('METAR RKSI 181330Z 35009KT CAVOK M11/M17 Q1034 NOSIG');
    expect(cold.tempC).toBe(-11);
    expect(cold.tempSource).toBe('body');

    const negZero = parseMetarLine('METAR LEMD 180600Z 35003KT CAVOK M00/M02 Q1028 NOSIG');
    expect(negZero.tempC).toBe(0);

    const missingDew = parseMetarLine('METAR EGLC 181220Z AUTO 20006KT 9999 09/// Q1010');
    expect(missingDew.tempC).toBe(9);
  });

  it('identifies SPECI lines and treats COR or unlabeled lines as routine', () => {
    const speci = parseMetarLine('SPECI KLGA 181815Z 20012KT 10SM SCT025 17/05 A3010 RMK AO2 T01720050');
    expect(speci.isSpeci).toBe(true);
    expect(speci.tempC).toBeCloseTo(17.2, 6);

    const cor = parseMetarLine('COR SAEZ 181500Z 02005KT CAVOK 27/19 Q1008 NOSIG');
    expect(cor.isSpeci).toBe(false);
    expect(cor.icao).toBe('SAEZ');
    expect(cor.tempC).toBe(27);

    const unlabeled = parseMetarLine('EGLC 181350Z AUTO 20006KT 9999 NCD 11/09 Q1020');
    expect(unlabeled.isSpeci).toBe(false);
    expect(unlabeled.icao).toBe('EGLC');
    expect(unlabeled.tempC).toBe(11);
  });

  it('disregards observations with missing temperature groups (/////)', () => {
    const missing = parseMetarLine('METAR EGLC 181320Z AUTO 20006KT 9999 SCT015/// ///// Q1012');
    expect(missing.tempC).toBeNull();
    expect(missing.tempSource).toBeNull();
  });
});

describe('localDateKey, inferMetarUtcDate, and dailyMaxFromObservations', () => {
  it('converts UTC timestamps to DST-aware station local dates', () => {
    // 2026-12-19T03:51Z is still 2026-12-18 22:51 EST in New York, but already 2026-12-19 12:51 JST in Tokyo.
    const dt = new Date('2026-12-19T03:51:00Z');
    expect(localDateKey(dt, 'America/New_York')).toBe('2026-12-18');
    expect(localDateKey(dt, 'Asia/Tokyo')).toBe('2026-12-19');
    expect(localDateKey(dt, 'Europe/London')).toBe('2026-12-19');
  });

  it('handles month rollover safely when inferring UTC timestamps from raw feed', () => {
    const parsed = parseMetarLine('METAR EGLC 312350Z AUTO 20006KT 9999 08/06 Q1012');
    const inferred = inferMetarUtcDate(parsed, new Date('2026-04-01T02:00:00Z'));
    expect(inferred?.toISOString()).toBe('2026-03-31T23:50:00.000Z');
  });

  it('excludes hotter SPECI observations and detects next-day routine METAR finality', () => {
    const feed = [
      'METAR KLGA 181751Z 20005KT 10SM CLR 08/M02 A3010 RMK AO2 T00831017', // 8.3°C = 46.94°F -> 47°F (Dec 18 12:51 EST)
      'SPECI KLGA 181815Z 20010KT 10SM SCT040 11/00 A3009 RMK AO2 T01110000', // 11.1°C = 52°F (SPECI -> MUST IGNORE!)
      'METAR KLGA 181851Z 20005KT 10SM CLR 09/M01 A3010 RMK AO2 T00891011', // 8.9°C = 48.02°F -> 48°F (Dec 18 13:51 EST)
      'METAR KLGA 190351Z 20005KT 10SM CLR 05/M02 A3012 RMK AO2 T00501022', // Dec 18 22:51 EST (still Dec 18!)
      'METAR KLGA 190551Z 20005KT 10SM CLR 04/M02 A3012 RMK AO2 T00441022', // Dec 19 00:51 EST (next local day!)
    ].join('\n');

    const obs = parseRawMetarFeed(feed, new Date('2026-12-19T08:00:00Z'));
    const summary = dailyMaxFromObservations(obs, '2026-12-18', 'America/New_York', 'F');

    expect(summary.routineCount).toBe(3);
    expect(summary.speciExcludedCount).toBe(1);
    expect(summary.maxTempC).toBeCloseTo(8.9, 6);
    expect(summary.settlementValue).toBe(48); // NOT 52 from SPECI!
    expect(summary.hasNextDayObservation).toBe(true);
  });
});
