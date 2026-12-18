import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import type { WeatherModelKey } from './calibration.js';
import type { WeatherRegion } from './stations.js';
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

type Row = Record<string, unknown>;

function check<T>(res: { data: T | null; error: { message: string } | null }, what: string): T {
  if (res.error) throw new Error(`Supabase ${what} failed: ${res.error.message}`);
  return (res.data ?? []) as T;
}

const n = (v: unknown): number => Number(v);
const nOrNull = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));
const sOrNull = (v: unknown): string | null => (v === null || v === undefined ? null : String(v));

function toForecast(r: Row): WeatherForecastRecord {
  return {
    id: String(r.id),
    fetchedAt: String(r.fetched_at),
    stationKey: String(r.station_key),
    icao: String(r.icao),
    targetDate: String(r.target_date),
    muC: n(r.mu_c),
    sigmaC: n(r.sigma_c),
    rawMuC: n(r.raw_mu_c),
    rawSpreadC: n(r.raw_spread_c),
    memberStdC: n(r.member_std_c),
    memberCount: n(r.member_count),
    modelMeans: (r.model_means as Partial<Record<WeatherModelKey, number>>) ?? {},
    nwsHighC: nOrNull(r.nws_high_c),
  };
}

function toSignal(r: Row): WeatherSignalRecord {
  return {
    id: String(r.id),
    createdAt: String(r.created_at),
    strategy: r.strategy as WeatherStrategyId,
    stationKey: String(r.station_key),
    region: r.region as WeatherRegion,
    targetDate: String(r.target_date),
    eventId: String(r.event_id),
    marketId: String(r.market_id),
    tokenId: String(r.token_id),
    bucketLabel: String(r.bucket_label),
    forecastId: String(r.forecast_id),
    modelProb: n(r.model_prob),
    marketPrice: n(r.market_price),
    bestBid: nOrNull(r.best_bid),
    bestAsk: nOrNull(r.best_ask),
    feePerShare: n(r.fee_per_share),
    cost: n(r.cost),
    edge: n(r.edge),
    ev: n(r.ev),
    suggestedStake: n(r.suggested_stake),
    status: r.status as WeatherSignalRecord['status'],
    reason: sOrNull(r.reason),
  };
}

function toOrder(r: Row): WeatherMakerOrderRecord {
  return {
    id: String(r.id),
    strategy: 'weather_pm_maker',
    signalId: sOrNull(r.signal_id),
    stationKey: String(r.station_key),
    region: r.region as WeatherRegion,
    targetDate: String(r.target_date),
    targetDayEndUtc: String(r.target_day_end_utc),
    eventId: String(r.event_id),
    eventTitle: String(r.event_title),
    marketId: String(r.market_id),
    conditionId: String(r.condition_id),
    tokenId: String(r.token_id),
    bucketLabel: String(r.bucket_label),
    outcomeIndex: n(r.outcome_index),
    limitPrice: n(r.limit_price),
    sizeShares: n(r.size_shares),
    filledShares: n(r.filled_shares),
    modelProb: n(r.model_prob),
    marketPriceAtEntry: n(r.market_price_at_entry),
    forecastId: sOrNull(r.forecast_id),
    queueAheadShares: n(r.queue_ahead_shares),
    queueConsumedShares: n(r.queue_consumed_shares),
    placedAt: String(r.placed_at),
    lastPrintTs: n(r.last_print_ts),
    status: r.status as WeatherMakerOrderRecord['status'],
    cancelReason: sOrNull(r.cancel_reason),
    closedAt: sOrNull(r.closed_at),
  };
}

function toTrade(r: Row): WeatherTradeRecord {
  return {
    id: String(r.id),
    strategy: r.strategy as WeatherStrategyId,
    signalId: sOrNull(r.signal_id),
    makerOrderId: sOrNull(r.maker_order_id),
    stationKey: String(r.station_key),
    region: r.region as WeatherRegion,
    targetDate: String(r.target_date),
    targetDayEndUtc: String(r.target_day_end_utc),
    eventId: String(r.event_id),
    eventTitle: String(r.event_title),
    marketId: String(r.market_id),
    tokenId: String(r.token_id),
    bucketLabel: String(r.bucket_label),
    outcomeIndex: n(r.outcome_index),
    shares: n(r.shares),
    avgPrice: n(r.avg_price),
    fees: n(r.fees),
    cost: n(r.cost),
    estimatedRebateUsd: n(r.estimated_rebate_usd),
    modelProb: n(r.model_prob),
    marketPriceAtEntry: n(r.market_price_at_entry),
    edgeAtEntry: n(r.edge_at_entry),
    evAtEntry: n(r.ev_at_entry),
    status: r.status as WeatherTradeRecord['status'],
    createdAt: String(r.created_at),
    settledAt: sOrNull(r.settled_at),
    payout: nOrNull(r.payout),
    pnl: nOrNull(r.pnl),
    resolutionPrice: nOrNull(r.resolution_price),
    observedMetarMaxC: nOrNull(r.observed_metar_max_c),
    observedSettlementValue: nOrNull(r.observed_settlement_value),
    modelBrier: nOrNull(r.model_brier),
    marketBrier: nOrNull(r.market_brier),
    modelLogLoss: nOrNull(r.model_log_loss),
    marketLogLoss: nOrNull(r.market_log_loss),
  };
}

/** Strictly isolated Supabase persistence for weather_* tables only (service_role key). */
export class SupabaseWeatherStore implements WeatherStore {
  readonly kind = 'supabase' as const;
  private readonly db: SupabaseClient;

  constructor(url: string, secretKey: string) {
    this.db = createClient(url, secretKey, { auth: { persistSession: false, autoRefreshToken: false } });
  }

  async ensureBankroll(strategy: WeatherStrategyId, starting: number): Promise<void> {
    check(await this.db.rpc('ensure_weather_bankroll', { p_strategy: strategy, p_starting: starting }), 'ensure_weather_bankroll');
  }

  async getCash(strategy: WeatherStrategyId): Promise<number> {
    const rows = check(
      await this.db.from('weather_bankroll').select('balance_after').eq('strategy', strategy).order('id', { ascending: false }).limit(1),
      'weather cash',
    ) as Row[];
    return rows[0] ? n(rows[0].balance_after) : 0;
  }

  async insertForecast(f: NewWeatherForecast): Promise<WeatherForecastRecord> {
    const rows = check(
      await this.db
        .from('weather_forecasts')
        .insert({
          station_key: f.stationKey,
          icao: f.icao,
          target_date: f.targetDate,
          mu_c: f.muC,
          sigma_c: f.sigmaC,
          raw_mu_c: f.rawMuC,
          raw_spread_c: f.rawSpreadC,
          member_std_c: f.memberStdC,
          member_count: f.memberCount,
          model_means: f.modelMeans,
          nws_high_c: f.nwsHighC,
        })
        .select('*'),
      'insert weather_forecasts',
    ) as Row[];
    return toForecast(rows[0]!);
  }

  async latestForecast(stationKey: string, targetDate: string): Promise<WeatherForecastRecord | null> {
    const rows = check(
      await this.db
        .from('weather_forecasts')
        .select('*')
        .eq('station_key', stationKey)
        .eq('target_date', targetDate)
        .order('id', { ascending: false })
        .limit(1),
      'latest weather_forecast',
    ) as Row[];
    return rows[0] ? toForecast(rows[0]) : null;
  }

  async insertSignal(s: NewWeatherSignal): Promise<string | null> {
    const rows = check(
      await this.db
        .from('weather_signals')
        .upsert(
          {
            strategy: s.strategy,
            station_key: s.stationKey,
            region: s.region,
            target_date: s.targetDate,
            event_id: s.eventId,
            market_id: s.marketId,
            token_id: s.tokenId,
            bucket_label: s.bucketLabel,
            forecast_id: Number(s.forecastId),
            model_prob: s.modelProb,
            market_price: s.marketPrice,
            best_bid: s.bestBid,
            best_ask: s.bestAsk,
            fee_per_share: s.feePerShare,
            cost: s.cost,
            edge: s.edge,
            ev: s.ev,
            suggested_stake: s.suggestedStake,
            status: s.status,
            reason: s.reason,
          },
          { onConflict: 'strategy,token_id,forecast_id', ignoreDuplicates: true },
        )
        .select('id'),
      'insert weather_signals',
    ) as Row[];
    return rows[0] ? String(rows[0].id) : null;
  }

  async recentSignals(limit: number): Promise<WeatherSignalRecord[]> {
    return (check(await this.db.from('weather_signals').select('*').order('id', { ascending: false }).limit(limit), 'list weather_signals') as Row[]).map(
      toSignal,
    );
  }

  async insertMakerOrder(o: NewWeatherMakerOrder): Promise<WeatherMakerOrderRecord> {
    const rows = check(
      await this.db
        .from('weather_maker_orders')
        .insert({
          strategy: o.strategy,
          signal_id: o.signalId === null ? null : Number(o.signalId),
          station_key: o.stationKey,
          region: o.region,
          target_date: o.targetDate,
          target_day_end_utc: o.targetDayEndUtc,
          event_id: o.eventId,
          event_title: o.eventTitle,
          market_id: o.marketId,
          condition_id: o.conditionId,
          token_id: o.tokenId,
          bucket_label: o.bucketLabel,
          outcome_index: o.outcomeIndex,
          limit_price: o.limitPrice,
          size_shares: o.sizeShares,
          model_prob: o.modelProb,
          market_price_at_entry: o.marketPriceAtEntry,
          forecast_id: o.forecastId === null ? null : Number(o.forecastId),
          queue_ahead_shares: o.queueAheadShares,
          queue_consumed_shares: 0,
          placed_at: o.placedAt,
          last_print_ts: o.lastPrintTs,
        })
        .select('*'),
      'insert weather_maker_orders',
    ) as Row[];
    return toOrder(rows[0]!);
  }

  async updateMakerOrder(id: string, patch: WeatherMakerOrderPatch): Promise<void> {
    const row: Row = {};
    if (patch.filledShares !== undefined) row.filled_shares = patch.filledShares;
    if (patch.lastPrintTs !== undefined) row.last_print_ts = patch.lastPrintTs;
    if (patch.queueConsumedShares !== undefined) row.queue_consumed_shares = patch.queueConsumedShares;
    if (patch.status !== undefined) row.status = patch.status;
    if (patch.cancelReason !== undefined) row.cancel_reason = patch.cancelReason;
    if (patch.closedAt !== undefined) row.closed_at = patch.closedAt;
    if (patch.modelProb !== undefined) row.model_prob = patch.modelProb;
    if (patch.forecastId !== undefined) row.forecast_id = patch.forecastId === null ? null : Number(patch.forecastId);
    check(await this.db.from('weather_maker_orders').update(row).eq('id', Number(id)), 'update weather_maker_orders');
  }

  async listMakerOrders(opts: { status?: WeatherMakerOrderRecord['status']; limit?: number } = {}): Promise<WeatherMakerOrderRecord[]> {
    let q = this.db.from('weather_maker_orders').select('*').order('id', { ascending: false }).limit(opts.limit ?? 5000);
    if (opts.status) q = q.eq('status', opts.status);
    return (check(await q, 'list weather_maker_orders') as Row[]).map(toOrder);
  }

  async openTrade(t: NewWeatherTrade): Promise<WeatherTradeRecord> {
    const row = check(
      await this.db.rpc('open_weather_trade', {
        p: {
          strategy: t.strategy,
          signal_id: t.signalId,
          maker_order_id: t.makerOrderId,
          station_key: t.stationKey,
          region: t.region,
          target_date: t.targetDate,
          target_day_end_utc: t.targetDayEndUtc,
          event_id: t.eventId,
          event_title: t.eventTitle,
          market_id: t.marketId,
          token_id: t.tokenId,
          bucket_label: t.bucketLabel,
          outcome_index: t.outcomeIndex,
          shares: t.shares,
          avg_price: t.avgPrice,
          fees: t.fees,
          cost: t.cost,
          estimated_rebate_usd: t.estimatedRebateUsd,
          model_prob: t.modelProb,
          market_price_at_entry: t.marketPriceAtEntry,
          edge_at_entry: t.edgeAtEntry,
          ev_at_entry: t.evAtEntry,
        },
      }),
      'open_weather_trade',
    );
    return toTrade(row as Row);
  }

  async settleTrade(id: string, s: WeatherTradeSettlement): Promise<void> {
    check(
      await this.db.rpc('settle_weather_trade', {
        p_trade_id: Number(id),
        p_payout: s.payout,
        p_pnl: s.pnl,
        p_resolution_price: s.resolutionPrice,
        p_observed_metar_max_c: s.observedMetarMaxC,
        p_observed_settlement_value: s.observedSettlementValue,
        p_model_brier: s.modelBrier,
        p_market_brier: s.marketBrier,
        p_model_log_loss: s.modelLogLoss,
        p_market_log_loss: s.marketLogLoss,
      }),
      'settle_weather_trade',
    );
  }

  async listTrades(opts: { strategy?: WeatherStrategyId; status?: WeatherTradeRecord['status']; limit?: number } = {}): Promise<WeatherTradeRecord[]> {
    let q = this.db.from('weather_trades').select('*').order('id', { ascending: false }).limit(opts.limit ?? 5000);
    if (opts.strategy) q = q.eq('strategy', opts.strategy);
    if (opts.status) q = q.eq('status', opts.status);
    return (check(await q, 'list weather_trades') as Row[]).map(toTrade);
  }
}
