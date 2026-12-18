import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import type { Settlement } from '../engine/settle.js';
import type { BookOutcome, LineMarket, LineOutcome, MarketType } from '../types.js';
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

type Row = Record<string, unknown>;

function check<T>(res: { data: T | null; error: { message: string } | null }, what: string): T {
  if (res.error) throw new Error(`Supabase ${what} failed: ${res.error.message}`);
  return (res.data ?? []) as T;
}

const n = (v: unknown): number => Number(v);
const nOrNull = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));
const sOrNull = (v: unknown): string | null => (v === null || v === undefined ? null : String(v));
const one = <T>(v: T | T[] | null | undefined): T | null => (Array.isArray(v) ? (v[0] ?? null) : (v ?? null));

function toSnapshot(r: Row): SnapshotRecord {
  return {
    id: String(r.id),
    oddsEventId: String(r.odds_event_id),
    sportKey: String(r.sport_key),
    fetchedAt: String(r.fetched_at),
    commenceTime: String(r.commence_time),
    outcomes: r.outcomes as BookOutcome[],
    fairProbs: (r.fair_probs as Record<string, number> | null) ?? null,
  };
}

const marketTypeOf = (v: unknown): MarketType => (v === 'spreads' || v === 'totals' ? v : 'moneyline');

function toLineSnapshot(r: Row): LineSnapshotRecord {
  return {
    id: String(r.id),
    oddsEventId: String(r.odds_event_id),
    sportKey: String(r.sport_key),
    market: r.market === 'totals' ? 'totals' : 'spreads',
    commenceTime: String(r.commence_time),
    bookmakerLastUpdate: sOrNull(r.bookmaker_last_update),
    fetchedAt: String(r.fetched_at),
    outcomes: r.outcomes as LineOutcome[],
  };
}

function toStrategyTrade(r: Row): StrategyTradeRecord {
  return {
    id: String(r.id),
    strategy: r.strategy as StrategyId,
    venue: r.venue as StrategyTradeRecord['venue'],
    signalId: sOrNull(r.signal_id),
    makerOrderId: sOrNull(r.maker_order_id),
    eventId: String(r.event_id),
    eventTitle: String(r.event_title),
    league: String(r.league),
    startTime: String(r.start_time),
    marketId: String(r.market_id),
    tokenId: String(r.token_id),
    question: String(r.question),
    selection: String(r.selection),
    outcomeIndex: n(r.outcome_index),
    shares: n(r.shares),
    avgPrice: n(r.avg_price),
    fees: n(r.fees),
    cost: n(r.cost),
    fairProb: n(r.fair_prob),
    evAtEntry: n(r.ev_at_entry),
    oddsEventId: String(r.odds_event_id),
    sportKey: String(r.sport_key),
    fairKey: String(r.fair_key),
    fairNegate: Boolean(r.fair_negate),
    marketType: marketTypeOf(r.market_type),
    line: nOrNull(r.line),
    status: r.status as StrategyTradeRecord['status'],
    createdAt: String(r.created_at),
    settledAt: sOrNull(r.settled_at),
    payout: nOrNull(r.payout),
    pnl: nOrNull(r.pnl),
    resolutionPrice: nOrNull(r.resolution_price),
    closingFairProb: nOrNull(r.closing_fair_prob),
    clv: nOrNull(r.clv),
    closingEv: nOrNull(r.closing_ev),
  };
}

function toSignal(r: Row): StrategySignalRecord {
  return {
    id: String(r.id),
    createdAt: String(r.created_at),
    strategy: r.strategy as StrategyId,
    venue: r.venue as StrategySignalRecord['venue'],
    marketType: marketTypeOf(r.market_type),
    line: nOrNull(r.line),
    eventId: String(r.event_id),
    marketId: String(r.market_id),
    tokenId: String(r.token_id),
    question: String(r.question),
    selection: String(r.selection),
    oddsSnapshotId: String(r.odds_snapshot_id),
    fairProb: n(r.fair_prob),
    price: n(r.price),
    bestBid: nOrNull(r.best_bid),
    bestAsk: nOrNull(r.best_ask),
    feePerShare: n(r.fee_per_share),
    cost: n(r.cost),
    ev: n(r.ev),
    fullKelly: n(r.full_kelly),
    suggestedStake: n(r.suggested_stake),
    status: r.status as StrategySignalRecord['status'],
    reason: sOrNull(r.reason),
  };
}

function toOrder(r: Row): MakerOrderRecord {
  return {
    id: String(r.id),
    strategy: r.strategy as MakerOrderRecord['strategy'],
    venue: r.venue as MakerOrderRecord['venue'],
    signalId: sOrNull(r.signal_id),
    eventId: String(r.event_id),
    eventTitle: String(r.event_title),
    league: String(r.league),
    startTime: String(r.start_time),
    marketId: String(r.market_id),
    feedKey: String(r.feed_key),
    tokenId: String(r.token_id),
    question: String(r.question),
    selection: String(r.selection),
    outcomeIndex: n(r.outcome_index),
    limitPrice: n(r.limit_price),
    feePerShare: n(r.fee_per_share),
    sizeShares: n(r.size_shares),
    filledShares: n(r.filled_shares),
    fairProb: n(r.fair_prob),
    oddsSnapshotId: sOrNull(r.odds_snapshot_id),
    oddsEventId: String(r.odds_event_id),
    sportKey: String(r.sport_key),
    fairKey: String(r.fair_key),
    fairNegate: Boolean(r.fair_negate),
    marketType: marketTypeOf(r.market_type),
    line: nOrNull(r.line),
    placedAt: String(r.placed_at),
    lastPrintTs: n(r.last_print_ts),
    fillMode: r.fill_mode === 'queue' ? 'queue' : 'touch',
    queueAheadShares: r.queue_ahead_shares == null ? 0 : n(r.queue_ahead_shares),
    queueConsumedShares: r.queue_consumed_shares == null ? 0 : n(r.queue_consumed_shares),
    status: r.status as MakerOrderRecord['status'],
    cancelReason: sOrNull(r.cancel_reason),
    closedAt: sOrNull(r.closed_at),
  };
}

/** Server-side only (secret key). Reads the original taker's tables, but only ever writes their CLV columns. */
export class SupabaseStrategyStore implements StrategyStore {
  private readonly db: SupabaseClient;

  constructor(url: string, secretKey: string) {
    this.db = createClient(url, secretKey, { auth: { persistSession: false, autoRefreshToken: false } });
  }

  async listClvCandidates(): Promise<ClvCandidate[]> {
    const legacy = check(
      await this.db
        .from('paper_trades')
        .select('id, avg_price, shares, cost, fair_prob, signal:signals(odds_snapshot_id), event:events(start_time)')
        .is('clv_computed_at', null)
        .limit(500),
      'clv candidates (paper_trades)',
    ) as Row[];
    const ext = check(
      await this.db.from('strategy_trades').select('id, strategy, avg_price, shares, cost, fair_prob, start_time, odds_event_id, fair_key, fair_negate, market_type').is('clv_computed_at', null).limit(500),
      'clv candidates (strategy_trades)',
    ) as Row[];
    return [
      ...legacy.map((r): ClvCandidate => {
        const signal = one(r.signal as Row | Row[] | null);
        const event = one(r.event as Row | Row[] | null);
        return {
          table: 'paper_trades',
          tradeId: String(r.id),
          strategy: 'pm_taker',
          avgPrice: n(r.avg_price),
          shares: n(r.shares),
          cost: n(r.cost),
          fairProb: n(r.fair_prob),
          startTime: event ? String(event.start_time) : null,
          marketType: 'moneyline',
          oddsEventId: null,
          fairKey: null,
          fairNegate: null,
          entrySnapshotId: signal ? sOrNull(signal.odds_snapshot_id) : null,
        };
      }),
      ...ext.map(
        (r): ClvCandidate => ({
          table: 'strategy_trades',
          tradeId: String(r.id),
          strategy: r.strategy as StrategyId,
          avgPrice: n(r.avg_price),
          shares: n(r.shares),
          cost: n(r.cost),
          fairProb: n(r.fair_prob),
          startTime: String(r.start_time),
          marketType: marketTypeOf(r.market_type),
          oddsEventId: String(r.odds_event_id),
          fairKey: String(r.fair_key),
          fairNegate: Boolean(r.fair_negate),
          entrySnapshotId: null,
        }),
      ),
    ];
  }

  async getSnapshot(id: string): Promise<SnapshotRecord | null> {
    const rows = check(await this.db.from('odds_snapshots').select('*').eq('id', Number(id)).limit(1), 'get odds_snapshot') as Row[];
    return rows[0] ? toSnapshot(rows[0]) : null;
  }

  async snapshotsForOddsEvent(oddsEventId: string, beforeIso: string): Promise<SnapshotRecord[]> {
    const rows = check(
      await this.db.from('odds_snapshots').select('*').eq('odds_event_id', oddsEventId).lt('fetched_at', beforeIso).order('fetched_at', { ascending: false }).limit(20),
      'snapshots for odds event',
    ) as Row[];
    return rows.map(toSnapshot);
  }

  async insertLineSnapshot(s: NewLineSnapshot): Promise<void> {
    check(
      await this.db.from('line_snapshots').insert({
        odds_event_id: s.oddsEventId,
        sport_key: s.sportKey,
        market: s.market,
        commence_time: s.commenceTime,
        bookmaker_last_update: s.bookmakerLastUpdate,
        outcomes: s.outcomes,
      }),
      'insert line_snapshots',
    );
  }

  async lineSnapshotsForOddsEvent(oddsEventId: string, market: LineMarket, beforeIso: string): Promise<LineSnapshotRecord[]> {
    const rows = check(
      await this.db.from('line_snapshots').select('*').eq('odds_event_id', oddsEventId).eq('market', market).lt('fetched_at', beforeIso).order('fetched_at', { ascending: false }).limit(20),
      'line snapshots for odds event',
    ) as Row[];
    return rows.map(toLineSnapshot);
  }

  async recordClv(table: TradeTable, tradeId: string, r: ClvRecord): Promise<void> {
    check(
      await this.db
        .from(table)
        .update({
          closing_fair_prob: r.closingFairProb,
          closing_snapshot_id: r.closingSnapshotId === null ? null : Number(r.closingSnapshotId),
          clv: r.clv,
          closing_ev: r.closingEv,
          clv_computed_at: new Date().toISOString(),
        })
        .eq('id', Number(tradeId))
        .is('clv_computed_at', null),
      `record clv (${table})`,
    );
  }

  async legacyTradeLeagues(): Promise<Map<string, string>> {
    const rows = check(await this.db.from('paper_trades').select('id, event:events(league)').order('id', { ascending: false }).limit(5000), 'legacy trade leagues') as Row[];
    const out = new Map<string, string>();
    for (const r of rows) {
      const event = one(r.event as Row | Row[] | null);
      if (event?.league) out.set(String(r.id), String(event.league));
    }
    return out;
  }

  async listClosingTargets(): Promise<ClosingTarget[]> {
    const legacy = check(
      await this.db.from('paper_trades').select('event:events(start_time), signal:signals(snapshot:odds_snapshots(odds_event_id, sport_key))').eq('status', 'open'),
      'closing targets (paper_trades)',
    ) as Row[];
    const trades = check(await this.db.from('strategy_trades').select('odds_event_id, sport_key, start_time').eq('status', 'open'), 'closing targets (strategy_trades)') as Row[];
    const orders = check(await this.db.from('maker_orders').select('odds_event_id, sport_key, start_time').eq('status', 'open'), 'closing targets (maker_orders)') as Row[];
    const out: ClosingTarget[] = [];
    for (const r of legacy) {
      const event = one(r.event as Row | Row[] | null);
      const snap = one((one(r.signal as Row | Row[] | null)?.snapshot ?? null) as Row | Row[] | null);
      if (event && snap) out.push({ sportKey: String(snap.sport_key), oddsEventId: String(snap.odds_event_id), startTime: String(event.start_time) });
    }
    for (const r of [...trades, ...orders]) out.push({ sportKey: String(r.sport_key), oddsEventId: String(r.odds_event_id), startTime: String(r.start_time) });
    return out;
  }

  async ensureStrategyBankroll(strategy: StrategyId, starting: number): Promise<void> {
    check(await this.db.rpc('ensure_strategy_bankroll', { p_strategy: strategy, p_starting: starting }), 'ensure_strategy_bankroll');
  }

  async getStrategyCash(strategy: StrategyId): Promise<number> {
    const rows = check(await this.db.from('strategy_bankroll').select('balance_after').eq('strategy', strategy).order('id', { ascending: false }).limit(1), 'strategy cash') as Row[];
    return rows[0] ? n(rows[0].balance_after) : 0;
  }

  async insertStrategySignal(s: NewStrategySignal): Promise<string | null> {
    const rows = check(
      await this.db
        .from('strategy_signals')
        .upsert(
          {
            strategy: s.strategy,
            venue: s.venue,
            market_type: s.marketType,
            line: s.line,
            event_id: s.eventId,
            market_id: s.marketId,
            token_id: s.tokenId,
            question: s.question,
            selection: s.selection,
            odds_snapshot_id: Number(s.oddsSnapshotId),
            fair_prob: s.fairProb,
            price: s.price,
            best_bid: s.bestBid,
            best_ask: s.bestAsk,
            fee_per_share: s.feePerShare,
            cost: s.cost,
            ev: s.ev,
            full_kelly: s.fullKelly,
            suggested_stake: s.suggestedStake,
            status: s.status,
            reason: s.reason,
          },
          { onConflict: 'strategy,token_id,odds_snapshot_id', ignoreDuplicates: true },
        )
        .select('id'),
      'insert strategy_signals',
    ) as Row[];
    return rows[0] ? String(rows[0].id) : null;
  }

  async recentStrategySignals(limit: number): Promise<StrategySignalRecord[]> {
    return (check(await this.db.from('strategy_signals').select('*').order('id', { ascending: false }).limit(limit), 'list strategy_signals') as Row[]).map(toSignal);
  }

  async openStrategyTrade(t: NewStrategyTrade): Promise<StrategyTradeRecord> {
    const row = check(
      await this.db.rpc('open_strategy_trade', {
        p: {
          strategy: t.strategy,
          venue: t.venue,
          signal_id: t.signalId,
          maker_order_id: t.makerOrderId,
          event_id: t.eventId,
          event_title: t.eventTitle,
          league: t.league,
          start_time: t.startTime,
          market_id: t.marketId,
          token_id: t.tokenId,
          question: t.question,
          selection: t.selection,
          outcome_index: t.outcomeIndex,
          shares: t.shares,
          avg_price: t.avgPrice,
          fees: t.fees,
          cost: t.cost,
          fair_prob: t.fairProb,
          ev_at_entry: t.evAtEntry,
          odds_event_id: t.oddsEventId,
          sport_key: t.sportKey,
          fair_key: t.fairKey,
          fair_negate: t.fairNegate,
          market_type: t.marketType,
          line: t.line,
        },
      }),
      'open_strategy_trade',
    );
    return toStrategyTrade(row as Row);
  }

  async settleStrategyTrade(id: string, s: Settlement): Promise<void> {
    check(
      await this.db.rpc('settle_strategy_trade', { p_trade_id: Number(id), p_payout: s.payout, p_pnl: s.pnl, p_resolution_price: s.resolutionPrice }),
      'settle_strategy_trade',
    );
  }

  async listStrategyTrades(opts: { strategy?: StrategyId; status?: StrategyTradeRecord['status']; limit?: number } = {}): Promise<StrategyTradeRecord[]> {
    let q = this.db.from('strategy_trades').select('*').order('id', { ascending: false }).limit(opts.limit ?? 5000);
    if (opts.strategy) q = q.eq('strategy', opts.strategy);
    if (opts.status) q = q.eq('status', opts.status);
    return (check(await q, 'list strategy_trades') as Row[]).map(toStrategyTrade);
  }

  async insertMakerOrder(o: NewMakerOrder): Promise<MakerOrderRecord> {
    const rows = check(
      await this.db
        .from('maker_orders')
        .insert({
          strategy: o.strategy,
          venue: o.venue,
          signal_id: o.signalId === null ? null : Number(o.signalId),
          event_id: o.eventId,
          event_title: o.eventTitle,
          league: o.league,
          start_time: o.startTime,
          market_id: o.marketId,
          feed_key: o.feedKey,
          token_id: o.tokenId,
          question: o.question,
          selection: o.selection,
          outcome_index: o.outcomeIndex,
          limit_price: o.limitPrice,
          fee_per_share: o.feePerShare,
          size_shares: o.sizeShares,
          fair_prob: o.fairProb,
          odds_snapshot_id: o.oddsSnapshotId === null ? null : Number(o.oddsSnapshotId),
          odds_event_id: o.oddsEventId,
          sport_key: o.sportKey,
          fair_key: o.fairKey,
          fair_negate: o.fairNegate,
          market_type: o.marketType,
          line: o.line,
          placed_at: o.placedAt,
          last_print_ts: o.lastPrintTs,
          ...(o.fillMode === 'queue' ? { fill_mode: o.fillMode, queue_ahead_shares: o.queueAheadShares ?? 0, queue_consumed_shares: 0 } : {}),
        })
        .select('*'),
      'insert maker_orders',
    ) as Row[];
    return toOrder(rows[0]!);
  }

  async updateMakerOrder(id: string, patch: MakerOrderPatch): Promise<void> {
    const row: Row = {};
    if (patch.filledShares !== undefined) row.filled_shares = patch.filledShares;
    if (patch.lastPrintTs !== undefined) row.last_print_ts = patch.lastPrintTs;
    if (patch.queueConsumedShares !== undefined) row.queue_consumed_shares = patch.queueConsumedShares;
    if (patch.status !== undefined) row.status = patch.status;
    if (patch.cancelReason !== undefined) row.cancel_reason = patch.cancelReason;
    if (patch.closedAt !== undefined) row.closed_at = patch.closedAt;
    if (patch.fairProb !== undefined) row.fair_prob = patch.fairProb;
    if (patch.oddsSnapshotId !== undefined) row.odds_snapshot_id = patch.oddsSnapshotId === null ? null : Number(patch.oddsSnapshotId);
    check(await this.db.from('maker_orders').update(row).eq('id', Number(id)), 'update maker_orders');
  }

  async listMakerOrders(opts: { status?: MakerOrderRecord['status']; strategy?: StrategyId; limit?: number } = {}): Promise<MakerOrderRecord[]> {
    let q = this.db.from('maker_orders').select('*').order('id', { ascending: false }).limit(opts.limit ?? 5000);
    if (opts.status) q = q.eq('status', opts.status);
    if (opts.strategy) q = q.eq('strategy', opts.strategy);
    return (check(await q, 'list maker_orders') as Row[]).map(toOrder);
  }
}
