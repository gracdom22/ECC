import { describe, expect, it } from 'vitest';
import { MemoryStore } from '../src/store/memory.js';
import { MemoryStrategyStore } from '../src/store/memoryStrategies.js';
import type { NewStrategySignal } from '../src/store/strategyTypes.js';
import { makerOrder, NOW, strategyTrade } from './strategyFixtures.js';

function stores() {
  let now = NOW;
  const clock = () => now;
  const legacy = new MemoryStore(clock);
  const ext = new MemoryStrategyStore(legacy, clock);
  return { legacy, ext, setNow: (d: Date) => (now = d) };
}

const signal = (over: Partial<NewStrategySignal> = {}): NewStrategySignal => ({
  strategy: 'kalshi_taker',
  venue: 'kalshi',
  marketType: 'moneyline',
  line: null,
  eventId: 'e',
  marketId: 'm',
  tokenId: 't',
  question: 'q',
  selection: 'A',
  oddsSnapshotId: '1',
  fairProb: 0.5,
  price: 0.45,
  bestBid: 0.44,
  bestAsk: 0.45,
  feePerShare: 0.01,
  cost: 0.46,
  ev: 0.08,
  fullKelly: 0.1,
  suggestedStake: 5,
  status: 'traded',
  reason: null,
  ...over,
});

describe('MemoryStrategyStore bankrolls', () => {
  it('keeps one independent ledger per strategy and never touches the legacy one', async () => {
    const { legacy, ext } = stores();
    await legacy.ensureBankroll(1000);
    await ext.ensureStrategyBankroll('pm_maker', 1000);
    await ext.ensureStrategyBankroll('pm_maker', 5000);
    await ext.ensureStrategyBankroll('kalshi_taker', 1000);
    const t = await ext.openStrategyTrade(strategyTrade({ cost: 9 }));
    expect(await ext.getStrategyCash('pm_maker')).toBe(991);
    expect(await ext.getStrategyCash('kalshi_taker')).toBe(1000);
    expect(await ext.getStrategyCash('kalshi_maker')).toBe(0);
    expect(await legacy.getCash()).toBe(1000);
    await ext.settleStrategyTrade(t.id, { payout: 20, pnl: 11, resolutionPrice: 1 });
    await ext.settleStrategyTrade(t.id, { payout: 20, pnl: 11, resolutionPrice: 1 });
    expect(await ext.getStrategyCash('pm_maker')).toBe(1011);
    expect(await ext.listStrategyTrades({ strategy: 'pm_maker', status: 'settled' })).toHaveLength(1);
    expect(await ext.listStrategyTrades({ strategy: 'kalshi_taker' })).toHaveLength(0);
  });

  it('refuses overspending and a second bet on the same event within a strategy', async () => {
    const { ext } = stores();
    await ext.ensureStrategyBankroll('pm_maker', 10);
    await expect(ext.openStrategyTrade(strategyTrade({ cost: 11 }))).rejects.toThrow(/Insufficient/);
    await ext.openStrategyTrade(strategyTrade({ cost: 5 }));
    await expect(ext.openStrategyTrade(strategyTrade({ cost: 1 }))).rejects.toThrow(/already/);
    await ext.ensureStrategyBankroll('kalshi_taker', 10);
    await expect(ext.openStrategyTrade(strategyTrade({ strategy: 'kalshi_taker', venue: 'kalshi', cost: 1 }))).resolves.toBeTruthy();
  });

  it('dedupes signals per strategy, token and snapshot', async () => {
    const { ext } = stores();
    expect(await ext.insertStrategySignal(signal())).not.toBeNull();
    expect(await ext.insertStrategySignal(signal())).toBeNull();
    expect(await ext.insertStrategySignal(signal({ strategy: 'kalshi_maker' }))).not.toBeNull();
    expect(await ext.recentStrategySignals(1)).toHaveLength(1);
  });
});

describe('MemoryStrategyStore maker orders', () => {
  it('stores, patches and filters resting orders, one open order per event', async () => {
    const { ext } = stores();
    const o = await ext.insertMakerOrder(makerOrder());
    expect(o).toMatchObject({ status: 'open', filledShares: 0 });
    await expect(ext.insertMakerOrder(makerOrder())).rejects.toThrow(/open order/);
    await ext.updateMakerOrder(o.id, { filledShares: 5, lastPrintTs: 99 });
    expect((await ext.listMakerOrders({ status: 'open' }))[0]).toMatchObject({ filledShares: 5, lastPrintTs: 99 });
    await ext.updateMakerOrder(o.id, { status: 'cancelled', cancelReason: 'kickoff' });
    expect(await ext.listMakerOrders({ status: 'open' })).toHaveLength(0);
    expect(await ext.listMakerOrders({ strategy: 'pm_maker', limit: 5 })).toHaveLength(1);
    await expect(ext.insertMakerOrder(makerOrder())).resolves.toBeTruthy();
  });
});

describe('MemoryStrategyStore CLV bookkeeping', () => {
  async function legacyTrade(legacy: MemoryStore) {
    await legacy.ensureBankroll(1000);
    await legacy.upsertGame({ eventId: 'ev1', slug: 's', title: 'Heat vs. Magic', league: 'nba', startTime: '2026-12-03T23:00:00Z', teams: [], markets: [], tokens: [] });
    const snapId = await legacy.insertOddsSnapshot({
      oddsEventId: 'odds1',
      sportKey: 'basketball_nba',
      bookmaker: 'pinnacle',
      commenceTime: '2026-12-03T23:00:00Z',
      homeTeam: 'Orlando Magic',
      awayTeam: 'Miami Heat',
      outcomes: [{ name: 'Miami Heat', price: 1.9 }, { name: 'Orlando Magic', price: 1.95 }],
      fairProbs: { 'Miami Heat': 0.51, 'Orlando Magic': 0.49 },
      overround: 0.04,
      devigMethod: 'power',
      bookmakerLastUpdate: null,
      eventId: 'ev1',
      matchScore: 1,
    });
    const sigId = await legacy.insertSignal({ eventId: 'ev1', marketId: 'm1', tokenId: 't1', question: 'q', selection: 'Heat', oddsSnapshotId: snapId, fairProb: 0.51, bestAsk: 0.48, bestBid: 0.47, feePerShare: 0, cost: 0.48, ev: 0.06, edge: 0.03, fullKelly: 0.05, suggestedStake: 9, status: 'traded', reason: null });
    const trade = await legacy.openTrade({ signalId: sigId, eventId: 'ev1', marketId: 'm1', tokenId: 't1', question: 'q', selection: 'Heat', outcomeIndex: 0, shares: 20, avgPrice: 0.48, fees: 0, cost: 9.6, fairProb: 0.51, evAtEntry: 0.06 });
    return { snapId, trade };
  }

  it('lists legacy and strategy trades that still need a closing line, then records it', async () => {
    const { legacy, ext } = stores();
    const { snapId, trade } = await legacyTrade(legacy);
    await ext.ensureStrategyBankroll('pm_maker', 1000);
    const st = await ext.openStrategyTrade(strategyTrade({ eventId: 'ev2' }));

    const cands = await ext.listClvCandidates();
    expect(cands).toHaveLength(2);
    expect(cands.find((c) => c.table === 'paper_trades')).toMatchObject({ tradeId: trade.id, strategy: 'pm_taker', entrySnapshotId: snapId, startTime: '2026-12-03T23:00:00Z', oddsEventId: null });
    expect(cands.find((c) => c.table === 'strategy_trades')).toMatchObject({ tradeId: st.id, strategy: 'pm_maker', oddsEventId: 'odds1', fairKey: 'Miami Heat' });

    await ext.recordClv('paper_trades', trade.id, { closingFairProb: 0.53, closingSnapshotId: snapId, clv: 0.104, closingEv: 0.1 });
    await ext.recordClv('strategy_trades', st.id, { closingFairProb: null, closingSnapshotId: null, clv: null, closingEv: null });
    expect(await ext.listClvCandidates()).toHaveLength(0);
    expect((await legacy.listTrades())[0]).toMatchObject({ closingFairProb: 0.53, clv: 0.104, status: 'open', cost: 9.6 });
    expect(await legacy.getCash()).toBeCloseTo(990.4, 6);
  });

  it('reads snapshots back and filters them by fetch time', async () => {
    const { legacy, ext, setNow } = stores();
    const { snapId } = await legacyTrade(legacy);
    setNow(new Date('2026-12-03T22:50:00Z'));
    await legacy.insertOddsSnapshot({ ...legacy.snapshots[0]!, fairProbs: null });
    expect(await ext.getSnapshot(snapId)).toMatchObject({ oddsEventId: 'odds1', sportKey: 'basketball_nba', fetchedAt: NOW.toISOString() });
    expect(await ext.getSnapshot('nope')).toBeNull();
    const before = await ext.snapshotsForOddsEvent('odds1', '2026-12-03T23:00:00Z');
    expect(before.map((s) => s.fetchedAt)).toEqual(['2026-12-03T22:50:00.000Z', NOW.toISOString()]);
    expect(await ext.snapshotsForOddsEvent('odds1', '2026-12-03T20:00:00Z')).toHaveLength(1);
  });

  it('lists the bookmaker events behind open bets and resting orders', async () => {
    const { legacy, ext } = stores();
    await legacyTrade(legacy);
    await ext.ensureStrategyBankroll('kalshi_taker', 1000);
    await ext.openStrategyTrade(strategyTrade({ strategy: 'kalshi_taker', venue: 'kalshi', eventId: 'k1', oddsEventId: 'odds2', sportKey: 'soccer_epl', startTime: '2026-12-04T15:00:00Z' }));
    await ext.insertMakerOrder(makerOrder({ eventId: 'ev3', oddsEventId: 'odds3' }));
    const targets = await ext.listClosingTargets();
    expect(targets).toEqual(
      expect.arrayContaining([
        { sportKey: 'basketball_nba', oddsEventId: 'odds1', startTime: '2026-12-03T23:00:00Z' },
        { sportKey: 'soccer_epl', oddsEventId: 'odds2', startTime: '2026-12-04T15:00:00Z' },
        { sportKey: 'basketball_nba', oddsEventId: 'odds3', startTime: '2026-12-03T23:00:00Z' },
      ]),
    );
    expect(targets).toHaveLength(3);
  });
});
