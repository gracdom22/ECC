import type { PmGame, PmToken } from '../types.js';

/** Screening slack: top-of-book from market listings can lag the live book slightly, so look at the book for anything near break-even. */
export const SCREEN_EV = -0.01;

const signed = (p: number) => (p > 0 ? `+${p}` : String(p));

export function selectionLabel(game: PmGame, token: PmToken): string {
  const s = token.selection;
  const base = s.kind === 'draw' ? 'Draw' : s.kind === 'over' ? 'Over' : s.kind === 'under' ? 'Under' : (game.teams[s.teamIndex]?.name ?? '?');
  const label = !token.line ? base : token.line.market === 'spreads' ? `${base} ${signed(token.line.point)}` : `${base} ${token.line.point}`;
  return token.negate ? `NO ${label}` : label;
}
