import type { NewMakerOrder, NewStrategyTrade } from '../src/store/strategyTypes.js';

export const NOW = new Date('2026-12-03T12:00:00Z');

export function strategyTrade(over: Partial<NewStrategyTrade> = {}): NewStrategyTrade {
  return {
    strategy: 'pm_maker',
    venue: 'polymarket',
    signalId: null,
    makerOrderId: null,
    eventId: 'ev1',
    eventTitle: 'Heat vs. Magic',
    league: 'nba',
    startTime: '2026-12-03T23:00:00Z',
    marketId: 'm1',
    tokenId: 't1',
    question: 'Heat vs. Magic',
    selection: 'Heat',
    outcomeIndex: 0,
    shares: 20,
    avgPrice: 0.45,
    fees: 0,
    cost: 9,
    fairProb: 0.5,
    evAtEntry: 0.11,
    oddsEventId: 'odds1',
    sportKey: 'basketball_nba',
    fairKey: 'Miami Heat',
    fairNegate: false,
    marketType: 'moneyline',
    line: null,
    ...over,
  };
}

export function makerOrder(over: Partial<NewMakerOrder> = {}): NewMakerOrder {
  return {
    strategy: 'pm_maker',
    venue: 'polymarket',
    signalId: null,
    eventId: 'ev1',
    eventTitle: 'Heat vs. Magic',
    league: 'nba',
    startTime: '2026-12-03T23:00:00Z',
    marketId: 'm1',
    feedKey: '0xcond',
    tokenId: 't1',
    question: 'Heat vs. Magic',
    selection: 'Heat',
    outcomeIndex: 0,
    limitPrice: 0.45,
    feePerShare: 0,
    sizeShares: 20,
    fairProb: 0.47,
    oddsSnapshotId: null,
    oddsEventId: 'odds1',
    sportKey: 'basketball_nba',
    fairKey: 'Miami Heat',
    fairNegate: false,
    marketType: 'moneyline',
    line: null,
    placedAt: NOW.toISOString(),
    lastPrintTs: Math.floor(NOW.getTime() / 1000),
    ...over,
  };
}
