import { fairBookFor, tokenFairProb, type FairBook } from '../engine/signals.js';
import { devig, type DevigMethod } from '../math/devig.js';
import type { GameMatch } from '../matching/match.js';
import type { LineOutcome, MarketType, PmGame, PmToken } from '../types.js';

export function pointKey(point: number): string {
  const rounded = Math.round(point * 100) / 100;
  return String(rounded === 0 ? 0 : rounded);
}

export function lineKey(name: string, point: number): string {
  return `${name}|${pointKey(point)}`;
}

/**
 * A whole-number line can push (refund). The bookmaker's two prices then give the probability of
 * winning given no push; with a venue settling a push at 0.5, the value is p(1-π)+0.5π for an unknown
 * push chance π in [0, πmax]. Taking the lower end keeps the estimate conservative on both sides.
 */
function pushAdjusted(p: number, point: number, pushProbMax: number): number {
  if (!Number.isInteger(Math.round(point * 100) / 100)) return p;
  return Math.min(p, p * (1 - pushProbMax) + 0.5 * pushProbMax);
}

/** Fair probability per `name|point`, de-vigged pair by pair. An outcome without its mirrored partner is skipped. */
export function lineFairBook(lines: readonly LineOutcome[], method: DevigMethod, pushProbMax: number): Map<string, number> {
  const fair = new Map<string, number>();
  const used = new Set<number>();
  lines.forEach((a, i) => {
    if (used.has(i)) return;
    const j = lines.findIndex((b, k) => {
      if (k === i || used.has(k) || b.market !== a.market || b.name === a.name) return false;
      return a.market === 'spreads' ? pointKey(b.point) === pointKey(-a.point) : pointKey(b.point) === pointKey(a.point);
    });
    if (j < 0) return;
    const b = lines[j]!;
    if (a.market === 'totals' && new Set([a.name, b.name]).size !== 2) return;
    used.add(i);
    used.add(j);
    try {
      const [pa, pb] = devig([a.price, b.price], method).fair as [number, number];
      fair.set(lineKey(a.name, a.point), pushAdjusted(pa, a.point, pushProbMax));
      fair.set(lineKey(b.name, b.point), pushAdjusted(pb, b.point, pushProbMax));
    } catch {
      // invalid prices: leave the pair unpriced
    }
  });
  return fair;
}

export function marketTypeOf(token: PmToken): MarketType {
  return token.line?.market ?? 'moneyline';
}

export function allTokens(game: PmGame): PmToken[] {
  return [...game.tokens, ...(game.lineTokens ?? [])];
}

/** Bookmaker outcome a token is measured against ("Draw", a team, "Team|-3.5", "Over|2.5"). */
export function fairKeyFor(match: GameMatch, token: PmToken): string | null {
  const s = token.selection;
  if (s.kind === 'draw') return token.line ? null : 'Draw';
  if (s.kind === 'over' || s.kind === 'under') return token.line?.market === 'totals' ? lineKey(s.kind === 'over' ? 'Over' : 'Under', token.line.point) : null;
  const team = match.teamMap[s.teamIndex];
  if (team === undefined) return null;
  if (!token.line) return team;
  return token.line.market === 'spreads' ? lineKey(team, token.line.point) : null;
}

export interface FairBooks {
  money: FairBook | null;
  lines: Map<string, number> | null;
}

export function fairBooksFor(match: GameMatch, method: DevigMethod, pushProbMax: number): FairBooks {
  const lines = match.odds.lines?.length ? lineFairBook(match.odds.lines, method, pushProbMax) : null;
  return { money: fairBookFor(match, method), lines: lines && lines.size > 0 ? lines : null };
}

/** Fair probability for any token; line tokens price only on the bookmaker's exact line. */
export function strategyFairProb(match: GameMatch, token: PmToken, books: FairBooks): number | null {
  if (!token.line) return books.money ? tokenFairProb(match, token, books.money) : null;
  const key = fairKeyFor(match, token);
  if (key === null || !books.lines) return null;
  return books.lines.get(key) ?? null;
}
