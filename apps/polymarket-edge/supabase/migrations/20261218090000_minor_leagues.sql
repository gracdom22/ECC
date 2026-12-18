-- Minor-league h2h-only paper-trading experiment ($3,000 virtual bankroll, depth-capped, queue-aware fills).
-- Strictly additive: widens strategy CHECK constraints and adds defaulted queue-tracking columns to maker_orders.
-- Existing strategies (pm_taker, pm_taker_plus, pm_maker, kalshi_taker, kalshi_maker) and all historical rows remain untouched.

alter table public.strategy_signals drop constraint if exists strategy_signals_strategy_check;
alter table public.strategy_signals add constraint strategy_signals_strategy_check
  check (strategy in (
    'pm_taker_plus', 'pm_maker', 'kalshi_taker', 'kalshi_maker',
    'minor_pm_taker', 'minor_pm_maker', 'minor_kalshi_taker', 'minor_kalshi_maker'
  ));

alter table public.maker_orders drop constraint if exists maker_orders_strategy_check;
alter table public.maker_orders add constraint maker_orders_strategy_check
  check (strategy in ('pm_maker', 'kalshi_maker', 'minor_pm_maker', 'minor_kalshi_maker'));

alter table public.maker_orders
  add column if not exists fill_mode text not null default 'touch' check (fill_mode in ('touch', 'queue')),
  add column if not exists queue_ahead_shares numeric not null default 0 check (queue_ahead_shares >= 0),
  add column if not exists queue_consumed_shares numeric not null default 0 check (queue_consumed_shares >= 0);

alter table public.strategy_trades drop constraint if exists strategy_trades_strategy_check;
alter table public.strategy_trades add constraint strategy_trades_strategy_check
  check (strategy in (
    'pm_taker_plus', 'pm_maker', 'kalshi_taker', 'kalshi_maker',
    'minor_pm_taker', 'minor_pm_maker', 'minor_kalshi_taker', 'minor_kalshi_maker'
  ));

alter table public.strategy_bankroll drop constraint if exists strategy_bankroll_strategy_check;
alter table public.strategy_bankroll add constraint strategy_bankroll_strategy_check
  check (strategy in (
    'pm_taker_plus', 'pm_maker', 'kalshi_taker', 'kalshi_maker',
    'minor_pm_taker', 'minor_pm_maker', 'minor_kalshi_taker', 'minor_kalshi_maker'
  ));
