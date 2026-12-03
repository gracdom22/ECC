-- Extra paper strategies (Polymarket maker, Kalshi taker, Kalshi maker), each with its own
-- virtual bankroll. Additive only: the original taker keeps using paper_trades / bankroll.
-- Same access model as the rest of the schema: RLS with no policies, worker uses service_role.

create table public.strategy_signals (
  id bigint generated always as identity primary key,
  created_at timestamptz not null default now(),
  strategy text not null check (strategy in ('pm_maker', 'kalshi_taker', 'kalshi_maker')),
  venue text not null check (venue in ('polymarket', 'kalshi')),
  event_id text not null,
  market_id text not null,
  token_id text not null,
  question text not null,
  selection text not null,
  odds_snapshot_id bigint not null references public.odds_snapshots (id) on delete cascade,
  fair_prob numeric not null check (fair_prob > 0 and fair_prob < 1),
  price numeric not null check (price > 0 and price < 1),
  best_bid numeric,
  best_ask numeric,
  fee_per_share numeric not null check (fee_per_share >= 0),
  cost numeric not null,
  ev numeric not null,
  full_kelly numeric not null,
  suggested_stake numeric not null default 0,
  status text not null check (status in (
    'traded', 'below_threshold', 'suspect_edge', 'stale_odds', 'too_close_to_start', 'not_accepting',
    'wide_spread', 'risk_blocked', 'insufficient_liquidity', 'signal_only', 'order_placed', 'too_far_from_book'
  )),
  reason text,
  unique (strategy, token_id, odds_snapshot_id)
);
create index strategy_signals_odds_snapshot_id_idx on public.strategy_signals (odds_snapshot_id);
create index strategy_signals_created_at_idx on public.strategy_signals (created_at desc);

-- Simulated resting limit orders. Never sent anywhere: fills are inferred from public prints.
create table public.maker_orders (
  id bigint generated always as identity primary key,
  strategy text not null check (strategy in ('pm_maker', 'kalshi_maker')),
  venue text not null check (venue in ('polymarket', 'kalshi')),
  signal_id bigint references public.strategy_signals (id) on delete set null,
  event_id text not null,
  event_title text not null,
  league text not null,
  start_time timestamptz not null,
  market_id text not null,
  feed_key text not null,
  token_id text not null,
  question text not null,
  selection text not null,
  outcome_index integer not null check (outcome_index >= 0),
  limit_price numeric not null check (limit_price > 0 and limit_price < 1),
  fee_per_share numeric not null check (fee_per_share >= 0),
  size_shares numeric not null check (size_shares > 0),
  filled_shares numeric not null default 0 check (filled_shares >= 0 and filled_shares <= size_shares),
  fair_prob numeric not null check (fair_prob > 0 and fair_prob < 1),
  odds_snapshot_id bigint references public.odds_snapshots (id) on delete set null,
  odds_event_id text not null,
  sport_key text not null,
  fair_key text not null,
  fair_negate boolean not null,
  placed_at timestamptz not null,
  last_print_ts bigint not null,
  status text not null default 'open' check (status in ('open', 'filled', 'cancelled')),
  cancel_reason text,
  closed_at timestamptz
);
create unique index maker_orders_one_open_per_event_idx on public.maker_orders (strategy, event_id) where status = 'open';
create index maker_orders_signal_id_idx on public.maker_orders (signal_id);
create index maker_orders_odds_snapshot_id_idx on public.maker_orders (odds_snapshot_id);
create index maker_orders_status_idx on public.maker_orders (status);

create table public.strategy_trades (
  id bigint generated always as identity primary key,
  created_at timestamptz not null default now(),
  strategy text not null check (strategy in ('pm_maker', 'kalshi_taker', 'kalshi_maker')),
  venue text not null check (venue in ('polymarket', 'kalshi')),
  signal_id bigint references public.strategy_signals (id) on delete set null,
  maker_order_id bigint references public.maker_orders (id) on delete set null,
  event_id text not null,
  event_title text not null,
  league text not null,
  start_time timestamptz not null,
  market_id text not null,
  token_id text not null,
  question text not null,
  selection text not null,
  outcome_index integer not null check (outcome_index >= 0),
  shares numeric not null check (shares > 0),
  avg_price numeric not null check (avg_price > 0 and avg_price < 1),
  fees numeric not null check (fees >= 0),
  cost numeric not null check (cost > 0),
  fair_prob numeric not null,
  ev_at_entry numeric not null,
  odds_event_id text not null,
  sport_key text not null,
  fair_key text not null,
  fair_negate boolean not null,
  status text not null default 'open' check (status in ('open', 'settled', 'void')),
  settled_at timestamptz,
  payout numeric,
  pnl numeric,
  resolution_price numeric,
  closing_fair_prob numeric check (closing_fair_prob > 0 and closing_fair_prob < 1),
  closing_snapshot_id bigint references public.odds_snapshots (id) on delete set null,
  clv numeric,
  closing_ev numeric,
  clv_computed_at timestamptz
);
-- One position per game per strategy.
create unique index strategy_trades_one_per_event_idx on public.strategy_trades (strategy, event_id);
create index strategy_trades_signal_id_idx on public.strategy_trades (signal_id);
create index strategy_trades_maker_order_id_idx on public.strategy_trades (maker_order_id);
create index strategy_trades_closing_snapshot_id_idx on public.strategy_trades (closing_snapshot_id);
create index strategy_trades_status_idx on public.strategy_trades (status);

-- Append-only ledger per strategy. Current cash = balance_after of that strategy's latest row.
create table public.strategy_bankroll (
  id bigint generated always as identity primary key,
  created_at timestamptz not null default now(),
  strategy text not null check (strategy in ('pm_maker', 'kalshi_taker', 'kalshi_maker')),
  kind text not null check (kind in ('deposit', 'trade_open', 'trade_settle')),
  amount numeric not null,
  balance_after numeric not null check (balance_after >= 0),
  trade_id bigint references public.strategy_trades (id) on delete set null,
  note text
);
create index strategy_bankroll_strategy_id_idx on public.strategy_bankroll (strategy, id desc);
create index strategy_bankroll_trade_id_idx on public.strategy_bankroll (trade_id);

alter table public.strategy_signals enable row level security;
alter table public.maker_orders enable row level security;
alter table public.strategy_trades enable row level security;
alter table public.strategy_bankroll enable row level security;

revoke all on public.strategy_signals, public.maker_orders, public.strategy_trades, public.strategy_bankroll from anon, authenticated;

create or replace function public.ensure_strategy_bankroll(p_strategy text, p_starting numeric)
returns void
language plpgsql
security invoker
set search_path = ''
as $$
begin
  perform pg_advisory_xact_lock(hashtext('polymarket_edge_bankroll:' || p_strategy));
  if not exists (select 1 from public.strategy_bankroll where strategy = p_strategy) then
    insert into public.strategy_bankroll (strategy, kind, amount, balance_after, note)
    values (p_strategy, 'deposit', p_starting, p_starting, 'virtual starting bankroll');
  end if;
end;
$$;

create or replace function public.open_strategy_trade(p jsonb)
returns public.strategy_trades
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_strategy text := p->>'strategy';
  v_cash numeric;
  v_trade public.strategy_trades;
begin
  perform pg_advisory_xact_lock(hashtext('polymarket_edge_bankroll:' || v_strategy));
  select balance_after into v_cash from public.strategy_bankroll where strategy = v_strategy order by id desc limit 1;
  if v_cash is null then
    raise exception 'bankroll for % not initialised', v_strategy;
  end if;
  if (p->>'cost')::numeric > v_cash then
    raise exception 'insufficient paper cash for %: need %, have %', v_strategy, p->>'cost', v_cash;
  end if;

  insert into public.strategy_trades (
    strategy, venue, signal_id, maker_order_id, event_id, event_title, league, start_time, market_id, token_id,
    question, selection, outcome_index, shares, avg_price, fees, cost, fair_prob, ev_at_entry,
    odds_event_id, sport_key, fair_key, fair_negate
  ) values (
    v_strategy, p->>'venue', nullif(p->>'signal_id', '')::bigint, nullif(p->>'maker_order_id', '')::bigint,
    p->>'event_id', p->>'event_title', p->>'league', (p->>'start_time')::timestamptz, p->>'market_id', p->>'token_id',
    p->>'question', p->>'selection', (p->>'outcome_index')::integer, (p->>'shares')::numeric, (p->>'avg_price')::numeric,
    (p->>'fees')::numeric, (p->>'cost')::numeric, (p->>'fair_prob')::numeric, (p->>'ev_at_entry')::numeric,
    p->>'odds_event_id', p->>'sport_key', p->>'fair_key', (p->>'fair_negate')::boolean
  )
  returning * into v_trade;

  insert into public.strategy_bankroll (strategy, kind, amount, balance_after, trade_id)
  values (v_strategy, 'trade_open', -v_trade.cost, v_cash - v_trade.cost, v_trade.id);

  return v_trade;
end;
$$;

create or replace function public.settle_strategy_trade(
  p_trade_id bigint,
  p_payout numeric,
  p_pnl numeric,
  p_resolution_price numeric
)
returns void
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_strategy text;
  v_cash numeric;
begin
  select strategy into v_strategy from public.strategy_trades where id = p_trade_id;
  if v_strategy is null then
    return;
  end if;
  perform pg_advisory_xact_lock(hashtext('polymarket_edge_bankroll:' || v_strategy));
  update public.strategy_trades
     set status = 'settled', settled_at = now(), payout = p_payout, pnl = p_pnl, resolution_price = p_resolution_price
   where id = p_trade_id and status = 'open';
  if not found then
    return;
  end if;
  select balance_after into v_cash from public.strategy_bankroll where strategy = v_strategy order by id desc limit 1;
  insert into public.strategy_bankroll (strategy, kind, amount, balance_after, trade_id)
  values (v_strategy, 'trade_settle', p_payout, coalesce(v_cash, 0) + p_payout, p_trade_id);
end;
$$;

revoke all on function public.ensure_strategy_bankroll(text, numeric) from public, anon, authenticated;
revoke all on function public.open_strategy_trade(jsonb) from public, anon, authenticated;
revoke all on function public.settle_strategy_trade(bigint, numeric, numeric, numeric) from public, anon, authenticated;
grant execute on function public.ensure_strategy_bankroll(text, numeric) to service_role;
grant execute on function public.open_strategy_trade(jsonb) to service_role;
grant execute on function public.settle_strategy_trade(bigint, numeric, numeric, numeric) to service_role;
