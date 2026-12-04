import type { GammaEvent, GammaMarket } from '../clients/gamma.js';
import type { LineMarket, PmGame, PmToken, Selection } from '../types.js';
import { baseToken, teamIndexForLabel, toPmMarket } from './parse.js';

const LINE_TYPES: ReadonlySet<string> = new Set<LineMarket>(['spreads', 'totals']);

function withLine(token: PmToken | null, market: LineMarket, point: number): PmToken | null {
  return token ? { ...token, line: { market, point } } : null;
}

/** "Spread: Heat (-10.5)": the handicap is for the first outcome; the question must agree with `line`. */
function spreadTokens(m: GammaMarket, game: PmGame, line: number): PmToken[] {
  const pm = toPmMarket(m);
  if (pm.outcomes.length !== 2 || pm.tokenIds.length !== 2) return [];
  const idx = pm.outcomes.map((o) => teamIndexForLabel(game.teams, o));
  if (idx.some((i) => i < 0) || idx[0] === idx[1]) return [];
  const stated = /\(([+-]?\d+(?:\.\d+)?)\)/.exec(m.question)?.[1];
  if (stated !== undefined && Number(stated) !== line) return [];
  const out = idx.map((teamIndex, i) => withLine(baseToken(m, pm, i, { kind: 'team', teamIndex }, false), 'spreads', i === 0 ? line : -line));
  return out.every(Boolean) ? (out as PmToken[]) : [];
}

function totalTokens(m: GammaMarket, line: number): PmToken[] {
  const pm = toPmMarket(m);
  if (pm.tokenIds.length !== 2) return [];
  const sides = pm.outcomes.map((o) => o.trim().toLowerCase());
  if (sides[0] !== 'over' || sides[1] !== 'under') return [];
  const sel: Selection[] = [{ kind: 'over' }, { kind: 'under' }];
  const out = sel.map((s, i) => withLine(baseToken(m, pm, i, s, false), 'totals', line));
  return out.every(Boolean) ? (out as PmToken[]) : [];
}

/** Full-game spread and total markets of a Gamma event, as tokens for the newer strategies. Malformed markets are skipped. */
export function parsePolymarketLines(event: GammaEvent, game: PmGame): PmToken[] {
  const tokens: PmToken[] = [];
  for (const m of event.markets) {
    const type = m.sportsMarketType ?? '';
    if (!LINE_TYPES.has(type) || m.line == null || !Number.isFinite(m.line)) continue;
    tokens.push(...(type === 'spreads' ? spreadTokens(m, game, m.line) : totalTokens(m, m.line)));
  }
  return tokens;
}
