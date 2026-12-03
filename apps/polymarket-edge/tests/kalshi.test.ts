import { describe, expect, it } from 'vitest';
import type { KalshiEvent, KalshiMarket, KalshiMilestone } from '../src/clients/kalshi.js';
import { kalshiBook, kalshiFees, kalshiPrints, kalshiSettlement, parseKalshiEvent, splitKalshiToken } from '../src/kalshi/parse.js';
import { LEAGUES } from '../src/leagues.js';
import { matchGames } from '../src/matching/match.js';
import type { OddsEvent } from '../src/types.js';

const market = (ticker: string, yesSub: string, over: Partial<KalshiMarket> = {}): KalshiMarket => ({
  ticker,
  event_ticker: ticker.split('-').slice(0, 2).join('-'),
  title: `${yesSub} wins`,
  yes_sub_title: yesSub,
  status: 'active',
  yes_ask_dollars: 0.22,
  no_ask_dollars: 0.8,
  yes_bid_dollars: 0.2,
  no_bid_dollars: 0.78,
  price_ranges: [{ start: 0, end: 1, step: 0.01 }],
  result: '',
  settlement_value_dollars: null,
  ...over,
});

const nba: KalshiEvent = {
  event_ticker: 'KXNBAGAME-26DEC03WASMIA',
  series_ticker: 'KXNBAGAME',
  title: 'Washington vs Miami',
  markets: [market('KXNBAGAME-26DEC03WASMIA-WAS', 'Washington'), market('KXNBAGAME-26DEC03WASMIA-MIA', 'Miami', { yes_ask_dollars: 0.8, no_ask_dollars: 0.22 })],
};
const nbaMilestone: KalshiMilestone = { title: 'WAS Wizards at MIA Heat', start_date: '2026-12-04T00:30:00Z', primary_event_tickers: ['KXNBAGAME-26DEC03WASMIA', 'KXNBASPREAD-26DEC03WASMIA'] };
const fees = kalshiFees({ feeType: 'quadratic_with_maker_fees', feeMultiplier: 1 });

describe('kalshiFees', () => {
  it('follows the published quadratic schedule: 7% taker, 1.75% maker when the series charges makers', () => {
    expect(fees).toEqual({ taker: { rate: 0.07, exponent: 1 }, maker: { rate: 0.0175, exponent: 1 } });
    expect(kalshiFees({ feeType: 'quadratic', feeMultiplier: 0.5 })).toEqual({ taker: { rate: 0.035, exponent: 1 }, maker: { rate: 0, exponent: 1 } });
  });
});

describe('parseKalshiEvent', () => {
  it('turns a two-way game into YES/NO tokens with full team names from the milestone', () => {
    const g = parseKalshiEvent(nba, nbaMilestone, fees, LEAGUES.nba!)!;
    expect(g).toMatchObject({ eventId: 'KXNBAGAME-26DEC03WASMIA', league: 'nba', startTime: '2026-12-04T00:30:00.000Z', title: 'Washington vs Miami' });
    expect(g.teams).toEqual([{ name: 'Washington Wizards', alias: 'Wizards' }, { name: 'Miami Heat', alias: 'Heat' }]);
    expect(g.tokens).toHaveLength(4);
    expect(g.tokens[0]).toMatchObject({ tokenId: 'KXNBAGAME-26DEC03WASMIA-WAS:yes', marketId: 'KXNBAGAME-26DEC03WASMIA-WAS', conditionId: 'KXNBAGAME-26DEC03WASMIA-WAS', outcomeIndex: 0, negate: false, gammaAsk: 0.22, selection: { kind: 'team', teamIndex: 0 }, tickSize: 0.01, minOrderSize: 1, sizeStep: 1, feeRoundingUsd: 0.01 });
    expect(g.tokens[1]).toMatchObject({ tokenId: 'KXNBAGAME-26DEC03WASMIA-WAS:no', outcomeIndex: 1, negate: true, gammaAsk: 0.8 });
  });

  it('maps abbreviations that only prefix the ticker suffix (LA -> LAR) and strips the disambiguating letter', () => {
    const nfl: KalshiEvent = { event_ticker: 'KXNFLGAME-26DEC03KCLAR', series_ticker: 'KXNFLGAME', title: 'Kansas City vs Los Angeles R', markets: [market('KXNFLGAME-26DEC03KCLAR-LAR', 'Los Angeles R'), market('KXNFLGAME-26DEC03KCLAR-KC', 'Kansas City')] };
    const g = parseKalshiEvent(nfl, { title: 'KC Chiefs at LA Rams', start_date: '2026-12-04T01:15:00Z', primary_event_tickers: [nfl.event_ticker] }, fees, LEAGUES.nfl!)!;
    expect(g.teams.map((t) => t.name)).toEqual(['Los Angeles Rams', 'Kansas City Chiefs']);
  });

  it('handles 1X2 soccer with a Tie market and plain-name milestones', () => {
    const epl: KalshiEvent = { event_ticker: 'KXEPLGAME-26DEC05CFCLFC', series_ticker: 'KXEPLGAME', title: 'Chelsea vs Liverpool', markets: [market('KXEPLGAME-26DEC05CFCLFC-CFC', 'Chelsea'), market('KXEPLGAME-26DEC05CFCLFC-TIE', 'Tie'), market('KXEPLGAME-26DEC05CFCLFC-LFC', 'Liverpool')] };
    const g = parseKalshiEvent(epl, { title: 'Chelsea vs Liverpool', start_date: '2026-12-05T12:30:00Z', primary_event_tickers: [epl.event_ticker] }, fees, LEAGUES.epl!)!;
    expect(g.teams).toEqual([{ name: 'Chelsea' }, { name: 'Liverpool' }]);
    expect(g.tokens.filter((t) => t.selection.kind === 'draw')).toHaveLength(2);
  });

  it('fails closed on unexpected shapes', () => {
    expect(parseKalshiEvent(nba, undefined, fees, LEAGUES.nba!)).toBeNull();
    expect(parseKalshiEvent(nba, { ...nbaMilestone, start_date: null }, fees, LEAGUES.nba!)).toBeNull();
    expect(parseKalshiEvent({ ...nba, markets: [nba.markets[0]!] }, nbaMilestone, fees, LEAGUES.nba!)).toBeNull();
    expect(parseKalshiEvent(nba, nbaMilestone, fees, LEAGUES.epl!)).toBeNull();
    const twoTies = { ...nba, markets: [market('X-1-TIE', 'Tie'), market('X-1-TIF', 'Tie'), market('X-1-A', 'A')] };
    expect(parseKalshiEvent(twoTies, nbaMilestone, fees, LEAGUES.epl!)).toBeNull();
  });

  it('marks closed markets as not accepting orders and drops impossible asks', () => {
    const closed = { ...nba, markets: nba.markets.map((m) => ({ ...m, status: 'closed', yes_ask_dollars: 0, no_ask_dollars: 1 })) };
    const g = parseKalshiEvent(closed, nbaMilestone, fees, LEAGUES.nba!)!;
    expect(g.tokens.every((t) => !t.acceptingOrders && t.gammaAsk === null)).toBe(true);
  });

  it('matches against Pinnacle names like a Polymarket game', () => {
    const g = parseKalshiEvent(nba, nbaMilestone, fees, LEAGUES.nba!)!;
    const odds: OddsEvent = { id: 'o1', sportKey: 'basketball_nba', commenceTime: '2026-12-04T00:40:00Z', homeTeam: 'Miami Heat', awayTeam: 'Washington Wizards', bookmaker: 'pinnacle', bookmakerLastUpdate: null, outcomes: [] };
    const [m] = matchGames([g], [odds]);
    expect(m?.teamMap).toEqual(['Washington Wizards', 'Miami Heat']);
  });
});

describe('kalshiBook', () => {
  const raw = { yes_dollars: [[0.19, 300], [0.2, 650]] as [number, number][], no_dollars: [[0.77, 100], [0.78, 400]] as [number, number][] };
  it('derives asks from the opposite side bids (YES ask = 1 - NO bid)', () => {
    const yes = kalshiBook('T-1-A:yes', raw);
    expect(yes.bids[0]).toEqual({ price: 0.2, size: 650 });
    expect(yes.asks).toEqual([{ price: 0.22, size: 400 }, { price: 0.23, size: 100 }]);
    const no = kalshiBook('T-1-A:no', raw);
    expect(no.bids[0]).toEqual({ price: 0.78, size: 400 });
    expect(no.asks[0]).toEqual({ price: 0.8, size: 650 });
    expect(kalshiBook('T-1-A:no', {}).asks).toEqual([]);
  });
});

describe('splitKalshiToken', () => {
  it('parses and validates token ids', () => {
    expect(splitKalshiToken('KX-1-A:no')).toEqual({ ticker: 'KX-1-A', side: 'no' });
    expect(() => splitKalshiToken('KX-1-A')).toThrow(/token/);
  });
});

describe('kalshiPrints', () => {
  it('maps public trades onto the side we bid on', () => {
    const trades = [{ ticker: 'T', trade_id: 'a', created_time: '2026-12-03T23:30:08.054Z', count_fp: 64.65, yes_price_dollars: 0.22, no_price_dollars: 0.78 }];
    expect(kalshiPrints(trades, 'yes')).toEqual([{ ts: Date.parse('2026-12-03T23:30:08Z') / 1000, price: 0.22, size: 64.65 }]);
    expect(kalshiPrints(trades, 'no')[0]!.price).toBe(0.78);
  });
});

describe('kalshiSettlement', () => {
  const trade = { shares: 10, cost: 2.4 };
  it('pays YES/NO from the final result, or the fair settlement value of a voided game', () => {
    expect(kalshiSettlement(market('T', 'A', { status: 'finalized', result: 'yes' }), 'yes', trade)).toEqual({ resolutionPrice: 1, payout: 10, pnl: 7.6 });
    expect(kalshiSettlement(market('T', 'A', { status: 'finalized', result: 'yes' }), 'no', trade)).toEqual({ resolutionPrice: 0, payout: 0, pnl: -2.4 });
    expect(kalshiSettlement(market('T', 'A', { status: 'settled', result: 'no' }), 'no', trade)?.payout).toBe(10);
    expect(kalshiSettlement(market('T', 'A', { status: 'finalized', result: 'void', settlement_value_dollars: 0.5 }), 'no', trade)?.payout).toBe(5);
  });

  it('waits while the market is still open', () => {
    expect(kalshiSettlement(market('T', 'A', { status: 'active' }), 'yes', trade)).toBeNull();
    expect(kalshiSettlement(market('T', 'A', { status: 'finalized', result: '' }), 'yes', trade)).toBeNull();
  });
});
