import { describe, expect, it } from 'vitest';
import { computePendingClv } from '../src/jobs/clv.js';
import { silentLogger } from '../src/logger.js';
import { MemoryStore } from '../src/store/memory.js';
import { MemoryStrategyStore } from '../src/store/memoryStrategies.js';
import type { NewOddsSnapshot } from '../src/store/types.js';
import { strategyTrade } from './strategyFixtures.js';

const START = '2026-12-03T23:00:00Z';

function snapshot(prices: [number, number], over: Partial<NewOddsSnapshot> = {}): NewOddsSnapshot {
  return {
    oddsEventId: 'odds1',
    sportKey: 'basketball_nba',
    bookmaker: 'pinnacle',
    commenceTime: START,
    homeTeam: 'Orlando Magic',
    awayTeam: 'Miami Heat',
    outcomes: [{ name: 'Miami Heat', price: prices[0] }, { name: 'Orlando Magic', price: prices[1] }],
    fairProbs: null,
    overround: null,
    devigMethod: null,
    bookmakerLastUpdate: null,
    eventId: 'ev1',
    matchScore: 1,
    ...over,
  };
}

async function setup() {
  let now = new Date('2026-12-03T10:00:00Z');
  const clock = () => now;
  const legacy = new MemoryStore(clock);
  const ext = new MemoryStrategyStore(legacy, clock);
  await legacy.ensureBankroll(1000);
  await legacy.upsertGame({ eventId: 'ev1', slug: 's', title: 'Heat vs. Magic', league: 'nba', startTime: START, teams: [], markets: [], tokens: [] });
  const entry = await legacy.insertOddsSnapshot(snapshot([1.9, 2.0], { fairProbs: { 'Miami Heat': 0.5125, 'Orlando Magic': 0.4875 } }));
  const sig = await legacy.insertSignal({ eventId: 'ev1', marketId: 'm1', tokenId: 't1', question: 'q', selection: 'Heat', oddsSnapshotId: entry, fairProb: 0.5125, bestAsk: 0.48, bestBid: 0.47, feePerShare: 0, cost: 0.48, ev: 0.07, edge: 0.03, fullKelly: 0.05, suggestedStake: 9, status: 'traded', reason: null });
  const trade = await legacy.openTrade({ signalId: sig, eventId: 'ev1', marketId: 'm1', tokenId: 't1', question: 'q', selection: 'Heat', outcomeIndex: 0, shares: 20, avgPrice: 0.48, fees: 0.1, cost: 9.7, fairProb: 0.5125, evAtEntry: 0.06 });
  return { legacy, ext, trade, setNow: (iso: string) => (now = new Date(iso)) };
}

const run = (ext: MemoryStrategyStore, iso: string) => computePendingClv({ store: ext, devigMethod: 'power', now: new Date(iso), logger: silentLogger });

describe('computePendingClv', () => {
  it('waits until kickoff, then records CLV from the last snapshot before the start', async () => {
    const { legacy, ext, trade, setNow } = await setup();
    setNow('2026-12-03T22:45:00Z');
    await legacy.insertOddsSnapshot(snapshot([1.8, 2.1]));
    setNow('2026-12-03T23:05:00Z');
    await legacy.insertOddsSnapshot(snapshot([1.5, 2.8]));

    expect(await run(ext, '2026-12-03T22:59:00Z')).toEqual({ recorded: 0, unavailable: 0 });
    expect(await run(ext, '2026-12-03T23:10:00Z')).toEqual({ recorded: 1, unavailable: 0 });

    const [t] = await legacy.listTrades();
    expect(t!.id).toBe(trade.id);
    expect(t!.closingFairProb).toBeGreaterThan(0.53);
    expect(t!.closingFairProb).toBeLessThan(0.55);
    expect(t!.clv).toBeCloseTo(t!.closingFairProb! / 0.48 - 1, 10);
    expect(t!.closingEv).toBeCloseTo((t!.closingFairProb! * 20) / 9.7 - 1, 10);
    expect(await run(ext, '2026-12-03T23:20:00Z')).toEqual({ recorded: 0, unavailable: 0 });
  });

  it('uses the stored bookmaker outcome for new-strategy trades, inverting No positions', async () => {
    const { legacy, ext } = await setup();
    await ext.ensureStrategyBankroll('kalshi_taker', 1000);
    await ext.openStrategyTrade(strategyTrade({ strategy: 'kalshi_taker', venue: 'kalshi', eventId: 'k1', fairKey: 'Miami Heat', fairNegate: true, avgPrice: 0.5, shares: 10, cost: 5.1 }));
    await run(ext, '2026-12-03T23:10:00Z');
    const [t] = await ext.listStrategyTrades();
    const legacyClose = (await legacy.listTrades())[0]!.closingFairProb!;
    expect(t!.closingFairProb).toBeCloseTo(1 - legacyClose, 10);
    expect(t!.clv).toBeCloseTo((1 - legacyClose) / 0.5 - 1, 10);
  });

  it('gives up cleanly when no usable snapshot exists', async () => {
    const { ext } = await setup();
    await ext.ensureStrategyBankroll('pm_maker', 1000);
    await ext.openStrategyTrade(strategyTrade({ eventId: 'ev9', oddsEventId: 'missing' }));
    expect(await run(ext, '2026-12-03T23:10:00Z')).toEqual({ recorded: 1, unavailable: 1 });
    const [t] = await ext.listStrategyTrades();
    expect(t!.clv).toBeNull();
    expect(await ext.listClvCandidates()).toHaveLength(0);
  });
});

describe('computePendingClv for spread and total bets', () => {
  const spreads = (heat: number, magic: number, point = -3.5) => [
    { market: 'spreads' as const, name: 'Miami Heat', price: heat, point },
    { market: 'spreads' as const, name: 'Orlando Magic', price: magic, point: -point },
  ];

  async function lineSetup() {
    const s = await setup();
    await run(s.ext, '2026-12-03T23:10:00Z');
    await s.ext.ensureStrategyBankroll('pm_taker_plus', 1000);
    const trade = await s.ext.openStrategyTrade(strategyTrade({ strategy: 'pm_taker_plus', oddsEventId: 'odds1', fairKey: 'Miami Heat|-3.5', fairNegate: false, marketType: 'spreads', line: -3.5, startTime: START, avgPrice: 0.48, shares: 20, cost: 9.7 }));
    return { ...s, trade };
  }

  it('prices the close from the last line snapshot before kickoff on the same line', async () => {
    const { ext, trade, setNow } = await lineSetup();
    setNow('2026-12-03T22:40:00Z');
    await ext.insertLineSnapshot({ oddsEventId: 'odds1', sportKey: 'basketball_nba', market: 'spreads', commenceTime: START, bookmakerLastUpdate: null, outcomes: spreads(1.8, 2.05) });
    setNow('2026-12-03T22:41:00Z');
    await ext.insertLineSnapshot({ oddsEventId: 'odds1', sportKey: 'basketball_nba', market: 'totals', commenceTime: START, bookmakerLastUpdate: null, outcomes: [] });
    expect(await run(ext, '2026-12-03T23:10:00Z')).toEqual({ recorded: 1, unavailable: 0 });
    const t = (await ext.listStrategyTrades()).find((x) => x.id === trade.id)!;
    expect(t.closingFairProb).toBeGreaterThan(0.52);
    expect(t.clv).toBeCloseTo(t.closingFairProb! / 0.48 - 1, 10);
  });

  it('records no CLV when the sharp main line moved off the bet line', async () => {
    const { ext, trade, setNow } = await lineSetup();
    setNow('2026-12-03T22:40:00Z');
    await ext.insertLineSnapshot({ oddsEventId: 'odds1', sportKey: 'basketball_nba', market: 'spreads', commenceTime: START, bookmakerLastUpdate: null, outcomes: spreads(1.9, 1.95, -4.5) });
    expect(await run(ext, '2026-12-03T23:10:00Z')).toEqual({ recorded: 0, unavailable: 1 });
    expect((await ext.listStrategyTrades()).find((x) => x.id === trade.id)!.clv).toBeNull();
  });
});
