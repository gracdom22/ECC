import { closingFairForEntry, closingFairForKey, computeClv, fairFromOutcomes, pickClosingSnapshot } from '../engine/clv.js';
import { lineFairBook } from '../lines/fair.js';
import type { Logger } from '../logger.js';
import type { DevigMethod } from '../math/devig.js';
import type { ClvCandidate, SnapshotRecord, StrategyStore } from '../store/strategyTypes.js';

export interface ClvJobDeps {
  store: StrategyStore;
  devigMethod: DevigMethod;
  now: Date;
  logger: Logger;
  /** Same push allowance used when the bet was priced (whole-number lines only). */
  pushProbMax?: number;
}

const NO_CLV = { closingFairProb: null, closingSnapshotId: null, clv: null, closingEv: null };

function fairOf(s: SnapshotRecord, method: DevigMethod): Map<string, number> | null {
  if (s.fairProbs) return new Map(Object.entries(s.fairProbs));
  return fairFromOutcomes(s.outcomes, method);
}

/** Spread/total bets close against the same line only: if the sharp main line moved, there is no like-for-like price. */
async function lineClosingFor(c: ClvCandidate, d: ClvJobDeps): Promise<{ p: number; snapshotId: null } | null> {
  if (c.marketType === 'moneyline' || !c.oddsEventId || c.fairKey === null) return null;
  const closing = pickClosingSnapshot(await d.store.lineSnapshotsForOddsEvent(c.oddsEventId, c.marketType, c.startTime!), c.startTime!);
  if (!closing) return null;
  const p = lineFairBook(closing.outcomes, d.devigMethod, d.pushProbMax ?? 0.1).get(c.fairKey);
  return p !== undefined && p > 0 && p < 1 ? { p, snapshotId: null } : null;
}

async function closingFor(c: ClvCandidate, d: ClvJobDeps): Promise<{ p: number; snapshotId: string | null } | null> {
  if (c.marketType !== 'moneyline') return lineClosingFor(c, d);
  let oddsEventId = c.oddsEventId;
  let entryFair: Record<string, number> | null = null;
  if (!oddsEventId) {
    const entry = c.entrySnapshotId ? await d.store.getSnapshot(c.entrySnapshotId) : null;
    if (!entry) return null;
    oddsEventId = entry.oddsEventId;
    const fair = fairOf(entry, d.devigMethod);
    entryFair = fair ? Object.fromEntries(fair) : null;
  }
  const closing = pickClosingSnapshot(await d.store.snapshotsForOddsEvent(oddsEventId, c.startTime!), c.startTime!);
  const closingFair = closing ? fairOf(closing, d.devigMethod) : null;
  if (!closing || !closingFair) return null;
  const p = c.fairKey !== null && c.fairNegate !== null ? closingFairForKey(closingFair, c.fairKey, c.fairNegate) : entryFair ? closingFairForEntry(entryFair, c.fairProb, closingFair) : null;
  return p !== null && p > 0 && p < 1 ? { p, snapshotId: closing.id } : null;
}

/** Fills in closing line value for every bet whose game has started. Runs each cycle; costs no API credits. */
export async function computePendingClv(d: ClvJobDeps): Promise<{ recorded: number; unavailable: number }> {
  let recorded = 0;
  let unavailable = 0;
  for (const c of await d.store.listClvCandidates()) {
    if (!c.startTime || Date.parse(c.startTime) > d.now.getTime()) continue;
    const closing = await closingFor(c, d);
    if (!closing) {
      await d.store.recordClv(c.table, c.tradeId, NO_CLV);
      unavailable++;
      d.logger.warn('closing line unavailable', { table: c.table, tradeId: c.tradeId, strategy: c.strategy });
      continue;
    }
    const r = computeClv({ closingFairProb: closing.p, avgPrice: c.avgPrice, shares: c.shares, cost: c.cost });
    await d.store.recordClv(c.table, c.tradeId, { ...r, closingSnapshotId: closing.snapshotId });
    recorded++;
  }
  return { recorded, unavailable };
}
