import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import { breakdown, summarizeStrategy, toBetRows, type BetLike } from '../src/dashboard.js';
import type { Scanner } from '../src/scanner.js';
import { buildState, renderDashboard } from '../src/server.js';
import { MemoryStore } from '../src/store/memory.js';
import { MemoryStrategyStore } from '../src/store/memoryStrategies.js';
import { makerOrder, NOW, strategyTrade } from './strategyFixtures.js';

const bet = (over: Partial<BetLike>): BetLike => ({
  id: '1',
  strategy: 'pm_taker',
  createdAt: '2026-11-01T10:00:00Z',
  question: 'Heat vs Magic',
  selection: 'Heat',
  avgPrice: 0.45,
  cost: 10,
  evAtEntry: 0.03,
  status: 'settled',
  pnl: 5,
  closingFairProb: 0.47,
  clv: 0.0444,
  ...over,
});

describe('strategy summary', () => {
  it('counts wins, losses, yield on settled stake and the average CLV of bets that have one', () => {
    const s = summarizeStrategy({
      strategy: 'pm_taker',
      enabled: true,
      startingBankroll: 1000,
      cash: 980,
      bets: [
        bet({ pnl: 12, cost: 10, clv: 0.05 }),
        bet({ pnl: -8, cost: 8, clv: -0.01 }),
        bet({ status: 'open', pnl: null, cost: 5, clv: null }),
        bet({ status: 'void', pnl: 0, cost: 4, clv: 0.02 }),
      ],
      restingOrders: [],
    });
    expect(s).toMatchObject({ wins: 1, losses: 1, settled: 2, open: 1, staked: 18, pnl: 4, openExposure: 5, equity: 985, clvCount: 3 });
    expect(s.roi).toBeCloseTo(4 / 18, 10);
    expect(s.avgClv).toBeCloseTo(0.06 / 3, 10);
    expect(s.venue).toBe('polymarket');
  });

  it('reports no ROI or CLV when nothing has settled or closed, and reserves resting orders', () => {
    const s = summarizeStrategy({
      strategy: 'kalshi_maker',
      enabled: false,
      startingBankroll: 1000,
      cash: 1000,
      bets: [],
      restingOrders: [{ ...makerOrder({ strategy: 'kalshi_maker' }), sizeShares: 10, filledShares: 4, limitPrice: 0.4, feePerShare: 0.01 }],
    });
    expect(s.roi).toBeNull();
    expect(s.avgClv).toBeNull();
    expect(s.resting).toBeCloseTo(6 * 0.41, 10);
    expect(s.equity).toBe(1000);
  });

  it('merges legacy and new-strategy bets newest first', () => {
    const rows = toBetRows(
      [bet({ id: 'a', createdAt: '2026-11-01T10:00:00Z' }), bet({ id: 'c', createdAt: '2026-10-01T10:00:00Z' })],
      [bet({ id: 's1', strategy: 'pm_maker', createdAt: '2026-11-02T10:00:00Z' })],
      2,
    );
    expect(rows.map((r) => r.id)).toEqual(['s1', 'a']);
  });
});

describe('dashboard with strategies', () => {
  const config = loadConfig({ LEAGUES: 'nba', STRATEGY_PM_MAKER_ENABLED: 'true' });

  async function state(cycle: Scanner['lastReport']) {
    const clock = () => NOW;
    const store = new MemoryStore(clock);
    const ext = new MemoryStrategyStore(store, clock);
    await store.ensureBankroll(1000);
    for (const s of ['pm_maker', 'kalshi_taker', 'kalshi_maker'] as const) await ext.ensureStrategyBankroll(s, 1000);
    await ext.openStrategyTrade(strategyTrade({ question: '<b>Heat</b> vs Magic', cost: 20 }));
    const [t] = await ext.listStrategyTrades();
    await ext.recordClv('strategy_trades', t!.id, { closingFairProb: 0.5, closingSnapshotId: null, clv: 0.1111, closingEv: 0.05 });
    await ext.insertMakerOrder(makerOrder({ eventId: 'e9', selection: 'Lakers' }));
    await store.upsertGame({ eventId: 'ev-legacy', slug: 's', title: 'Celtics vs. Knicks', league: 'nba', startTime: NOW.toISOString(), teams: [], markets: [], tokens: [] });
    await store.openTrade({ signalId: null, eventId: 'ev-legacy', marketId: 'm', tokenId: 't', question: 'Celtics vs. Knicks', selection: 'Celtics', outcomeIndex: 0, shares: 10, avgPrice: 0.5, fees: 0, cost: 5, fairProb: 0.55, evAtEntry: 0.1 });
    const scanner = { lastReport: cycle } as Scanner;
    return buildState(store, scanner, config, ext);
  }

  const cycle = (oddsMode: string): Scanner['lastReport'] =>
    ({
      startedAt: '2026-12-03T10:00:00Z',
      finishedAt: '2026-12-03T10:00:05Z',
      oddsMode,
      gamesByLeague: { nba: 3 },
      oddsFetched: [],
      matched: 2,
      errors: [],
      oddsBudget: { usedThisMonth: 40, apiRemaining: 460, available: 3, pool: 455, state: 'paced', refreshHours: 6 },
      closingFetched: [],
      strategies: null,
    }) as unknown as Scanner['lastReport'];

  it('exposes per-strategy summaries, unified bets with CLV, resting orders and the odds budget', async () => {
    const s = await state(cycle('budget_paced'));
    expect(s.strategies.map((x) => x.strategy)).toEqual(['pm_taker', 'pm_taker_plus', 'pm_maker', 'kalshi_taker', 'kalshi_maker']);
    expect(s.strategies.find((x) => x.strategy === 'pm_maker')).toMatchObject({ enabled: true, cash: 980, openExposure: 20, clvCount: 1 });
    expect(s.strategies.find((x) => x.strategy === 'kalshi_taker')).toMatchObject({ enabled: false });
    expect(s.bets.find((b) => b.strategy === 'pm_maker')).toMatchObject({ clv: 0.1111, closingFairProb: 0.5, marketType: 'moneyline' });
    expect(s.bets.find((b) => b.strategy === 'pm_taker')).toMatchObject({ league: 'nba', marketType: 'moneyline' });
    expect(s.makerOrders).toHaveLength(1);
    expect(s.budget).toMatchObject({ usedThisMonth: 40, monthlyBudget: 500, available: 3 });
    expect(s.cash).toBe(995);
  });

  it('renders the comparison table, CLV columns, resting orders and a paced-budget message', async () => {
    const html = renderDashboard(await state(cycle('budget_paced')));
    expect(html).toContain('Comparativa de estrategias');
    expect(html).toContain('CLV medio');
    expect(html).toContain('+11.11%');
    expect(html).toContain('Órdenes límite simuladas');
    expect(html).toContain('Lakers');
    expect(html).toContain('40 de 500');
    expect(html).toContain('ritmo');
    expect(html).not.toContain('presupuesto mensual agotado');
    expect(html).toContain('&lt;b&gt;Heat&lt;/b&gt;');
  });

  it('still says the monthly budget is used up only when it really is', async () => {
    const html = renderDashboard(await state(cycle('budget_exhausted')));
    expect(html).toContain('presupuesto mensual agotado');
  });
});

describe('breakdown', () => {
  const bets: BetLike[] = [
    bet({ id: 'a', strategy: 'pm_taker', marketType: 'moneyline', league: 'nba', pnl: 5, cost: 10, clv: 0.02 }),
    bet({ id: 'b', strategy: 'pm_taker', marketType: 'moneyline', league: 'epl', pnl: -10, cost: 10, clv: null }),
    bet({ id: 'c', strategy: 'pm_taker_plus', marketType: 'spreads', league: 'nba', pnl: 8, cost: 10, clv: 0.04 }),
    bet({ id: 'd', strategy: 'pm_taker_plus', marketType: 'totals', league: 'nhl', status: 'open', pnl: null, cost: 7, clv: null }),
    bet({ id: 'e', strategy: 'pm_taker_plus', marketType: 'spreads', league: 'nhl', pnl: -10, cost: 10, clv: -0.01 }),
  ];

  it('groups results per strategy and market type', () => {
    expect(breakdown(bets, 'marketType')).toEqual([
      { strategy: 'pm_taker', group: 'moneyline', open: 0, settled: 2, wins: 1, staked: 20, pnl: -5, roi: -0.25, avgClv: 0.02, clvCount: 1 },
      { strategy: 'pm_taker_plus', group: 'spreads', open: 0, settled: 2, wins: 1, staked: 20, pnl: -2, roi: -0.1, avgClv: 0.015, clvCount: 2 },
      { strategy: 'pm_taker_plus', group: 'totals', open: 1, settled: 0, wins: 0, staked: 0, pnl: 0, roi: null, avgClv: null, clvCount: 0 },
    ]);
  });

  it('groups by league, treating a missing league or type as unknown/moneyline', () => {
    const rows = breakdown([...bets, bet({ id: 'f', strategy: 'pm_maker', league: undefined, marketType: undefined })], 'league');
    expect(rows.map((r) => [r.strategy, r.group, r.settled])).toEqual([
      ['pm_taker', 'epl', 1],
      ['pm_taker', 'nba', 1],
      ['pm_taker_plus', 'nba', 1],
      ['pm_taker_plus', 'nhl', 1],
      ['pm_maker', '?', 1],
    ]);
    expect(breakdown([bet({ id: 'g', marketType: undefined })], 'marketType')[0]!.group).toBe('moneyline');
  });
});

describe('dashboard breakdown tables', () => {
  it('shows results by market type and league, legacy bets included with their league', async () => {
    const config = loadConfig({ STRATEGY_PM_MAKER_ENABLED: 'true' });
    const clock = () => NOW;
    const store = new MemoryStore(clock);
    const ext = new MemoryStrategyStore(store, clock);
    await store.ensureBankroll(1000);
    await ext.ensureStrategyBankroll('pm_taker_plus', 1000);
    await store.upsertGame({ eventId: 'ev-legacy', slug: 's', title: 'Celtics vs. Knicks', league: 'nba', startTime: NOW.toISOString(), teams: [], markets: [], tokens: [] });
    await store.openTrade({ signalId: null, eventId: 'ev-legacy', marketId: 'm', tokenId: 't', question: 'Celtics vs. Knicks', selection: 'Celtics', outcomeIndex: 0, shares: 10, avgPrice: 0.5, fees: 0, cost: 5, fairProb: 0.55, evAtEntry: 0.1 });
    await ext.openStrategyTrade(strategyTrade({ strategy: 'pm_taker_plus', league: 'nhl', marketType: 'totals', line: 5.5, selection: 'Over 5.5', cost: 9 }));
    const s = await buildState(store, { lastReport: null } as Scanner, config, ext);
    expect(s.byMarketType.map((r) => [r.strategy, r.group, r.open])).toEqual([
      ['pm_taker', 'moneyline', 1],
      ['pm_taker_plus', 'totals', 1],
    ]);
    expect(s.byLeague.map((r) => [r.strategy, r.group])).toEqual([
      ['pm_taker', 'nba'],
      ['pm_taker_plus', 'nhl'],
    ]);
    const html = renderDashboard(s);
    expect(html).toContain('Resultados por tipo de mercado');
    expect(html).toContain('Resultados por liga');
    expect(html).toContain('total (más/menos)');
    expect(html).toContain('NHL');
  });
});
