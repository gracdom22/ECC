-- Closing line value for the original taker's bets. Additive only: new nullable columns,
-- existing rows and the bankroll ledger are untouched. Filled in by the worker after kickoff.
alter table public.paper_trades
  add column closing_fair_prob numeric check (closing_fair_prob > 0 and closing_fair_prob < 1),
  add column closing_snapshot_id bigint references public.odds_snapshots (id) on delete set null,
  add column clv numeric,
  add column closing_ev numeric,
  add column clv_computed_at timestamptz;

create index paper_trades_closing_snapshot_id_idx on public.paper_trades (closing_snapshot_id);
create index paper_trades_clv_pending_idx on public.paper_trades (id) where clv_computed_at is null;
create index odds_snapshots_odds_event_fetched_idx on public.odds_snapshots (odds_event_id, fetched_at desc);
