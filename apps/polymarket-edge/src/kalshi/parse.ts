import type { KalshiBookRaw, KalshiEvent, KalshiMarket, KalshiMilestone, KalshiTrade } from '../clients/kalshi.js';
import type { Print } from '../engine/maker.js';
import type { Settlement } from '../engine/settle.js';
import type { League } from '../leagues.js';
import type { FeeSchedule } from '../math/edge.js';
import type { OrderBook, OrderLevel, PmGame, PmTeam, PmToken, Selection } from '../types.js';

export type KalshiSide = 'yes' | 'no';

/**
 * Kalshi's published schedule: fee = rate × contracts × P × (1 − P), rounded up to the cent.
 * Taker rate 0.07; series with `quadratic_with_maker_fees` also charge resting orders 0.0175.
 */
export function kalshiFees(series: { feeType: string; feeMultiplier: number }): { taker: FeeSchedule; maker: FeeSchedule } {
  const m = series.feeMultiplier;
  return {
    taker: { rate: 0.07 * m, exponent: 1 },
    maker: { rate: series.feeType === 'quadratic_with_maker_fees' ? 0.0175 * m : 0, exponent: 1 },
  };
}

export function splitKalshiToken(tokenId: string): { ticker: string; side: KalshiSide } {
  const i = tokenId.lastIndexOf(':');
  const side = tokenId.slice(i + 1);
  if (i <= 0 || (side !== 'yes' && side !== 'no')) throw new Error(`Not a Kalshi token id: ${tokenId}`);
  return { ticker: tokenId.slice(0, i), side };
}

const round6 = (x: number) => Math.round(x * 1e6) / 1e6;
export const validAsk = (v: number | null | undefined) => (v != null && Number.isFinite(v) && v > 0 && v < 1 ? round6(v) : null);
const isTie = (m: KalshiMarket) => m.yes_sub_title.trim().toLowerCase() === 'tie';
const suffixOf = (ticker: string) => ticker.slice(ticker.lastIndexOf('-') + 1).toUpperCase();

/** "WAS Wizards at MIA Heat" -> [{abbr: WAS, nick: Wizards}, ...]; plain names ("Chelsea vs Liverpool") yield nothing. */
function milestoneNicknames(title: string): Array<{ abbr: string; nick: string }> {
  return title
    .split(/\s+(?:at|vs\.?|@)\s+/i)
    .map((part) => part.trim().split(/\s+/))
    .filter((w) => w.length >= 2 && /^[A-Z0-9]{2,4}$/.test(w[0]!))
    .map((w) => ({ abbr: w[0]!, nick: w.slice(1).join(' ') }));
}

function assignNicknames(teamMarkets: readonly KalshiMarket[], title: string): Array<string | undefined> {
  const nicks = milestoneNicknames(title);
  const out: Array<string | undefined> = teamMarkets.map(() => undefined);
  const used = new Set<number>();
  const pass = (fits: (suffix: string, abbr: string) => boolean) => {
    teamMarkets.forEach((m, i) => {
      if (out[i] !== undefined) return;
      const j = nicks.findIndex((n, k) => !used.has(k) && fits(suffixOf(m.ticker), n.abbr));
      if (j >= 0) {
        out[i] = nicks[j]!.nick;
        used.add(j);
      }
    });
  };
  pass((s, a) => s === a);
  pass((s, a) => s.startsWith(a) || a.startsWith(s));
  return out;
}

function teamFor(m: KalshiMarket, nick: string | undefined): PmTeam {
  const city = m.yes_sub_title.trim().replace(/\s[A-Z]$/, '');
  if (!nick) return { name: m.yes_sub_title.trim() };
  return { name: city.toLowerCase().includes(nick.toLowerCase()) ? city : `${city} ${nick}`, alias: nick };
}

export function tickOf(m: KalshiMarket): number {
  const ranges = m.price_ranges ?? [];
  return ranges.length === 1 && ranges[0]!.step > 0 ? ranges[0]!.step : 0.01;
}

/** Maps a Kalshi game event onto the shared game shape (one YES and one NO token per market); null when unexpected. */
export function parseKalshiEvent(event: KalshiEvent, milestone: KalshiMilestone | undefined, fees: { taker: FeeSchedule; maker: FeeSchedule }, league: League): PmGame | null {
  const startRaw = milestone?.start_date;
  if (!startRaw || !Number.isFinite(Date.parse(startRaw))) return null;
  const teamMarkets = event.markets.filter((m) => !isTie(m));
  const ties = event.markets.filter(isTie);
  if (teamMarkets.length !== 2 || ties.length !== (league.threeWay ? 1 : 0)) return null;

  const nicks = assignNicknames(teamMarkets, milestone.title);
  const teams = teamMarkets.map((m, i) => teamFor(m, nicks[i]));
  const tokens: PmToken[] = [];
  for (const m of event.markets) {
    const selection: Selection = isTie(m) ? { kind: 'draw' } : { kind: 'team', teamIndex: teamMarkets.indexOf(m) };
    const base = {
      marketId: m.ticker,
      conditionId: m.ticker,
      question: m.title,
      selection,
      fees: fees.taker,
      makerFees: fees.maker,
      acceptingOrders: m.status === 'active',
      tickSize: tickOf(m),
      minOrderSize: 1,
      sizeStep: 1,
      feeRoundingUsd: 0.01,
    };
    tokens.push({ ...base, tokenId: `${m.ticker}:yes`, outcomeIndex: 0, outcomeLabel: 'Yes', negate: false, gammaAsk: validAsk(m.yes_ask_dollars) });
    tokens.push({ ...base, tokenId: `${m.ticker}:no`, outcomeIndex: 1, outcomeLabel: 'No', negate: true, gammaAsk: validAsk(m.no_ask_dollars) });
  }
  return { eventId: event.event_ticker, slug: event.event_ticker, title: event.title, league: league.key, startTime: new Date(startRaw).toISOString(), teams, markets: [], tokens };
}

function levels(raw: ReadonlyArray<readonly [number, number]> | null | undefined, flip: boolean): OrderLevel[] {
  return (raw ?? [])
    .map(([p, size]) => ({ price: round6(flip ? 1 - p : p), size }))
    .filter((l) => l.price > 0 && l.price < 1 && l.size > 0);
}

/** Kalshi only lists bids; asks for one side are the other side's bids at 1 − price. */
export function kalshiBook(tokenId: string, raw: Partial<KalshiBookRaw>): OrderBook {
  const { side } = splitKalshiToken(tokenId);
  const own = side === 'yes' ? raw.yes_dollars : raw.no_dollars;
  const other = side === 'yes' ? raw.no_dollars : raw.yes_dollars;
  return {
    tokenId,
    bids: levels(own, false).sort((a, b) => b.price - a.price),
    asks: levels(other, true).sort((a, b) => a.price - b.price),
    timestamp: null,
  };
}

/** One order book per market, so every print is on "our" book, priced from the side we bid on. */
export function kalshiPrints(trades: readonly KalshiTrade[], side: KalshiSide): Print[] {
  return trades.map((t) => ({ ts: Math.floor(Date.parse(t.created_time) / 1000), price: side === 'yes' ? t.yes_price_dollars : t.no_price_dollars, size: t.count_fp }));
}

export function kalshiSettlement(m: KalshiMarket, side: KalshiSide, trade: { shares: number; cost: number }): Settlement | null {
  if (m.status !== 'finalized' && m.status !== 'settled') return null;
  let yes: number | null = null;
  if (m.result === 'yes') yes = 1;
  else if (m.result === 'no') yes = 0;
  else if (m.settlement_value_dollars != null && m.settlement_value_dollars >= 0 && m.settlement_value_dollars <= 1) yes = m.settlement_value_dollars;
  if (yes === null) return null;
  const resolutionPrice = side === 'yes' ? yes : round6(1 - yes);
  const payout = Math.round(trade.shares * resolutionPrice * 100) / 100;
  return { resolutionPrice, payout, pnl: Math.round((payout - trade.cost) * 100) / 100 };
}
