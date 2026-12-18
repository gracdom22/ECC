import { z } from 'zod';
import { parseRefreshTiers, type RefreshTier } from './budget.js';
import { DEFAULT_MINOR_LEAGUE_KEYS, resolveExtraLeagues, resolveLeagues, resolveMinorLeagues, type League } from './leagues.js';
import type { StrategyConfig } from './engine/signals.js';
import type { RiskLimits } from './engine/risk.js';
import { INCLUDED_WEATHER_STATION_KEYS } from './weather/calibrationData.js';
import type { WeatherConfig } from './weather/runner.js';
import { resolveWeatherStations } from './weather/stations.js';

const bool = z
  .string()
  .optional()
  .transform((v) => (v === undefined ? undefined : ['1', 'true', 'yes', 'on'].includes(v.trim().toLowerCase())));
const num = (def: number, min: number, max: number) => z.coerce.number().min(min).max(max).default(def);
const optionalSecret = z
  .string()
  .optional()
  .transform((v) => (v && v.trim() ? v.trim() : undefined));

const EnvSchema = z.object({
  PORT: num(8080, 1, 65535),
  LEAGUES: z.string().default('nba,nfl,epl,laliga,bundesliga,seriea,ligue1,ucl'),
  EXTRA_LEAGUES: z.string().default(''),
  SCAN_INTERVAL_MIN: num(10, 1, 1440),
  POLY_LOOKAHEAD_HOURS: num(48, 1, 336),

  ODDS_API_KEY: optionalSecret,
  ODDS_REGION: z.string().default('eu'),
  ODDS_BOOKMAKER: z.string().default('pinnacle'),
  ODDS_LOOKAHEAD_HOURS: num(24, 1, 168),
  ODDS_REFRESH_HOURS: num(6, 0.25, 168),
  ODDS_MONTHLY_BUDGET: num(500, 0, 5_000_000),
  ODDS_RESERVE: num(5, 0, 1_000_000),
  ODDS_BURST_DAYS: num(2, 0, 31),
  ODDS_MIN_REFRESH_HOURS: num(2, 0.25, 168),
  CLOSING_WINDOW_MIN: num(20, 0, 240),
  ODDS_REFRESH_TIERS: z.string().default(''),
  LINE_MARKETS_ENABLED: bool,
  PUSH_PROB_MAX: num(0.1, 0, 0.5),
  DEVIG_METHOD: z.enum(['multiplicative', 'power', 'shin']).default('power'),
  MATCH_TIME_TOLERANCE_MIN: num(180, 5, 1440),

  SUPABASE_URL: z.string().url().default('https://ylhojqettwscqrobjtze.supabase.co'),
  SUPABASE_SECRET_KEY: optionalSecret,

  PAPER_TRADING_ENABLED: bool,
  BANKROLL_START: num(1000, 1, 1_000_000),
  KELLY_FRACTION: num(0.25, 0, 1),
  MAX_STAKE_PCT: num(0.02, 0, 0.5),
  MAX_STAKE_USD: num(25, 0, 1_000_000),
  MIN_STAKE_USD: num(1, 0, 1_000_000),
  MIN_EDGE: num(0.02, 0, 1),
  MAX_EDGE: num(0.15, 0, 10),
  MAX_SPREAD: num(0.05, 0, 1),
  MIN_MINUTES_TO_START: num(15, 0, 10_000),
  MAX_ODDS_AGE_MIN: num(360, 1, 100_000),
  MAX_OPEN_EXPOSURE_PCT: num(0.25, 0, 1),
  MAX_DAILY_LOSS_PCT: num(0.05, 0, 1),
  MAX_DRAWDOWN_PCT: num(0.3, 0, 1),
  MAX_TRADES_PER_DAY: num(20, 0, 10_000),

  STRATEGY_PM_TAKER_PLUS_ENABLED: bool,
  STRATEGY_PM_MAKER_ENABLED: bool,
  STRATEGY_KALSHI_TAKER_ENABLED: bool,
  STRATEGY_KALSHI_MAKER_ENABLED: bool,
  STRATEGY_BANKROLL_START: num(1000, 1, 1_000_000),
  MAKER_MAX_BELOW_BID: num(0.02, 0, 1),

  MINOR_LEAGUES_ENABLED: bool,
  MINOR_LEAGUES: z.string().default(DEFAULT_MINOR_LEAGUE_KEYS.join(',')),
  MINOR_BANKROLL_START: num(3000, 1, 1_000_000),
  MINOR_MAX_STAKE_PCT: num(0.02, 0, 0.5),
  MINOR_MAX_STAKE_USD: num(60, 0, 1_000_000),
  MINOR_MIN_STAKE_USD: num(10, 0, 1_000_000),
  MINOR_MAX_SLIPPAGE: num(0.01, 0, 0.1),
  STRATEGY_MINOR_PM_TAKER_ENABLED: bool,
  STRATEGY_MINOR_PM_MAKER_ENABLED: bool,
  STRATEGY_MINOR_KALSHI_TAKER_ENABLED: bool,
  STRATEGY_MINOR_KALSHI_MAKER_ENABLED: bool,

  WEATHER_ENABLED: bool,
  WEATHER_STATIONS: z.string().default(INCLUDED_WEATHER_STATION_KEYS.join(',')),
  WEATHER_BANKROLL_START: num(5000, 1, 1_000_000),
  WEATHER_KELLY_FRACTION: num(0.25, 0, 1),
  WEATHER_MAX_STAKE_PCT: num(0.015, 0, 0.5),
  WEATHER_MAX_STAKE_USD: num(60, 1, 1_000_000),
  WEATHER_MIN_STAKE_USD: num(10, 1, 1_000_000),
  WEATHER_MAX_CITY_DAY_EXPOSURE_USD: num(75, 1, 1_000_000),
  WEATHER_MAX_REGIONAL_EXPOSURE_USD: num(150, 1, 1_000_000),
  WEATHER_MAX_OPEN_EXPOSURE_PCT: num(0.25, 0, 1),
  WEATHER_MAX_DAILY_LOSS_PCT: num(0.05, 0, 1),
  WEATHER_MAX_DRAWDOWN_PCT: num(0.3, 0, 1),
  WEATHER_MAX_SLIPPAGE: num(0.01, 0, 0.1),
  WEATHER_MIN_EDGE: num(0.045, 0, 1),
  WEATHER_MAX_EDGE: num(0.25, 0, 1),
  WEATHER_MAX_SPREAD: num(0.08, 0, 1),
  WEATHER_MAKER_MAX_BELOW_BID: num(0.02, 0, 1),
  WEATHER_MIN_LEAD_HOURS: num(18, 0, 168),
  WEATHER_MAX_LEAD_HOURS: num(36, 1, 168),
  WEATHER_MAKER_CANCEL_LEAD_HOURS: num(4, 0, 72),
  WEATHER_SCAN_INTERVAL_MIN: num(30, 1, 1440),
  STRATEGY_WEATHER_PM_TAKER_ENABLED: bool,
  STRATEGY_WEATHER_PM_MAKER_ENABLED: bool,

  DASHBOARD_PASSWORD: optionalSecret,
});

export interface AppConfig {
  port: number;
  leagues: League[];
  /** Leagues only the newer strategies trade (never the original taker). */
  extraLeagues: League[];
  scanIntervalMin: number;
  polyLookaheadHours: number;
  odds: {
    apiKey?: string;
    region: string;
    bookmaker: string;
    lookaheadHours: number;
    refreshHours: number;
    monthlyBudget: number;
    reserve: number;
    burstDays: number;
    minRefreshHours: number;
    /** Minutes before kickoff in which one extra fetch is made for games with an open bet. */
    closingWindowMin: number;
    /** Faster refreshes as kickoff nears; empty keeps the single refresh interval. */
    refreshTiers: RefreshTier[];
    /** Also request spreads and totals (each extra market costs one more credit per request). */
    lineMarkets: boolean;
  };
  matchTimeToleranceMin: number;
  supabase: { url: string; secretKey?: string };
  strategy: StrategyConfig;
  risk: RiskLimits;
  /** Extra strategies, each on its own virtual bankroll. The original taker is not affected by these. */
  strategies: {
    pmTakerPlus: boolean;
    pmMaker: boolean;
    kalshiTaker: boolean;
    kalshiMaker: boolean;
    startingBankroll: number;
    makerMaxBelowBid: number;
    /** Highest push chance assumed when pricing a whole-number spread or total. */
    pushProbMax: number;
  };
  /** Minor-league h2h-only paper-trading experiment ($3,000 virtual bankroll, depth-capped, queue-aware fills). */
  minor: {
    enabled: boolean;
    leagues: League[];
    startingBankroll: number;
    maxStakePct: number;
    maxStakeUsd: number;
    minStakeUsd: number;
    maxSlippage: number;
    pmTaker: boolean;
    pmMaker: boolean;
    kalshiTaker: boolean;
    kalshiMaker: boolean;
  };
  /** Isolated daily highest-temperature paper-trading experiment ($5,000 virtual bankroll, $0/mo free data). */
  weather: WeatherConfig;
  dashboardPassword?: string;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const parsed = EnvSchema.safeParse(env);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    throw new Error(`Invalid configuration: ${issues}`);
  }
  const e = parsed.data;
  const leagues = resolveLeagues(e.LEAGUES.split(',').filter((s) => s.trim()));
  const extraLeagues = resolveExtraLeagues(e.EXTRA_LEAGUES.split(',').filter((s) => s.trim())).filter((x) => !leagues.some((l) => l.key === x.key));
  const minorEnabled = e.MINOR_LEAGUES_ENABLED ?? false;
  const minorLeagues = minorEnabled
    ? resolveMinorLeagues(e.MINOR_LEAGUES.split(',').filter((s) => s.trim())).filter((x) => !leagues.some((l) => l.key === x.key) && !extraLeagues.some((l) => l.key === x.key))
    : [];
  const weatherEnabled = e.WEATHER_ENABLED ?? false;
  const calibratedStationSet = new Set(INCLUDED_WEATHER_STATION_KEYS);
  const weatherStations = resolveWeatherStations(
    e.WEATHER_STATIONS.split(',').filter((s) => s.trim()),
    calibratedStationSet,
  );
  return {
    port: e.PORT,
    leagues,
    extraLeagues,
    scanIntervalMin: e.SCAN_INTERVAL_MIN,
    polyLookaheadHours: e.POLY_LOOKAHEAD_HOURS,
    odds: {
      apiKey: e.ODDS_API_KEY,
      region: e.ODDS_REGION,
      bookmaker: e.ODDS_BOOKMAKER,
      lookaheadHours: e.ODDS_LOOKAHEAD_HOURS,
      refreshHours: e.ODDS_REFRESH_HOURS,
      monthlyBudget: e.ODDS_MONTHLY_BUDGET,
      reserve: e.ODDS_RESERVE,
      burstDays: e.ODDS_BURST_DAYS,
      minRefreshHours: e.ODDS_MIN_REFRESH_HOURS,
      closingWindowMin: e.CLOSING_WINDOW_MIN,
      refreshTiers: parseRefreshTiers(e.ODDS_REFRESH_TIERS),
      lineMarkets: e.LINE_MARKETS_ENABLED ?? false,
    },
    matchTimeToleranceMin: e.MATCH_TIME_TOLERANCE_MIN,
    supabase: { url: e.SUPABASE_URL, secretKey: e.SUPABASE_SECRET_KEY },
    strategy: {
      devigMethod: e.DEVIG_METHOD,
      minEdge: e.MIN_EDGE,
      maxEdge: e.MAX_EDGE,
      maxSpread: e.MAX_SPREAD,
      minMinutesToStart: e.MIN_MINUTES_TO_START,
      maxOddsAgeMin: e.MAX_ODDS_AGE_MIN,
      paperTradingEnabled: e.PAPER_TRADING_ENABLED ?? true,
      sizing: {
        kellyMultiplier: e.KELLY_FRACTION,
        maxStakePct: e.MAX_STAKE_PCT,
        maxStakeUsd: e.MAX_STAKE_USD,
        minStakeUsd: e.MIN_STAKE_USD,
      },
    },
    risk: {
      startingBankroll: e.BANKROLL_START,
      maxOpenExposurePct: e.MAX_OPEN_EXPOSURE_PCT,
      maxDailyLossPct: e.MAX_DAILY_LOSS_PCT,
      maxDrawdownPct: e.MAX_DRAWDOWN_PCT,
      maxTradesPerDay: e.MAX_TRADES_PER_DAY,
    },
    strategies: {
      pmTakerPlus: e.STRATEGY_PM_TAKER_PLUS_ENABLED ?? false,
      pmMaker: e.STRATEGY_PM_MAKER_ENABLED ?? false,
      kalshiTaker: e.STRATEGY_KALSHI_TAKER_ENABLED ?? false,
      kalshiMaker: e.STRATEGY_KALSHI_MAKER_ENABLED ?? false,
      startingBankroll: e.STRATEGY_BANKROLL_START,
      makerMaxBelowBid: e.MAKER_MAX_BELOW_BID,
      pushProbMax: e.PUSH_PROB_MAX,
    },
    minor: {
      enabled: minorEnabled,
      leagues: minorLeagues,
      startingBankroll: e.MINOR_BANKROLL_START,
      maxStakePct: e.MINOR_MAX_STAKE_PCT,
      maxStakeUsd: e.MINOR_MAX_STAKE_USD,
      minStakeUsd: e.MINOR_MIN_STAKE_USD,
      maxSlippage: e.MINOR_MAX_SLIPPAGE,
      pmTaker: minorEnabled && (e.STRATEGY_MINOR_PM_TAKER_ENABLED ?? true),
      pmMaker: minorEnabled && (e.STRATEGY_MINOR_PM_MAKER_ENABLED ?? true),
      kalshiTaker: minorEnabled && (e.STRATEGY_MINOR_KALSHI_TAKER_ENABLED ?? true),
      kalshiMaker: minorEnabled && (e.STRATEGY_MINOR_KALSHI_MAKER_ENABLED ?? true),
    },
    weather: {
      enabled: weatherEnabled,
      stations: weatherStations,
      startingBankroll: e.WEATHER_BANKROLL_START,
      kellyFraction: e.WEATHER_KELLY_FRACTION,
      maxStakePct: e.WEATHER_MAX_STAKE_PCT,
      maxStakeUsd: e.WEATHER_MAX_STAKE_USD,
      minStakeUsd: e.WEATHER_MIN_STAKE_USD,
      maxCityDayExposureUsd: e.WEATHER_MAX_CITY_DAY_EXPOSURE_USD,
      maxRegionalExposureUsd: e.WEATHER_MAX_REGIONAL_EXPOSURE_USD,
      maxOpenExposurePct: e.WEATHER_MAX_OPEN_EXPOSURE_PCT,
      maxDailyLossPct: e.WEATHER_MAX_DAILY_LOSS_PCT,
      maxDrawdownPct: e.WEATHER_MAX_DRAWDOWN_PCT,
      maxSlippage: e.WEATHER_MAX_SLIPPAGE,
      minEdge: e.WEATHER_MIN_EDGE,
      maxEdge: e.WEATHER_MAX_EDGE,
      maxSpread: e.WEATHER_MAX_SPREAD,
      makerMaxBelowBid: e.WEATHER_MAKER_MAX_BELOW_BID,
      minLeadHours: e.WEATHER_MIN_LEAD_HOURS,
      maxLeadHours: e.WEATHER_MAX_LEAD_HOURS,
      makerCancelLeadHours: e.WEATHER_MAKER_CANCEL_LEAD_HOURS,
      scanIntervalMin: e.WEATHER_SCAN_INTERVAL_MIN,
      paperTradingEnabled: e.PAPER_TRADING_ENABLED ?? true,
      takerEnabled: weatherEnabled && (e.STRATEGY_WEATHER_PM_TAKER_ENABLED ?? true),
      makerEnabled: weatherEnabled && (e.STRATEGY_WEATHER_PM_MAKER_ENABLED ?? true),
    },
    dashboardPassword: e.DASHBOARD_PASSWORD,
  };
}
