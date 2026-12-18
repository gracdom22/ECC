import type { Settlement } from '../engine/settle.js';
import type { LineMarket } from '../types.js';
import type { MemoryStore } from './memory.js';
import type {
  ClosingTarget,
  ClvCandidate,
  ClvRecord,
  LineSnapshotRecord,
  MakerOrderPatch,
  MakerOrderRecord,
  NewLineSnapshot,
  NewMakerOrder,
  NewStrategySignal,
  NewStrategyTrade,
  SnapshotRecord,
  StrategyId,
  StrategySignalRecord,
  StrategyStore,
  StrategyTradeRecord,
  TradeTable,
} from './strategyTypes.js';

interface LedgerRow {
  strategy: StrategyId;
  kind: 'deposit' | 'trade_open' | 'trade_settle';
  amount: number;
  balanceAfter: number;
  tradeId: string | null;
}

const round6 = (x: number) => Math.round(x * 1e6) / 1e6;

/** In-memory counterpart of the strategy tables, sharing snapshots and legacy trades with a MemoryStore. */
export class MemoryStrategyStore implements StrategyStore {
  readonly trades: StrategyTradeRecord[] = [];
  readonly signals: StrategySignalRecord[] = [];
  readonly orders: MakerOrderRecord[] = [];
  readonly ledger: LedgerRow[] = [];
  readonly lineSnapshots: LineSnapshotRecord[] = [];
  private readonly clvDone = new Set<string>();
  private seq = 0;

  constructor(
    private readonly legacy: MemoryStore,
    private readonly clock: () => Date = () => new Date(),
  ) {}

  private nextId(): string {
    this.seq += 1;
    return `s${this.seq}`;
  }

  private snapshotRecord(s: MemoryStore['snapshots'][number]): SnapshotRecord {
    return { id: s.id, oddsEventId: s.oddsEventId, sportKey: s.sportKey, fetchedAt: s.fetchedAt, commenceTime: s.commenceTime, outcomes: s.outcomes, fairProbs: s.fairProbs };
  }

  private legacySnapshotFor(signalId: string | null) {
    const sig = signalId ? this.legacy.signals.find((x) => x.id === signalId) : undefined;
    return sig ? this.legacy.snapshots.find((s) => s.id === sig.oddsSnapshotId) : undefined;
  }

  async listClvCandidates(): Promise<ClvCandidate[]> {
    const legacy: ClvCandidate[] = this.legacy.trades
      .filter((t) => !this.clvDone.has(`paper_trades:${t.id}`))
      .map((t) => ({
        table: 'paper_trades',
        tradeId: t.id,
        strategy: 'pm_taker',
        avgPrice: t.avgPrice,
        shares: t.shares,
        cost: t.cost,
        fairProb: t.fairProb,
        startTime: this.legacy.games.get(t.eventId)?.startTime ?? null,
        marketType: 'moneyline',
        oddsEventId: null,
        fairKey: null,
        fairNegate: null,
        entrySnapshotId: this.legacySnapshotFor(t.signalId)?.id ?? null,
      }));
    const ext: ClvCandidate[] = this.trades
      .filter((t) => !this.clvDone.has(`strategy_trades:${t.id}`))
      .map((t) => ({
        table: 'strategy_trades',
        tradeId: t.id,
        strategy: t.strategy,
        avgPrice: t.avgPrice,
        shares: t.shares,
        cost: t.cost,
        fairProb: t.fairProb,
        startTime: t.startTime,
        marketType: t.marketType,
        oddsEventId: t.oddsEventId,
        fairKey: t.fairKey,
        fairNegate: t.fairNegate,
        entrySnapshotId: null,
      }));
    return [...legacy, ...ext];
  }

  async getSnapshot(id: string): Promise<SnapshotRecord | null> {
    const s = this.legacy.snapshots.find((x) => x.id === id);
    return s ? this.snapshotRecord(s) : null;
  }

  async snapshotsForOddsEvent(oddsEventId: string, beforeIso: string): Promise<SnapshotRecord[]> {
    const before = Date.parse(beforeIso);
    return this.legacy.snapshots
      .filter((s) => s.oddsEventId === oddsEventId && Date.parse(s.fetchedAt) < before)
      .map((s) => this.snapshotRecord(s))
      .reverse();
  }

  async insertLineSnapshot(s: NewLineSnapshot): Promise<void> {
    this.lineSnapshots.push({ ...s, id: this.nextId(), fetchedAt: this.clock().toISOString() });
  }

  async lineSnapshotsForOddsEvent(oddsEventId: string, market: LineMarket, beforeIso: string): Promise<LineSnapshotRecord[]> {
    const before = Date.parse(beforeIso);
    return this.lineSnapshots.filter((s) => s.oddsEventId === oddsEventId && s.market === market && Date.parse(s.fetchedAt) < before).reverse();
  }

  async recordClv(table: TradeTable, tradeId: string, r: ClvRecord): Promise<void> {
    this.clvDone.add(`${table}:${tradeId}`);
    const patch = { closingFairProb: r.closingFairProb, clv: r.clv, closingEv: r.closingEv };
    if (table === 'paper_trades') {
      const i = this.legacy.trades.findIndex((t) => t.id === tradeId);
      if (i >= 0) this.legacy.trades[i] = { ...this.legacy.trades[i]!, ...patch };
    } else {
      const i = this.trades.findIndex((t) => t.id === tradeId);
      if (i >= 0) this.trades[i] = { ...this.trades[i]!, ...patch };
    }
  }

  async legacyTradeLeagues(): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    for (const t of this.legacy.trades) {
      const league = this.legacy.games.get(t.eventId)?.league;
      if (league) out.set(t.id, league);
    }
    return out;
  }

  async listClosingTargets(): Promise<ClosingTarget[]> {
    const out: ClosingTarget[] = [];
    for (const t of this.legacy.trades.filter((x) => x.status === 'open')) {
      const snap = this.legacySnapshotFor(t.signalId);
      if (snap) out.push({ sportKey: snap.sportKey, oddsEventId: snap.oddsEventId, startTime: this.legacy.games.get(t.eventId)?.startTime ?? snap.commenceTime });
    }
    for (const t of this.trades.filter((x) => x.status === 'open')) out.push({ sportKey: t.sportKey, oddsEventId: t.oddsEventId, startTime: t.startTime });
    for (const o of this.orders.filter((x) => x.status === 'open')) out.push({ sportKey: o.sportKey, oddsEventId: o.oddsEventId, startTime: o.startTime });
    return out;
  }

  async ensureStrategyBankroll(strategy: StrategyId, starting: number): Promise<void> {
    if (!this.ledger.some((l) => l.strategy === strategy)) this.ledger.push({ strategy, kind: 'deposit', amount: starting, balanceAfter: starting, tradeId: null });
  }

  async getStrategyCash(strategy: StrategyId): Promise<number> {
    return this.ledger.filter((l) => l.strategy === strategy).at(-1)?.balanceAfter ?? 0;
  }

  async insertStrategySignal(s: NewStrategySignal): Promise<string | null> {
    if (this.signals.some((x) => x.strategy === s.strategy && x.tokenId === s.tokenId && x.oddsSnapshotId === s.oddsSnapshotId)) return null;
    const id = this.nextId();
    this.signals.push({ ...s, id, createdAt: this.clock().toISOString() });
    return id;
  }

  async recentStrategySignals(limit: number): Promise<StrategySignalRecord[]> {
    return this.signals.slice(-limit).reverse();
  }

  async openStrategyTrade(t: NewStrategyTrade): Promise<StrategyTradeRecord> {
    const cash = await this.getStrategyCash(t.strategy);
    if (t.cost <= 0 || t.cost > cash + 1e-9) throw new Error(`Insufficient paper cash for ${t.strategy}: need ${t.cost}, have ${cash}`);
    if (this.trades.some((x) => x.strategy === t.strategy && x.eventId === t.eventId)) throw new Error(`${t.strategy} already holds a position on ${t.eventId}`);
    const trade: StrategyTradeRecord = {
      ...t,
      id: this.nextId(),
      status: 'open',
      createdAt: this.clock().toISOString(),
      settledAt: null,
      payout: null,
      pnl: null,
      resolutionPrice: null,
      closingFairProb: null,
      clv: null,
      closingEv: null,
    };
    this.trades.push(trade);
    this.ledger.push({ strategy: t.strategy, kind: 'trade_open', amount: -t.cost, balanceAfter: round6(cash - t.cost), tradeId: trade.id });
    return trade;
  }

  async settleStrategyTrade(id: string, s: Settlement): Promise<void> {
    const i = this.trades.findIndex((t) => t.id === id);
    const trade = this.trades[i];
    if (!trade || trade.status !== 'open') return;
    this.trades[i] = { ...trade, status: 'settled', settledAt: this.clock().toISOString(), payout: s.payout, pnl: s.pnl, resolutionPrice: s.resolutionPrice };
    const cash = await this.getStrategyCash(trade.strategy);
    this.ledger.push({ strategy: trade.strategy, kind: 'trade_settle', amount: s.payout, balanceAfter: round6(cash + s.payout), tradeId: id });
  }

  async listStrategyTrades(opts: { strategy?: StrategyId; status?: StrategyTradeRecord['status']; limit?: number } = {}): Promise<StrategyTradeRecord[]> {
    const rows = this.trades.filter((t) => (!opts.strategy || t.strategy === opts.strategy) && (!opts.status || t.status === opts.status)).reverse();
    return opts.limit ? rows.slice(0, opts.limit) : rows;
  }

  async insertMakerOrder(o: NewMakerOrder): Promise<MakerOrderRecord> {
    if (this.orders.some((x) => x.status === 'open' && x.strategy === o.strategy && x.eventId === o.eventId)) throw new Error(`${o.strategy} already has an open order on ${o.eventId}`);
    const order: MakerOrderRecord = {
      ...o,
      id: this.nextId(),
      filledShares: 0,
      fillMode: o.fillMode ?? 'touch',
      queueAheadShares: o.queueAheadShares ?? 0,
      queueConsumedShares: 0,
      status: 'open',
      cancelReason: null,
      closedAt: null,
    };
    this.orders.push(order);
    return order;
  }

  async updateMakerOrder(id: string, patch: MakerOrderPatch): Promise<void> {
    const i = this.orders.findIndex((o) => o.id === id);
    if (i >= 0) this.orders[i] = { ...this.orders[i]!, ...patch };
  }

  async listMakerOrders(opts: { status?: MakerOrderRecord['status']; strategy?: StrategyId; limit?: number } = {}): Promise<MakerOrderRecord[]> {
    const rows = this.orders.filter((o) => (!opts.status || o.status === opts.status) && (!opts.strategy || o.strategy === opts.strategy)).reverse();
    return opts.limit ? rows.slice(0, opts.limit) : rows;
  }
}
