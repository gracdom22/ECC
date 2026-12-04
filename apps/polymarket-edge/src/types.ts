import type { FeeSchedule } from './math/edge.js';

export interface PmTeam {
  name: string;
  alias?: string;
  abbreviation?: string;
  ordering?: 'home' | 'away';
}

/** What a token pays out on: a team winning (or covering a spread), a draw, or a game total going over/under. */
export type Selection = { kind: 'team'; teamIndex: number } | { kind: 'draw' } | { kind: 'over' } | { kind: 'under' };

export type LineMarket = 'spreads' | 'totals';
export type MarketType = 'moneyline' | LineMarket;

/** Handicap or total a token is priced on. Spreads carry the point for the token's own team (-10.5 = must win by 11+). */
export interface LineSpec {
  market: LineMarket;
  point: number;
}

export interface PmToken {
  marketId: string;
  conditionId: string;
  question: string;
  tokenId: string;
  /** Index of this token in the market's `outcomes` / `outcomePrices` arrays. */
  outcomeIndex: number;
  outcomeLabel: string;
  selection: Selection;
  /** True for a "No" token: it wins when the selection does NOT happen. */
  negate: boolean;
  /** Screening ask derived from Gamma bestBid/bestAsk. Confirmed against the CLOB book before any paper trade. */
  gammaAsk: number | null;
  fees: FeeSchedule;
  acceptingOrders: boolean;
  /** Price increment for resting orders (default 0.01). */
  tickSize?: number;
  /** Fee charged when a resting order is filled (default none). */
  makerFees?: FeeSchedule;
  /** Smallest order the venue accepts, in shares/contracts. */
  minOrderSize?: number;
  /** Share quantity increment (Kalshi contracts are whole units). */
  sizeStep?: number;
  /** Venue rounds each order's total fee up to this amount (Kalshi: one cent). */
  feeRoundingUsd?: number;
  /** Set on spread/total tokens; absent on moneyline tokens. */
  line?: LineSpec;
}

export interface PmMarket {
  id: string;
  conditionId: string;
  question: string;
  marketType: string;
  outcomes: string[];
  tokenIds: string[];
  outcomePrices: number[];
  closed: boolean;
  resolutionStatus: string | null;
  liquidity: number;
}

export interface PmGame {
  eventId: string;
  slug: string;
  title: string;
  league: string;
  startTime: string;
  teams: PmTeam[];
  markets: PmMarket[];
  /** Moneyline tokens: the only ones the original taker ever sees. */
  tokens: PmToken[];
  /** Spread and total tokens, filled only when line markets are enabled. */
  lineTokens?: PmToken[];
}

export interface BookOutcome {
  name: string;
  price: number;
}

export interface OddsEvent {
  id: string;
  sportKey: string;
  commenceTime: string;
  homeTeam: string;
  awayTeam: string;
  bookmaker: string;
  bookmakerLastUpdate: string | null;
  /** h2h outcomes with decimal prices. Names are team names or "Draw". */
  outcomes: BookOutcome[];
  /** Spread/total outcomes, present only when those markets were requested. */
  lines?: LineOutcome[];
}

export interface LineOutcome extends BookOutcome {
  market: LineMarket;
  /** Spreads: handicap for `name`; totals: the total, with `name` "Over" or "Under". */
  point: number;
}

export interface OrderLevel {
  price: number;
  size: number;
}

export interface OrderBook {
  tokenId: string;
  asks: OrderLevel[];
  bids: OrderLevel[];
  timestamp: number | null;
}
