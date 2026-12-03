import type { PmGame, PmToken } from '../types.js';

/** Screening slack: top-of-book from market listings can lag the live book slightly, so look at the book for anything near break-even. */
export const SCREEN_EV = -0.01;

export function selectionLabel(game: PmGame, token: PmToken): string {
  const base = token.selection.kind === 'draw' ? 'Draw' : (game.teams[token.selection.teamIndex]?.name ?? '?');
  return token.negate ? `NO ${base}` : base;
}
