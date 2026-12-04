import { describe, expect, it } from 'vitest';
import type { KalshiEvent, KalshiMarket } from '../src/clients/kalshi.js';
import { kalshiFees, parseKalshiEvent } from '../src/kalshi/parse.js';
import { parseKalshiLines } from '../src/kalshi/lines.js';
import { LEAGUES } from '../src/leagues.js';
import { allTokens, fairBooksFor, fairKeyFor, lineFairBook, lineKey, marketTypeOf, strategyFairProb } from '../src/lines/fair.js';
import { matchGames, type GameMatch } from '../src/matching/match.js';
import { parseGame } from '../src/polymarket/parse.js';
import { parsePolymarketLines } from '../src/polymarket/lines.js';
import { selectionLabel } from '../src/engine/screen.js';
import type { LineOutcome, OddsEvent, PmGame } from '../src/types.js';
import { gammaMarket, nbaEvent, oddsEvent } from './fixtures.js';

const START = '2026-12-04T00:30:00Z';

function pmNbaWithLines() {
  const ev = nbaEvent({ away: 'Wizards', home: 'Heat', start: START });
  ev.markets.push(
    gammaMarket({ slug: 'nba-was-mia-spread-home-10pt5', sportsMarketType: 'spreads', question: 'Spread: Heat (-10.5)', outcomes: '["Heat", "Wizards"]', line: -10.5, bestAsk: 0.5, bestBid: 0.48 }),
    gammaMarket({ slug: 'nba-was-mia-spread-home-12pt5', sportsMarketType: 'spreads', question: 'Spread: Heat (-12.5)', outcomes: '["Heat", "Wizards"]', line: -12.5 }),
    gammaMarket({ slug: 'nba-was-mia-total-232pt5', sportsMarketType: 'totals', question: 'Wizards vs. Heat: O/U 232.5', outcomes: '["Over", "Under"]', line: 232.5, bestAsk: 0.53, bestBid: 0.51 }),
    gammaMarket({ slug: 'nba-was-mia-1h-total', sportsMarketType: 'first_half_totals', question: '1H O/U 115.5', outcomes: '["Over", "Under"]', line: 115.5 }),
  );
  const game = parseGame(ev, LEAGUES.nba!)!;
  return { ev, game };
}

const pinLines: LineOutcome[] = [
  { market: 'spreads', name: 'Miami Heat', price: 1.95, point: -10.5 },
  { market: 'spreads', name: 'Washington Wizards', price: 1.95, point: 10.5 },
  { market: 'totals', name: 'Over', price: 1.87, point: 232.5 },
  { market: 'totals', name: 'Under', price: 2.03, point: 232.5 },
];

function pinEvent(lines: LineOutcome[] = pinLines): OddsEvent {
  return { ...oddsEvent({ id: 'o1', home: 'Miami Heat', away: 'Washington Wizards', start: START, prices: { 'Miami Heat': 1.2, 'Washington Wizards': 5.2 } }), lines };
}

describe('lineFairBook', () => {
  it('de-vigs each spread and total pair on its own line', () => {
    const fair = lineFairBook(pinLines, 'multiplicative', 0.1);
    expect(fair.get('Miami Heat|-10.5')).toBeCloseTo(0.5, 6);
    expect(fair.get('Washington Wizards|10.5')).toBeCloseTo(0.5, 6);
    const over = fair.get('Over|232.5')!;
    expect(over + fair.get('Under|232.5')!).toBeCloseTo(1, 6);
    expect(over).toBeCloseTo((1 / 1.87) / (1 / 1.87 + 1 / 2.03), 6);
  });

  it('skips outcomes without a partner on the mirrored line', () => {
    const fair = lineFairBook([{ market: 'spreads', name: 'A', price: 1.9, point: -3.5 }, { market: 'spreads', name: 'B', price: 1.9, point: 4.5 }, { market: 'totals', name: 'Over', price: 1.9, point: 200.5 }], 'power', 0.1);
    expect(fair.size).toBe(0);
  });

  it('marks whole-number lines down for a push, conservatively (only the favourite side loses value)', () => {
    const fair = lineFairBook([{ market: 'spreads', name: 'A', price: 1.6, point: -3 }, { market: 'spreads', name: 'B', price: 2.5, point: 3 }], 'multiplicative', 0.1);
    const qa = (1 / 1.6) / (1 / 1.6 + 1 / 2.5);
    expect(fair.get('A|-3')).toBeCloseTo(qa * 0.9 + 0.05, 6);
    expect(fair.get('B|3')).toBeCloseTo(1 - qa, 6);
  });

  it('formats keys without negative zero or float noise', () => {
    expect(lineKey('A', -0)).toBe('A|0');
    expect(lineKey('Over', 2.5000000001)).toBe('Over|2.5');
  });
});

describe('parsePolymarketLines', () => {
  it('turns spreads and totals into tokens priced on the same line for each side', () => {
    const { ev, game } = pmNbaWithLines();
    const tokens = parsePolymarketLines(ev, game);
    expect(tokens).toHaveLength(6);
    const [heat, wiz] = tokens;
    expect(heat).toMatchObject({ outcomeIndex: 0, selection: { kind: 'team', teamIndex: 1 }, line: { market: 'spreads', point: -10.5 }, negate: false, gammaAsk: 0.5 });
    expect(wiz).toMatchObject({ outcomeIndex: 1, selection: { kind: 'team', teamIndex: 0 }, line: { market: 'spreads', point: 10.5 }, gammaAsk: 0.52 });
    const totals = tokens.filter((t) => t.line?.market === 'totals');
    expect(totals.map((t) => t.selection.kind)).toEqual(['over', 'under']);
    expect(totals.every((t) => t.line!.point === 232.5)).toBe(true);
  });

  it('fails closed on a spread whose question disagrees with its line or an unknown team', () => {
    const { ev, game } = pmNbaWithLines();
    ev.markets = [
      gammaMarket({ slug: 'bad1', sportsMarketType: 'spreads', question: 'Spread: Heat (-9.5)', outcomes: '["Heat", "Wizards"]', line: -10.5 }),
      gammaMarket({ slug: 'bad2', sportsMarketType: 'spreads', question: 'Spread: Nets (-1.5)', outcomes: '["Nets", "Wizards"]', line: -1.5 }),
      gammaMarket({ slug: 'bad3', sportsMarketType: 'totals', question: 'O/U', outcomes: '["Over", "Under"]', line: null }),
    ];
    expect(parsePolymarketLines(ev, game)).toEqual([]);
  });

  it('does not touch the moneyline tokens the original taker uses', () => {
    const { game } = pmNbaWithLines();
    expect(game.tokens.every((t) => t.line === undefined)).toBe(true);
    expect(game.tokens).toHaveLength(2);
  });
});

describe('fair keys and prices for line tokens', () => {
  function matched(): GameMatch {
    const { ev, game } = pmNbaWithLines();
    const withLines: PmGame = { ...game, lineTokens: parsePolymarketLines(ev, game) };
    return matchGames([withLines], [pinEvent()])[0]!;
  }

  it('keys spreads by bookmaker team and point, totals by side and point', () => {
    const m = matched();
    const keys = allTokens(m.game).map((t) => fairKeyFor(m, t));
    expect(keys).toEqual(['Washington Wizards', 'Miami Heat', 'Miami Heat|-10.5', 'Washington Wizards|10.5', 'Miami Heat|-12.5', 'Washington Wizards|12.5', 'Over|232.5', 'Under|232.5']);
    expect(allTokens(m.game).map(marketTypeOf)).toEqual(['moneyline', 'moneyline', 'spreads', 'spreads', 'spreads', 'spreads', 'totals', 'totals']);
  });

  it('prices only tokens on the exact sharp line', () => {
    const m = matched();
    const books = fairBooksFor(m, 'multiplicative', 0.1);
    const probs = allTokens(m.game).map((t) => strategyFairProb(m, t, books));
    expect(probs[2]).toBeCloseTo(0.5, 6);
    expect(probs[4]).toBeNull();
    expect(probs[5]).toBeNull();
    expect(probs[6]! + probs[7]!).toBeCloseTo(1, 6);
    expect(probs[0]! + probs[1]!).toBeCloseTo(1, 6);
  });

  it('still prices moneyline when the bookmaker sent no lines', () => {
    const m = { ...matched(), odds: pinEvent([]) };
    const books = fairBooksFor(m, 'power', 0.1);
    expect(books.lines).toBeNull();
    expect(strategyFairProb(m, m.game.tokens[0]!, books)).toBeGreaterThan(0);
    expect(strategyFairProb(m, m.game.lineTokens![0]!, books)).toBeNull();
  });

  it('labels line selections readably', () => {
    const m = matched();
    expect(allTokens(m.game).slice(2).map((t) => selectionLabel(m.game, t))).toEqual(['Heat -10.5', 'Wizards +10.5', 'Heat -12.5', 'Wizards +12.5', 'Over 232.5', 'Under 232.5']);
  });
});

describe('parseKalshiLines', () => {
  const km = (ticker: string, over: Partial<KalshiMarket>): KalshiMarket => ({
    ticker,
    event_ticker: ticker.split('-').slice(0, 2).join('-'),
    title: '',
    yes_sub_title: '',
    status: 'active',
    yes_ask_dollars: 0.45,
    no_ask_dollars: 0.57,
    yes_bid_dollars: 0.43,
    no_bid_dollars: 0.55,
    price_ranges: [{ start: 0, end: 1, step: 0.01 }],
    result: '',
    settlement_value_dollars: null,
    ...over,
  });
  const fees = kalshiFees({ feeType: 'quadratic', feeMultiplier: 1 });
  const gameEvent: KalshiEvent = {
    event_ticker: 'KXNBAGAME-26DEC03WASMIA',
    series_ticker: 'KXNBAGAME',
    title: 'Washington vs Miami',
    markets: [km('KXNBAGAME-26DEC03WASMIA-WAS', { yes_sub_title: 'Washington' }), km('KXNBAGAME-26DEC03WASMIA-MIA', { yes_sub_title: 'Miami' })],
  };
  const game = parseKalshiEvent(gameEvent, { title: 'WAS Wizards at MIA Heat', start_date: START, primary_event_tickers: [gameEvent.event_ticker] }, fees, LEAGUES.nba!)!;

  it('maps "wins by over X" to the team at -X (YES) and the other team at +X (NO)', () => {
    const spread: KalshiEvent = {
      event_ticker: 'KXNBASPREAD-26DEC03WASMIA',
      series_ticker: 'KXNBASPREAD',
      title: 'Washington at Miami: Spread',
      markets: [
        km('KXNBASPREAD-26DEC03WASMIA-MIA10', { title: 'Miami wins by over 10.5 points', floor_strike: 10.5, strike_type: 'greater' }),
        km('KXNBASPREAD-26DEC03WASMIA-WAS3', { title: 'Washington wins by over 3 points', floor_strike: 3, strike_type: 'greater' }),
        km('KXNBASPREAD-26DEC03WASMIA-XYZ4', { floor_strike: 4.5, strike_type: 'greater' }),
      ],
    };
    const t = parseKalshiLines(spread, game, fees, 'spreads');
    expect(t).toHaveLength(4);
    expect(t[0]).toMatchObject({ tokenId: 'KXNBASPREAD-26DEC03WASMIA-MIA10:yes', outcomeIndex: 0, negate: false, selection: { kind: 'team', teamIndex: 1 }, line: { market: 'spreads', point: -10.5 }, gammaAsk: 0.45 });
    expect(t[1]).toMatchObject({ tokenId: 'KXNBASPREAD-26DEC03WASMIA-MIA10:no', outcomeIndex: 1, negate: false, selection: { kind: 'team', teamIndex: 0 }, line: { market: 'spreads', point: 10.5 }, gammaAsk: 0.57 });
    expect(t[2]!.line!.point).toBe(-3.5);
    expect(t[3]!.line!.point).toBe(3.5);
  });

  it('maps totals to Over (YES) and Under (NO) on the same line', () => {
    const total: KalshiEvent = {
      event_ticker: 'KXNBATOTAL-26DEC03WASMIA',
      series_ticker: 'KXNBATOTAL',
      title: 'Total',
      markets: [km('KXNBATOTAL-26DEC03WASMIA-233', { title: 'Over 232.5 points', floor_strike: 232.5, strike_type: 'greater' }), km('KXNBATOTAL-26DEC03WASMIA-X', { floor_strike: null, strike_type: 'between' })],
    };
    const t = parseKalshiLines(total, game, fees, 'totals');
    expect(t.map((x) => [x.selection.kind, x.line!.point])).toEqual([['over', 232.5], ['under', 232.5]]);
  });

  it('ignores line events of a different game', () => {
    const other: KalshiEvent = { event_ticker: 'KXNBATOTAL-26DEC03BOSNYK', series_ticker: 'KXNBATOTAL', title: '', markets: [km('KXNBATOTAL-26DEC03BOSNYK-220', { floor_strike: 219.5, strike_type: 'greater' })] };
    expect(parseKalshiLines(other, game, fees, 'totals')).toEqual([]);
  });
});
