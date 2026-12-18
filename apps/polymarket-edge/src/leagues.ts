export interface League {
  key: string;
  name: string;
  /** Polymarket Gamma `series_id` (from GET /sports). */
  polymarketSeriesId: string;
  /** The Odds API sport key. */
  oddsSportKey: string;
  /** Soccer moneyline is 1X2: three Yes/No markets per game. */
  threeWay: boolean;
  /** Kalshi series ticker for single-game winner markets. */
  kalshiSeries: string;
  /** Kalshi series for full-game spread and total markets, where they exist. */
  kalshiSpreadSeries?: string;
  kalshiTotalSeries?: string;
}

export const LEAGUES: Record<string, League> = {
  nba: { key: 'nba', name: 'NBA', polymarketSeriesId: '10345', oddsSportKey: 'basketball_nba', threeWay: false, kalshiSeries: 'KXNBAGAME', kalshiSpreadSeries: 'KXNBASPREAD', kalshiTotalSeries: 'KXNBATOTAL' },
  nfl: { key: 'nfl', name: 'NFL', polymarketSeriesId: '12185', oddsSportKey: 'americanfootball_nfl', threeWay: false, kalshiSeries: 'KXNFLGAME', kalshiSpreadSeries: 'KXNFLSPREAD', kalshiTotalSeries: 'KXNFLTOTAL' },
  epl: { key: 'epl', name: 'Premier League', polymarketSeriesId: '10188', oddsSportKey: 'soccer_epl', threeWay: true, kalshiSeries: 'KXEPLGAME', kalshiSpreadSeries: 'KXEPLSPREAD', kalshiTotalSeries: 'KXEPLTOTAL' },
  laliga: { key: 'laliga', name: 'LaLiga', polymarketSeriesId: '10193', oddsSportKey: 'soccer_spain_la_liga', threeWay: true, kalshiSeries: 'KXLALIGAGAME', kalshiSpreadSeries: 'KXLALIGASPREAD', kalshiTotalSeries: 'KXLALIGATOTAL' },
  bundesliga: { key: 'bundesliga', name: 'Bundesliga', polymarketSeriesId: '10194', oddsSportKey: 'soccer_germany_bundesliga', threeWay: true, kalshiSeries: 'KXBUNDESLIGAGAME', kalshiSpreadSeries: 'KXBUNDESLIGASPREAD', kalshiTotalSeries: 'KXBUNDESLIGATOTAL' },
  seriea: { key: 'seriea', name: 'Serie A', polymarketSeriesId: '10203', oddsSportKey: 'soccer_italy_serie_a', threeWay: true, kalshiSeries: 'KXSERIEAGAME', kalshiSpreadSeries: 'KXSERIEASPREAD', kalshiTotalSeries: 'KXSERIEATOTAL' },
  ligue1: { key: 'ligue1', name: 'Ligue 1', polymarketSeriesId: '10195', oddsSportKey: 'soccer_france_ligue_one', threeWay: true, kalshiSeries: 'KXLIGUE1GAME', kalshiSpreadSeries: 'KXLIGUE1SPREAD', kalshiTotalSeries: 'KXLIGUE1TOTAL' },
  ucl: { key: 'ucl', name: 'UEFA Champions League', polymarketSeriesId: '10204', oddsSportKey: 'soccer_uefa_champs_league', threeWay: true, kalshiSeries: 'KXUCLGAME', kalshiSpreadSeries: 'KXUCLSPREAD', kalshiTotalSeries: 'KXUCLTOTAL' },
};

/**
 * Leagues for the newer strategies only (EXTRA_LEAGUES). Each has single-game markets on Polymarket and
 * Kalshi and a Pinnacle line on The Odds API (checked 3 Dec 2026). NCAA basketball is the "cbb" series on
 * Polymarket; its "ncaab" series is empty. EuroLeague has no Kalshi spread/total markets.
 */
export const EXTRA_LEAGUES: Record<string, League> = {
  nhl: { key: 'nhl', name: 'NHL', polymarketSeriesId: '10346', oddsSportKey: 'icehockey_nhl', threeWay: false, kalshiSeries: 'KXNHLGAME', kalshiSpreadSeries: 'KXNHLSPREAD', kalshiTotalSeries: 'KXNHLTOTAL' },
  ncaab: { key: 'ncaab', name: 'NCAA Basketball', polymarketSeriesId: '10470', oddsSportKey: 'basketball_ncaab', threeWay: false, kalshiSeries: 'KXNCAAMBGAME', kalshiSpreadSeries: 'KXNCAAMBSPREAD', kalshiTotalSeries: 'KXNCAAMBTOTAL' },
  ncaaf: { key: 'ncaaf', name: 'NCAA Football', polymarketSeriesId: '12756', oddsSportKey: 'americanfootball_ncaaf', threeWay: false, kalshiSeries: 'KXNCAAFGAME', kalshiSpreadSeries: 'KXNCAAFSPREAD', kalshiTotalSeries: 'KXNCAAFTOTAL' },
  uel: { key: 'uel', name: 'UEFA Europa League', polymarketSeriesId: '10209', oddsSportKey: 'soccer_uefa_europa_league', threeWay: true, kalshiSeries: 'KXUELGAME', kalshiSpreadSeries: 'KXUELSPREAD', kalshiTotalSeries: 'KXUELTOTAL' },
  euroleague: { key: 'euroleague', name: 'EuroLeague', polymarketSeriesId: '10371', oddsSportKey: 'basketball_euroleague', threeWay: false, kalshiSeries: 'KXEUROLEAGUEGAME' },
};

/**
 * Minor leagues for the $3,000 h2h-only paper-trading experiment (MINOR_LEAGUES).
 * Verified live against Polymarket Gamma (/sports), Kalshi (/series), and The Odds API v4.
 * Intentionally omits kalshiSpreadSeries/kalshiTotalSeries: h2h only (1 credit/call).
 */
export const MINOR_LEAGUES: Record<string, League> = {
  championship: { key: 'championship', name: 'EFL Championship', polymarketSeriesId: '10355', oddsSportKey: 'soccer_efl_champ', threeWay: true, kalshiSeries: 'KXEFLCHAMPIONSHIPGAME' },
  turkey: { key: 'turkey', name: 'Turkey Süper Lig', polymarketSeriesId: '10292', oddsSportKey: 'soccer_turkey_super_league', threeWay: true, kalshiSeries: 'KXSUPERLIGGAME' },
  scotland: { key: 'scotland', name: 'Scottish Premiership', polymarketSeriesId: '10674', oddsSportKey: 'soccer_spl', threeWay: true, kalshiSeries: 'KXSCOTTISHPREMGAME' },
  aleague: { key: 'aleague', name: 'A-League', polymarketSeriesId: '10438', oddsSportKey: 'soccer_australia_aleague', threeWay: true, kalshiSeries: 'KXALEAGUEGAME' },
  saudi: { key: 'saudi', name: 'Saudi Pro League', polymarketSeriesId: '10361', oddsSportKey: 'soccer_saudi_arabia_pro_league', threeWay: true, kalshiSeries: 'KXSAUDIPLGAME' },
  bundesliga2: { key: 'bundesliga2', name: 'Bundesliga 2', polymarketSeriesId: '10670', oddsSportKey: 'soccer_germany_bundesliga2', threeWay: true, kalshiSeries: 'KXBUNDESLIGA2GAME' },
  eredivisie: { key: 'eredivisie', name: 'Eredivisie', polymarketSeriesId: '10286', oddsSportKey: 'soccer_netherlands_eredivisie', threeWay: true, kalshiSeries: 'KXEREDIVISIEGAME' },
  laliga2: { key: 'laliga2', name: 'LaLiga 2', polymarketSeriesId: '10672', oddsSportKey: 'soccer_spain_segunda_division', threeWay: true, kalshiSeries: 'KXLALIGA2GAME' },
  primeira: { key: 'primeira', name: 'Primeira Liga', polymarketSeriesId: '10330', oddsSportKey: 'soccer_portugal_primeira_liga', threeWay: true, kalshiSeries: 'KXLIGAPORTUGALGAME' },
  wncaab: { key: 'wncaab', name: "NCAA Women's Basketball", polymarketSeriesId: '10471', oddsSportKey: 'basketball_wncaab', threeWay: false, kalshiSeries: 'KXNCAAWBGAME' },
};

export const DEFAULT_MINOR_LEAGUE_KEYS: readonly string[] = [
  'championship',
  'turkey',
  'scotland',
  'aleague',
  'saudi',
  'bundesliga2',
  'eredivisie',
  'laliga2',
  'primeira',
];

export function resolveMinorLeagues(keys: readonly string[]): League[] {
  const out: League[] = [];
  for (const k of keys) {
    const league = MINOR_LEAGUES[k.trim().toLowerCase()];
    if (!league) throw new Error(`Unknown minor league "${k}". Valid: ${Object.keys(MINOR_LEAGUES).join(', ')}`);
    if (!out.includes(league)) out.push(league);
  }
  return out;
}

export function resolveExtraLeagues(keys: readonly string[]): League[] {
  const out: League[] = [];
  for (const k of keys) {
    const league = EXTRA_LEAGUES[k.trim().toLowerCase()];
    if (!league) throw new Error(`Unknown extra league "${k}". Valid: ${Object.keys(EXTRA_LEAGUES).join(', ')}`);
    if (!out.includes(league)) out.push(league);
  }
  return out;
}

export function resolveLeagues(keys: readonly string[]): League[] {
  return keys.map((k) => {
    const league = LEAGUES[k.trim().toLowerCase()];
    if (!league) throw new Error(`Unknown league "${k}". Valid: ${Object.keys(LEAGUES).join(', ')}`);
    return league;
  });
}
