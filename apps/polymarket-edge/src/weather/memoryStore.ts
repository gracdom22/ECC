import type {
  NewWeatherForecast,
  NewWeatherMakerOrder,
  NewWeatherSignal,
  NewWeatherTrade,
  WeatherForecastRecord,
  WeatherMakerOrderPatch,
  WeatherMakerOrderRecord,
  WeatherSignalRecord,
  WeatherStore,
  WeatherStrategyId,
  WeatherTradeRecord,
  WeatherTradeSettlement,
} from './store.js';

export class MemoryWeatherStore implements WeatherStore {
  readonly kind = 'memory' as const;
  private seq = 1;
  private readonly cash = new Map<WeatherStrategyId, number>();
  private readonly forecasts: WeatherForecastRecord[] = [];
  private readonly signals: WeatherSignalRecord[] = [];
  private readonly signalKeys = new Set<string>();
  private readonly makerOrders: WeatherMakerOrderRecord[] = [];
  private readonly trades: WeatherTradeRecord[] = [];

  constructor(private readonly now: () => Date = () => new Date()) {}

  private nextId(): string {
    return String(this.seq++);
  }

  async ensureBankroll(strategy: WeatherStrategyId, starting: number): Promise<void> {
    if (!this.cash.has(strategy)) this.cash.set(strategy, starting);
  }

  async getCash(strategy: WeatherStrategyId): Promise<number> {
    return this.cash.get(strategy) ?? 0;
  }

  async insertForecast(f: NewWeatherForecast): Promise<WeatherForecastRecord> {
    const rec: WeatherForecastRecord = { ...f, id: this.nextId(), fetchedAt: this.now().toISOString() };
    this.forecasts.push(rec);
    return rec;
  }

  async latestForecast(stationKey: string, targetDate: string): Promise<WeatherForecastRecord | null> {
    for (let i = this.forecasts.length - 1; i >= 0; i--) {
      const f = this.forecasts[i]!;
      if (f.stationKey === stationKey && f.targetDate === targetDate) return f;
    }
    return null;
  }

  async insertSignal(s: NewWeatherSignal): Promise<string | null> {
    const key = `${s.strategy}:${s.tokenId}:${s.forecastId}`;
    if (this.signalKeys.has(key)) return null;
    this.signalKeys.add(key);
    const id = this.nextId();
    this.signals.push({ ...s, id, createdAt: this.now().toISOString() });
    return id;
  }

  async recentSignals(limit: number): Promise<WeatherSignalRecord[]> {
    return [...this.signals].reverse().slice(0, limit);
  }

  async insertMakerOrder(o: NewWeatherMakerOrder): Promise<WeatherMakerOrderRecord> {
    const exists = this.makerOrders.some((x) => x.status === 'open' && x.tokenId === o.tokenId);
    if (exists) throw new Error(`open weather maker order already exists for token ${o.tokenId}`);
    const rec: WeatherMakerOrderRecord = {
      ...o,
      id: this.nextId(),
      filledShares: 0,
      queueConsumedShares: 0,
      status: 'open',
      cancelReason: null,
      closedAt: null,
    };
    this.makerOrders.push(rec);
    return rec;
  }

  async updateMakerOrder(id: string, patch: WeatherMakerOrderPatch): Promise<void> {
    const idx = this.makerOrders.findIndex((o) => o.id === id);
    if (idx < 0) return;
    this.makerOrders[idx] = { ...this.makerOrders[idx]!, ...patch };
  }

  async listMakerOrders(opts: { status?: WeatherMakerOrderRecord['status']; limit?: number } = {}): Promise<WeatherMakerOrderRecord[]> {
    let rows = [...this.makerOrders].reverse();
    if (opts.status) rows = rows.filter((o) => o.status === opts.status);
    return rows.slice(0, opts.limit ?? 5000);
  }

  async openTrade(t: NewWeatherTrade): Promise<WeatherTradeRecord> {
    const cur = this.cash.get(t.strategy);
    if (cur === undefined) throw new Error(`weather bankroll for ${t.strategy} not initialised`);
    if (t.cost > cur + 1e-9) throw new Error(`insufficient weather paper cash for ${t.strategy}: need ${t.cost}, have ${cur}`);
    if (this.trades.some((x) => x.strategy === t.strategy && x.tokenId === t.tokenId)) {
      throw new Error(`weather trade already exists for ${t.strategy} token ${t.tokenId}`);
    }
    this.cash.set(t.strategy, Math.max(0, cur - t.cost));
    const rec: WeatherTradeRecord = {
      ...t,
      id: this.nextId(),
      status: 'open',
      createdAt: this.now().toISOString(),
      settledAt: null,
      payout: null,
      pnl: null,
      resolutionPrice: null,
      observedMetarMaxC: null,
      observedSettlementValue: null,
      modelBrier: null,
      marketBrier: null,
      modelLogLoss: null,
      marketLogLoss: null,
    };
    this.trades.push(rec);
    return rec;
  }

  async settleTrade(id: string, s: WeatherTradeSettlement): Promise<void> {
    const idx = this.trades.findIndex((t) => t.id === id && t.status === 'open');
    if (idx < 0) return;
    const prev = this.trades[idx]!;
    this.trades[idx] = {
      ...prev,
      status: 'settled',
      settledAt: this.now().toISOString(),
      payout: s.payout,
      pnl: s.pnl,
      resolutionPrice: s.resolutionPrice,
      observedMetarMaxC: s.observedMetarMaxC,
      observedSettlementValue: s.observedSettlementValue,
      modelBrier: s.modelBrier,
      marketBrier: s.marketBrier,
      modelLogLoss: s.modelLogLoss,
      marketLogLoss: s.marketLogLoss,
    };
    this.cash.set(prev.strategy, (this.cash.get(prev.strategy) ?? 0) + s.payout);
  }

  async listTrades(opts: { strategy?: WeatherStrategyId; status?: WeatherTradeRecord['status']; limit?: number } = {}): Promise<WeatherTradeRecord[]> {
    let rows = [...this.trades].reverse();
    if (opts.strategy) rows = rows.filter((t) => t.strategy === opts.strategy);
    if (opts.status) rows = rows.filter((t) => t.status === opts.status);
    return rows.slice(0, opts.limit ?? 5000);
  }
}
