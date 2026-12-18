-- Polymarket daily highest-temperature paper-trading MVP (strictly isolated weather_* tables).
-- Strictly additive: ZERO changes to existing sports tables (events, markets, paper_trades, bankroll,
-- strategy_signals, maker_orders, strategy_trades, strategy_bankroll, odds_snapshots, line_snapshots).
-- Same access model: RLS enabled with no public policies; worker uses service_role key.

create table public.weather_forecasts (
  id bigint generated always as identity primary key,
  fetched_at timestamptz not null default now(),
  station_key text not null,
  icao text not null,
  target_date date not null,
  mu_c numeric not null,
  sigma_c numeric not null check (sigma_c > 0),
  raw_mu_c numeric not null,
  raw_spread_c numeric not null check (raw_spread_c >= 0),
  member_std_c numeric not null check (member_std_c >= 0),
  member_count integer not null check (member_count >= 0),
  model_means jsonb not null,
  nws_high_c numeric
);
create index weather_forecasts_station_date_idx on public.weather_forecasts (station_key, target_date, fetched_at desc);

create table public.weather_signals (
  id bigint generated always as identity primary key,
  created_at timestamptz not null default now(),
  strategy text not null check (strategy in ('weather_pm_taker', 'weather_pm_maker')),
  station_key text not null,
  region text not null,
  target_date date not null,
  event_id text not null,
  market_id text not null,
  token_id text not null,
  bucket_label text not null,
  forecast_id bigint not null references public.weather_forecasts (id) on delete cascade,
  model_prob numeric not null check (model_prob > 0 and model_prob < 1),
  market_price numeric not null check (market_price > 0 and market_price < 1),
  best_bid numeric,
  best_ask numeric,
  fee_per_share numeric not null check (fee_per_share >= 0),
  cost numeric not null,
  edge numeric not null,
  ev numeric not null,
  suggested_stake numeric not null default 0,
  status text not null check (status in (
    'traded', 'order_placed', 'below_threshold', 'suspect_edge', 'wide_spread',
    'not_accepting', 'insufficient_liquidity', 'risk_blocked', 'too_far_from_book',
    'outside_window', 'signal_only'
  )),
  reason text,
  unique (strategy, token_id, forecast_id)
);
create index weather_signals_created_at_idx on public.weather_signals (created_at desc);
create index weather_signals_station_date_idx on public.weather_signals (station_key, target_date);

-- Simulated post-only weather maker orders with strict queue-aware / price-through fill tracking.
create table public.weather_maker_orders (
  id bigint generated always as identity primary key,
  strategy text not null check (strategy = 'weather_pm_maker'),
  signal_id bigint references public.weather_signals (id) on delete set null,
  station_key text not null,
  region text not null,
  target_date date not null,
  target_day_end_utc timestamptz not null,
  event_id text not null,
  event_title text not null,
  market_id text not null,
  condition_id text not null,
  token_id text not null,
  bucket_label text not null,
  outcome_index integer not null check (outcome_index >= 0),
  limit_price numeric not null check (limit_price > 0 and limit_price < 1),
  size_shares numeric not null check (size_shares > 0),
  filled_shares numeric not null default 0 check (filled_shares >= 0 and filled_shares <= size_shares),
  model_prob numeric not null check (model_prob > 0 and model_prob < 1),
  market_price_at_entry numeric not null check (market_price_at_entry > 0 and market_price_at_entry < 1),
  forecast_id bigint references public.weather_forecasts (id) on delete set null,
  queue_ahead_shares numeric not null default 0 check (queue_ahead_shares >= 0),
  queue_consumed_shares numeric not null default 0 check (queue_consumed_shares >= 0),
  placed_at timestamptz not null,
  last_print_ts bigint not null,
  status text not null default 'open' check (status in ('open', 'filled', 'cancelled')),
  cancel_reason text,
  closed_at timestamptz
);
create unique index weather_maker_orders_one_open_per_token_idx on public.weather_maker_orders (token_id) where status = 'open';
create index weather_maker_orders_status_idx on public.weather_maker_orders (status);

create table public.weather_trades (
  id bigint generated always as identity primary key,
  created_at timestamptz not null default now(),
  strategy text not null check (strategy in ('weather_pm_taker', 'weather_pm_maker')),
  signal_id bigint references public.weather_signals (id) on delete set null,
  maker_order_id bigint references public.weather_maker_orders (id) on delete set null,
  station_key text not null,
  region text not null,
  target_date date not null,
  target_day_end_utc timestamptz not null,
  event_id text not null,
  event_title text not null,
  market_id text not null,
  token_id text not null,
  bucket_label text not null,
  outcome_index integer not null check (outcome_index >= 0),
  shares numeric not null check (shares > 0),
  avg_price numeric not null check (avg_price > 0 and avg_price < 1),
  fees numeric not null check (fees >= 0),
  cost numeric not null check (cost > 0),
  estimated_rebate_usd numeric not null default 0 check (estimated_rebate_usd >= 0),
  model_prob numeric not null check (model_prob > 0 and model_prob < 1),
  market_price_at_entry numeric not null check (market_price_at_entry > 0 and market_price_at_entry < 1),
  edge_at_entry numeric not null,
  ev_at_entry numeric not null,
  status text not null default 'open' check (status in ('open', 'settled', 'void')),
  settled_at timestamptz,
  payout numeric,
  pnl numeric,
  resolution_price numeric,
  observed_metar_max_c numeric,
  observed_settlement_value numeric,
  model_brier numeric,
  market_brier numeric,
  model_log_loss numeric,
  market_log_loss numeric
);
create unique index weather_trades_one_per_strategy_token_idx on public.weather_trades (strategy, token_id);
create index weather_trades_status_idx on public.weather_trades (status);
create index weather_trades_region_date_idx on public.weather_trades (strategy, region, target_date);

-- Append-only virtual bankroll ledger per weather strategy ($5,000 start each, isolated from sports).
create table public.weather_bankroll (
  id bigint generated always as identity primary key,
  created_at timestamptz not null default now(),
  strategy text not null check (strategy in ('weather_pm_taker', 'weather_pm_maker')),
  kind text not null check (kind in ('deposit', 'trade_open', 'trade_settle')),
  amount numeric not null,
  balance_after numeric not null check (balance_after >= 0),
  trade_id bigint references public.weather_trades (id) on delete set null,
  note text
);
create index weather_bankroll_strategy_id_idx on public.weather_bankroll (strategy, id desc);
create index weather_bankroll_trade_id_idx on public.weather_bankroll (trade_id);

alter table public.weather_forecasts enable row level security;
alter table public.weather_signals enable row level security;
alter table public.weather_maker_orders enable row level security;
alter table public.weather_trades enable row level security;
alter table public.weather_bankroll enable row level security;

revoke all on public.weather_forecasts, public.weather_signals, public.weather_maker_orders,
  public.weather_trades, public.weather_bankroll from anon, authenticated;

create or replace function public.ensure_weather_bankroll(p_strategy text, p_starting numeric)
returns void
language plpgsql
security invoker
set search_path = ''
as $$
begin
  perform pg_advisory_xact_lock(hashtext('polymarket_edge_weather_bankroll:' || p_strategy));
  if not exists (select 1 from public.weather_bankroll where strategy = p_strategy) then
    insert into public.weather_bankroll (strategy, kind, amount, balance_after, note)
    values (p_strategy, 'deposit', p_starting, p_starting, 'virtual weather starting bankroll');
  end if;
end;
$$;

create or replace function public.open_weather_trade(p jsonb)
returns public.weather_trades
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_strategy text := p->>'strategy';
  v_cash numeric;
  v_trade public.weather_trades;
begin
  perform pg_advisory_xact_lock(hashtext('polymarket_edge_weather_bankroll:' || v_strategy));
  select balance_after into v_cash from public.weather_bankroll where strategy = v_strategy order by id desc limit 1;
  if v_cash is null then
    raise exception 'weather bankroll for % not initialised', v_strategy;
  end if;
  if (p->>'cost')::numeric > v_cash then
    raise exception 'insufficient weather paper cash for %: need %, have %', v_strategy, p->>'cost', v_cash;
  end if;

  insert into public.weather_trades (
    strategy, signal_id, maker_order_id, station_key, region, target_date, target_day_end_utc,
    event_id, event_title, market_id, token_id, bucket_label, outcome_index,
    shares, avg_price, fees, cost, estimated_rebate_usd, model_prob, market_price_at_entry,
    edge_at_entry, ev_at_entry
  ) values (
    v_strategy, nullif(p->>'signal_id', '')::bigint, nullif(p->>'maker_order_id', '')::bigint,
    p->>'station_key', p->>'region', (p->>'target_date')::date, (p->>'target_day_end_utc')::timestamptz,
    p->>'event_id', p->>'event_title', p->>'market_id', p->>'token_id', p->>'bucket_label',
    (p->>'outcome_index')::integer, (p->>'shares')::numeric, (p->>'avg_price')::numeric,
    (p->>'fees')::numeric, (p->>'cost')::numeric, coalesce((p->>'estimated_rebate_usd')::numeric, 0),
    (p->>'model_prob')::numeric, (p->>'market_price_at_entry')::numeric,
    (p->>'edge_at_entry')::numeric, (p->>'ev_at_entry')::numeric
  )
  returning * into v_trade;

  insert into public.weather_bankroll (strategy, kind, amount, balance_after, trade_id)
  values (v_strategy, 'trade_open', -v_trade.cost, v_cash - v_trade.cost, v_trade.id);

  return v_trade;
end;
$$;

create or replace function public.settle_weather_trade(
  p_trade_id bigint,
  p_payout numeric,
  p_pnl numeric,
  p_resolution_price numeric,
  p_observed_metar_max_c numeric,
  p_observed_settlement_value numeric,
  p_model_brier numeric,
  p_market_brier numeric,
  p_model_log_loss numeric,
  p_market_log_loss numeric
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
  select strategy into v_strategy from public.weather_trades where id = p_trade_id;
  if v_strategy is null then
    return;
  end if;
  perform pg_advisory_xact_lock(hashtext('polymarket_edge_weather_bankroll:' || v_strategy));
  update public.weather_trades
     set status = 'settled',
         settled_at = now(),
         payout = p_payout,
         pnl = p_pnl,
         resolution_price = p_resolution_price,
         observed_metar_max_c = p_observed_metar_max_c,
         observed_settlement_value = p_observed_settlement_value,
         model_brier = p_model_brier,
         market_brier = p_market_brier,
         model_log_loss = p_model_log_loss,
         market_log_loss = p_market_log_loss
   where id = p_trade_id and status = 'open';
  if not found then
    return;
  end if;
  select balance_after into v_cash from public.weather_bankroll where strategy = v_strategy order by id desc limit 1;
  insert into public.weather_bankroll (strategy, kind, amount, balance_after, trade_id)
  values (v_strategy, 'trade_settle', p_payout, coalesce(v_cash, 0) + p_payout, p_trade_id);
end;
$$;

revoke all on function public.ensure_weather_bankroll(text, numeric) from public, anon, authenticated;
revoke all on function public.open_weather_trade(jsonb) from public, anon, authenticated;
revoke all on function public.settle_weather_trade(bigint, numeric, numeric, numeric, numeric, numeric, numeric, numeric, numeric, numeric) from public, anon, authenticated;
grant execute on function public.ensure_weather_bankroll(text, numeric) to service_role;
grant execute on function public.open_weather_trade(jsonb) to service_role;
grant execute on function public.settle_weather_trade(bigint, numeric, numeric, numeric, numeric, numeric, numeric, numeric, numeric, numeric) to service_role;
