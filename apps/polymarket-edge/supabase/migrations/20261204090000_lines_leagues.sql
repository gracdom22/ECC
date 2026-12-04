-- Spreads, totals and extra leagues for the newer strategies, plus the pm_taker_plus strategy.
-- Additive: new nullable/defaulted columns, one new table, widened strategy checks. The original
-- taker's tables only gain a market_type column defaulting to 'moneyline'; none of its rows change.

alter table public.paper_trades
  add column market_type text not null default 'moneyline' check (market_type = 'moneyline');

alter table public.strategy_signals
  add column market_type text not null default 'moneyline' check (market_type in ('moneyline', 'spreads', 'totals')),
  add column line numeric;
alter table public.maker_orders
  add column market_type text not null default 'moneyline' check (market_type in ('moneyline', 'spreads', 'totals')),
  add column line numeric;
alter table public.strategy_trades
  add column market_type text not null default 'moneyline' check (market_type in ('moneyline', 'spreads', 'totals')),
  add column line numeric;

alter table public.strategy_signals drop constraint if exists strategy_signals_strategy_check;
alter table public.strategy_signals add constraint strategy_signals_strategy_check
  check (strategy in ('pm_taker_plus', 'pm_maker', 'kalshi_taker', 'kalshi_maker'));
alter table public.strategy_trades drop constraint if exists strategy_trades_strategy_check;
alter table public.strategy_trades add constraint strategy_trades_strategy_check
  check (strategy in ('pm_taker_plus', 'pm_maker', 'kalshi_taker', 'kalshi_maker'));
alter table public.strategy_bankroll drop constraint if exists strategy_bankroll_strategy_check;
alter table public.strategy_bankroll add constraint strategy_bankroll_strategy_check
  check (strategy in ('pm_taker_plus', 'pm_maker', 'kalshi_taker', 'kalshi_maker'));

create index strategy_trades_market_type_idx on public.strategy_trades (strategy, market_type);
create index strategy_trades_league_idx on public.strategy_trades (strategy, league);

-- Sharp spread/total lines, kept only for events a strategy can bet or holds (closing line value).
create table public.line_snapshots (
  id bigint generated always as identity primary key,
  odds_event_id text not null,
  sport_key text not null,
  market text not null check (market in ('spreads', 'totals')),
  commence_time timestamptz not null,
  bookmaker_last_update timestamptz,
  outcomes jsonb not null,
  fetched_at timestamptz not null default now()
);
create index line_snapshots_event_market_idx on public.line_snapshots (odds_event_id, market, fetched_at desc);

alter table public.line_snapshots enable row level security;
revoke all on public.line_snapshots from anon, authenticated;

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
    odds_event_id, sport_key, fair_key, fair_negate, market_type, line
  ) values (
    v_strategy, p->>'venue', nullif(p->>'signal_id', '')::bigint, nullif(p->>'maker_order_id', '')::bigint,
    p->>'event_id', p->>'event_title', p->>'league', (p->>'start_time')::timestamptz, p->>'market_id', p->>'token_id',
    p->>'question', p->>'selection', (p->>'outcome_index')::integer, (p->>'shares')::numeric, (p->>'avg_price')::numeric,
    (p->>'fees')::numeric, (p->>'cost')::numeric, (p->>'fair_prob')::numeric, (p->>'ev_at_entry')::numeric,
    p->>'odds_event_id', p->>'sport_key', p->>'fair_key', (p->>'fair_negate')::boolean,
    coalesce(p->>'market_type', 'moneyline'), nullif(p->>'line', '')::numeric
  )
  returning * into v_trade;

  insert into public.strategy_bankroll (strategy, kind, amount, balance_after, trade_id)
  values (v_strategy, 'trade_open', -v_trade.cost, v_cash - v_trade.cost, v_trade.id);

  return v_trade;
end;
$$;

revoke all on function public.open_strategy_trade(jsonb) from public, anon, authenticated;
grant execute on function public.open_strategy_trade(jsonb) to service_role;
