import type { KalshiEvent, KalshiMarket } from '../clients/kalshi.js';
import type { FeeSchedule } from '../math/edge.js';
import type { LineMarket, PmGame, PmToken, Selection } from '../types.js';
import { tickOf, validAsk } from './parse.js';

/** "KXNBASPREAD-26DEC03WASMIA" -> "26DEC03WASMIA": the part shared with the game's winner event. */
const gameCode = (eventTicker: string) => eventTicker.slice(eventTicker.indexOf('-') + 1);

/** "Over 3" on whole points or goals means 4 or more, the same bet as over 3.5. Kalshi lines therefore never push. */
const halfPoint = (strike: number) => (Number.isInteger(strike) ? strike + 0.5 : strike);

/** Team index from the market suffix ("MIA37" -> MIA), using the game's own winner-market tickers. */
function teamIndexFor(m: KalshiMarket, game: PmGame): number {
  const suffix = m.ticker.slice(m.ticker.lastIndexOf('-') + 1).toUpperCase();
  for (const t of game.tokens) {
    if (t.selection.kind !== 'team') continue;
    const code = t.marketId.slice(t.marketId.lastIndexOf('-') + 1).toUpperCase();
    if (suffix.startsWith(code) && /^\d*$/.test(suffix.slice(code.length))) return t.selection.teamIndex;
  }
  return -1;
}

/**
 * Spread ("Miami wins by over 10.5") and total ("Over 232.5") markets of one Kalshi game. YES and NO
 * are expressed as the two sides of the line (Miami -10.5 / Washington +10.5, Over / Under) so they
 * price straight off the bookmaker's matching outcome.
 */
export function parseKalshiLines(event: KalshiEvent, game: PmGame, fees: { taker: FeeSchedule; maker: FeeSchedule }, market: LineMarket): PmToken[] {
  if (gameCode(event.event_ticker) !== gameCode(game.eventId)) return [];
  const tokens: PmToken[] = [];
  for (const m of event.markets) {
    if (m.strike_type !== 'greater' || m.floor_strike == null || !Number.isFinite(m.floor_strike)) continue;
    const point = halfPoint(m.floor_strike);
    let yes: Selection;
    let no: Selection;
    let yesPoint = point;
    let noPoint = point;
    if (market === 'totals') {
      yes = { kind: 'over' };
      no = { kind: 'under' };
    } else {
      const team = teamIndexFor(m, game);
      if (team < 0) continue;
      yes = { kind: 'team', teamIndex: team };
      no = { kind: 'team', teamIndex: 1 - team };
      yesPoint = -point;
    }
    const base = {
      marketId: m.ticker,
      conditionId: m.ticker,
      question: m.title,
      fees: fees.taker,
      makerFees: fees.maker,
      acceptingOrders: m.status === 'active',
      tickSize: tickOf(m),
      minOrderSize: 1,
      sizeStep: 1,
      feeRoundingUsd: 0.01,
      negate: false,
    };
    tokens.push({ ...base, tokenId: `${m.ticker}:yes`, outcomeIndex: 0, outcomeLabel: 'Yes', selection: yes, gammaAsk: validAsk(m.yes_ask_dollars), line: { market, point: yesPoint } });
    tokens.push({ ...base, tokenId: `${m.ticker}:no`, outcomeIndex: 1, outcomeLabel: 'No', selection: no, gammaAsk: validAsk(m.no_ask_dollars), line: { market, point: noPoint } });
  }
  return tokens;
}
