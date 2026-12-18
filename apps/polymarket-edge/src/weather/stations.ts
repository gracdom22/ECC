/**
 * Audited Polymarket daily highest-temperature stations.
 *
 * Every station below was verified against live Polymarket Gamma API event resolution rules
 * (Dec 18, 2026):
 *   - Exact airport ICAO code (e.g. KLGA for NYC, never KNYC; EGLC for London; LFPB for Paris)
 *   - Exact unit (°C vs °F) and rounding rule (round half-up toward +infinity)
 *   - Routine-METAR-only settlement from AviationWeather Center (SPECI explicitly excluded)
 *
 * Excluded during live rule audit:
 *   - Hong Kong (hong-kong-daily-weather): resolves via Hong Kong Observatory "Daily Extract"
 *     (0.1°C precision), NOT airport METAR. Excluded to prevent source mismatch.
 */

export type TempUnit = 'C' | 'F';

export type WeatherRegion =
  | 'europe_west'
  | 'europe_central'
  | 'europe_south'
  | 'east_asia_north'
  | 'east_asia_south'
  | 'southeast_asia'
  | 'na_northeast'
  | 'us_southeast'
  | 'us_south_central'
  | 'us_midwest'
  | 'us_west'
  | 'south_america';

export interface WeatherStation {
  /** Short slug key (e.g. "london", "nyc"). */
  key: string;
  /** Human-readable city name matching Polymarket titles. */
  city: string;
  /** Polymarket Gamma series ID for daily highest temperature. */
  seriesId: string;
  /** Polymarket Gamma series slug. */
  seriesSlug: string;
  /** Exact airport ICAO code from Polymarket resolution rules. */
  icao: string;
  /** Station identifier used by IEM ASOS/METAR historical archive. */
  iemStation: string;
  /** Exact airport name from Polymarket resolution rules. */
  airportName: string;
  /** Airport latitude (from AviationWeather station metadata). */
  lat: number;
  /** Airport longitude (from AviationWeather station metadata). */
  lon: number;
  /** IANA timezone for local calendar day boundary (DST-aware). */
  timezone: string;
  /** Polymarket bucket temperature unit. */
  unit: TempUnit;
  /** Geographic correlation cluster for daily regional exposure caps. */
  region: WeatherRegion;
  /** True for CONUS stations with NOAA HRRR / NBM / NWS coverage. */
  isUs: boolean;
}

export const ALL_CANDIDATE_STATIONS: readonly WeatherStation[] = [
  // International (14 verified METAR cities)
  {
    key: 'london',
    city: 'London',
    seriesId: '10006',
    seriesSlug: 'london-daily-weather',
    icao: 'EGLC',
    iemStation: 'EGLC',
    airportName: 'London City Airport',
    lat: 51.505,
    lon: 0.055,
    timezone: 'Europe/London',
    unit: 'C',
    region: 'europe_west',
    isUs: false,
  },
  {
    key: 'paris',
    city: 'Paris',
    seriesId: '11168',
    seriesSlug: 'paris-daily-weather',
    icao: 'LFPB',
    iemStation: 'LFPB',
    airportName: 'Paris-Le Bourget Airport',
    lat: 48.967,
    lon: 2.428,
    timezone: 'Europe/Paris',
    unit: 'C',
    region: 'europe_west',
    isUs: false,
  },
  {
    key: 'amsterdam',
    city: 'Amsterdam',
    seriesId: '11507',
    seriesSlug: 'amsterdam-daily-weather',
    icao: 'EHAM',
    iemStation: 'EHAM',
    airportName: 'Amsterdam Airport Schiphol',
    lat: 52.315,
    lon: 4.79,
    timezone: 'Europe/Amsterdam',
    unit: 'C',
    region: 'europe_west',
    isUs: false,
  },
  {
    key: 'madrid',
    city: 'Madrid',
    seriesId: '11345',
    seriesSlug: 'madrid-daily-weather',
    icao: 'LEMD',
    iemStation: 'LEMD',
    airportName: 'Adolfo Suarez Madrid-Barajas Airport',
    lat: 40.466,
    lon: -3.555,
    timezone: 'Europe/Madrid',
    unit: 'C',
    region: 'europe_south',
    isUs: false,
  },
  {
    key: 'milan',
    city: 'Milan',
    seriesId: '11343',
    seriesSlug: 'milan-daily-weather',
    icao: 'LIMC',
    iemStation: 'LIMC',
    airportName: 'Malpensa Intl Airport',
    lat: 45.631,
    lon: 8.728,
    timezone: 'Europe/Rome',
    unit: 'C',
    region: 'europe_south',
    isUs: false,
  },
  {
    key: 'munich',
    city: 'Munich',
    seriesId: '11272',
    seriesSlug: 'munich-daily-weather',
    icao: 'EDDM',
    iemStation: 'EDDM',
    airportName: 'Munich Airport',
    lat: 48.348,
    lon: 11.813,
    timezone: 'Europe/Berlin',
    unit: 'C',
    region: 'europe_central',
    isUs: false,
  },
  {
    key: 'warsaw',
    city: 'Warsaw',
    seriesId: '11342',
    seriesSlug: 'warsaw-daily-weather',
    icao: 'EPWA',
    iemStation: 'EPWA',
    airportName: 'Warsaw Chopin Airport',
    lat: 52.163,
    lon: 20.961,
    timezone: 'Europe/Warsaw',
    unit: 'C',
    region: 'europe_central',
    isUs: false,
  },
  {
    key: 'seoul',
    city: 'Seoul (Incheon)',
    seriesId: '10742',
    seriesSlug: 'seoul-daily-weather',
    icao: 'RKSI',
    iemStation: 'RKSI',
    airportName: 'Incheon Intl Airport',
    lat: 37.469,
    lon: 126.451,
    timezone: 'Asia/Seoul',
    unit: 'C',
    region: 'east_asia_north',
    isUs: false,
  },
  {
    key: 'tokyo',
    city: 'Tokyo',
    seriesId: '10740',
    seriesSlug: 'tokyo-daily-weather',
    icao: 'RJTT',
    iemStation: 'RJTT',
    airportName: 'Tokyo Haneda Airport',
    lat: 35.553,
    lon: 139.781,
    timezone: 'Asia/Tokyo',
    unit: 'C',
    region: 'east_asia_north',
    isUs: false,
  },
  {
    key: 'shanghai',
    city: 'Shanghai',
    seriesId: '10741',
    seriesSlug: 'shanghai-daily-weather',
    icao: 'ZSPD',
    iemStation: 'ZSPD',
    airportName: 'Shanghai Pudong International Airport',
    lat: 31.146,
    lon: 121.8,
    timezone: 'Asia/Shanghai',
    unit: 'C',
    region: 'east_asia_south',
    isUs: false,
  },
  {
    key: 'taipei',
    city: 'Taipei',
    seriesId: '11346',
    seriesSlug: 'taipei-daily-weather',
    icao: 'RCSS',
    iemStation: 'RCSS',
    airportName: 'Taipei Songshan Airport',
    lat: 25.069,
    lon: 121.552,
    timezone: 'Asia/Taipei',
    unit: 'C',
    region: 'east_asia_south',
    isUs: false,
  },
  {
    key: 'singapore',
    city: 'Singapore',
    seriesId: '11314',
    seriesSlug: 'singapore-daily-weather',
    icao: 'WSSS',
    iemStation: 'WSSS',
    airportName: 'Singapore Changi Airport',
    lat: 1.368,
    lon: 103.982,
    timezone: 'Asia/Singapore',
    unit: 'C',
    region: 'southeast_asia',
    isUs: false,
  },
  {
    key: 'toronto',
    city: 'Toronto',
    seriesId: '10743',
    seriesSlug: 'toronto-daily-weather',
    icao: 'CYYZ',
    iemStation: 'CYYZ',
    airportName: 'Toronto Pearson Intl Airport',
    lat: 43.679,
    lon: -79.629,
    timezone: 'America/Toronto',
    unit: 'C',
    region: 'na_northeast',
    isUs: false,
  },
  {
    key: 'buenos-aires',
    city: 'Buenos Aires',
    seriesId: '10744',
    seriesSlug: 'buenos-aires-daily-weather',
    icao: 'SAEZ',
    iemStation: 'SAEZ',
    airportName: 'Ministro Pistarini Intl Airport',
    lat: -34.822,
    lon: -58.536,
    timezone: 'America/Argentina/Buenos_Aires',
    unit: 'C',
    region: 'south_america',
    isUs: false,
  },

  // United States (6 top liquid verified METAR cities)
  {
    key: 'nyc',
    city: 'NYC',
    seriesId: '10005',
    seriesSlug: 'nyc-daily-weather',
    icao: 'KLGA',
    iemStation: 'LGA',
    airportName: 'LaGuardia Airport',
    lat: 40.7794,
    lon: -73.8803,
    timezone: 'America/New_York',
    unit: 'F',
    region: 'na_northeast',
    isUs: true,
  },
  {
    key: 'miami',
    city: 'Miami',
    seriesId: '10728',
    seriesSlug: 'miami-daily-weather',
    icao: 'KMIA',
    iemStation: 'MIA',
    airportName: 'Miami Intl Airport',
    lat: 25.7881,
    lon: -80.3169,
    timezone: 'America/New_York',
    unit: 'F',
    region: 'us_southeast',
    isUs: true,
  },
  {
    key: 'atlanta',
    city: 'Atlanta',
    seriesId: '10739',
    seriesSlug: 'atlanta-daily-weather',
    icao: 'KATL',
    iemStation: 'ATL',
    airportName: 'Hartsfield-Jackson International Airport',
    lat: 33.6297,
    lon: -84.4422,
    timezone: 'America/New_York',
    unit: 'F',
    region: 'us_southeast',
    isUs: true,
  },
  {
    key: 'dallas',
    city: 'Dallas',
    seriesId: '10727',
    seriesSlug: 'dallas-daily-weather',
    icao: 'KDAL',
    iemStation: 'DAL',
    airportName: 'Dallas Love Field',
    lat: 32.8384,
    lon: -96.8358,
    timezone: 'America/Chicago',
    unit: 'F',
    region: 'us_south_central',
    isUs: true,
  },
  {
    key: 'chicago',
    city: 'Chicago',
    seriesId: '10726',
    seriesSlug: 'chicago-daily-weather',
    icao: 'KORD',
    iemStation: 'ORD',
    airportName: "Chicago O'Hare Intl Airport",
    lat: 41.9602,
    lon: -87.9316,
    timezone: 'America/Chicago',
    unit: 'F',
    region: 'us_midwest',
    isUs: true,
  },
  {
    key: 'los-angeles',
    city: 'Los Angeles',
    seriesId: '11370',
    seriesSlug: 'los-angeles-daily-weather',
    icao: 'KLAX',
    iemStation: 'LAX',
    airportName: 'Los Angeles International Airport',
    lat: 33.9382,
    lon: -118.3866,
    timezone: 'America/Los_Angeles',
    unit: 'F',
    region: 'us_west',
    isUs: true,
  },
];

export const WEATHER_STATIONS_BY_KEY: Readonly<Record<string, WeatherStation>> = Object.fromEntries(
  ALL_CANDIDATE_STATIONS.map((s) => [s.key, s]),
);

export const WEATHER_STATIONS_BY_ICAO: Readonly<Record<string, WeatherStation>> = Object.fromEntries(
  ALL_CANDIDATE_STATIONS.map((s) => [s.icao, s]),
);

export function resolveWeatherStations(keys: readonly string[], allowedKeys?: ReadonlySet<string>): WeatherStation[] {
  const out: WeatherStation[] = [];
  const seen = new Set<string>();
  for (const raw of keys) {
    const key = raw.trim().toLowerCase();
    if (!key || seen.has(key)) continue;
    const station = WEATHER_STATIONS_BY_KEY[key];
    if (!station) throw new Error(`Unknown weather station "${raw}". Valid keys: ${ALL_CANDIDATE_STATIONS.map((s) => s.key).join(', ')}`);
    if (allowedKeys && !allowedKeys.has(station.key)) continue;
    seen.add(key);
    out.push(station);
  }
  return out;
}
