-- =============================================================================
-- V4 SECURITY HARDENING (run AFTER 20261111000000_init.sql)
--
-- 1. security_settings   one-row switches (staff two-step enforcement, demo payments)
-- 2. rate_limits         shared, atomic rate-limit counters used by the Next.js server
-- 3. security_events     sign-in / MFA / payment events (append-only, admin-readable)
-- 4. Payments            demo payments blocked by default, Razorpay order linking,
--                        unique provider order ids
-- 5. Staff two-step      is_staff()/is_admin() can require an MFA (aal2) session
--
-- Safe to re-run. Nothing here changes what students can do.
-- See security/IMPLEMENTATION-PLAN.md for the rollout order.
-- =============================================================================


-- =============================================================================
-- 1. SECURITY SETTINGS (single row; changed only in the SQL editor)
-- =============================================================================
create table if not exists public.security_settings (
  id                boolean primary key default true check (id),
  -- When true, faculty/admin rights apply only to sessions that passed the
  -- authenticator-app step (JWT aal = 'aal2'). Turn on AFTER every staff member has enrolled.
  require_staff_mfa boolean not null default false,
  -- When true, checkout may use the demo gateway (mark-as-paid without money). Keep false in production.
  demo_payments     boolean not null default false,
  updated_at        timestamptz not null default now()
);
insert into public.security_settings (id) values (true) on conflict (id) do nothing;
alter table public.security_settings enable row level security;
revoke all on public.security_settings from anon, authenticated;
-- No policies: only service_role / the SQL editor can read or change it.

create or replace function public.demo_payments_enabled()
returns boolean language sql stable security definer set search_path = '' as $$
  select coalesce((select demo_payments from public.security_settings where id), false);
$$;
revoke execute on function public.demo_payments_enabled() from public, anon, authenticated;
grant execute on function public.demo_payments_enabled() to service_role;


-- =============================================================================
-- 2. RATE LIMITS
-- The key is a keyed hash computed by the app (never a raw email or IP).
-- =============================================================================
create table if not exists public.rate_limits (
  key      text primary key,
  count    int not null,
  reset_at timestamptz not null
);
create index if not exists rate_limits_reset_at on public.rate_limits (reset_at);
alter table public.rate_limits enable row level security;
revoke all on public.rate_limits from anon, authenticated;

-- Counts one attempt. Returns true while the caller is still within the limit.
create or replace function public.consume_rate_limit(p_key text, p_limit int, p_window_seconds int)
returns boolean language plpgsql security definer set search_path = '' as $$
declare v_count int;
begin
  if p_key is null or length(p_key) = 0 or p_limit < 1 or p_window_seconds < 1 then
    raise exception 'Invalid rate limit arguments' using errcode = '22023';
  end if;
  insert into public.rate_limits as r (key, count, reset_at)
  values (p_key, 1, now() + make_interval(secs => p_window_seconds))
  on conflict (key) do update
     set count    = case when r.reset_at <= now() then 1 else r.count + 1 end,
         reset_at = case when r.reset_at <= now() then now() + make_interval(secs => p_window_seconds) else r.reset_at end
  returning count into v_count;
  -- Keep the table small without needing a scheduled job.
  if random() < 0.01 then
    delete from public.rate_limits where reset_at < now() - interval '1 day';
  end if;
  return v_count <= p_limit;
end $$;

create or replace function public.clear_rate_limit(p_key text)
returns void language sql security definer set search_path = '' as $$
  delete from public.rate_limits where key = p_key;
$$;

revoke execute on function public.consume_rate_limit(text, int, int) from public, anon, authenticated;
revoke execute on function public.clear_rate_limit(text) from public, anon, authenticated;
grant execute on function public.consume_rate_limit(text, int, int) to service_role;
grant execute on function public.clear_rate_limit(text) to service_role;


-- =============================================================================
-- 3. SECURITY EVENTS (append-only)
-- Emails and IPs are stored only as keyed hashes (computed by the app).
-- =============================================================================
create table if not exists public.security_events (
  id         bigint generated always as identity primary key,
  at         timestamptz not null default now(),
  type       text not null,
  user_id    uuid,                -- deliberately no foreign key: the log outlives the account
  email_hash text,
  ip_hash    text,
  detail     text check (detail is null or length(detail) <= 300)
);
create index if not exists security_events_at   on public.security_events (at desc);
create index if not exists security_events_type on public.security_events (type, at desc);
create index if not exists security_events_user on public.security_events (user_id, at desc);
alter table public.security_events enable row level security;
revoke all on public.security_events from anon, authenticated;
grant select on public.security_events to authenticated;

drop policy if exists "admin read security events" on public.security_events;
create policy "admin read security events" on public.security_events for select to authenticated
  using (public.is_admin());

-- Rows can never be edited; only rows older than 400 days may be deleted (retention).
create or replace function public.security_events_immutable()
returns trigger language plpgsql set search_path = '' as $$
begin
  if tg_op = 'UPDATE' then
    raise exception 'security_events is append-only' using errcode = '42501';
  end if;
  if old.at > now() - interval '400 days' then
    raise exception 'security_events rows are kept for 400 days' using errcode = '42501';
  end if;
  return old;
end $$;
drop trigger if exists security_events_immutable on public.security_events;
create trigger security_events_immutable before update or delete on public.security_events
  for each row execute function public.security_events_immutable();


-- =============================================================================
-- 4. PAYMENTS
-- =============================================================================
create unique index if not exists orders_provider_order_id_key
  on public.orders (provider_order_id) where provider_order_id is not null;

-- Same function as the init migration, plus: the demo gateway is refused unless an admin
-- switched demo_payments on in security_settings. Prices always come from _quote().
create or replace function public.create_order(
  p_product uuid, p_coupon_code text default null, p_provider text default 'demo')
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_user uuid := public._require_user();
  r record;
  o public.orders;
begin
  if p_provider not in ('demo', 'razorpay') then
    raise exception 'Unknown payment provider' using errcode = '22023';
  end if;
  if exists (select 1 from public.enrollments
              where user_id = v_user and product_id = p_product and is_active
                and (expires_at is null or expires_at > now())) then
    raise exception 'You already have access to this' using errcode = '23505';
  end if;

  select * into r from public._quote(v_user, p_product, p_coupon_code);

  -- Free (₹0) orders never touch a gateway; paid orders on the demo gateway need the switch.
  if r.amount_paise > 0 and p_provider = 'demo' and not public.demo_payments_enabled() then
    raise exception 'Online payment is not available right now' using errcode = '42501';
  end if;

  insert into public.orders (user_id, product_id, list_price_paise, coupon_id, discount_paise,
                             amount_paise, provider)
  values (v_user, p_product, r.list_price_paise, r.coupon_id, r.discount_paise, r.amount_paise,
          case when r.amount_paise = 0 then 'free' else p_provider end)
  returning * into o;

  if o.amount_paise = 0 then
    perform public._fulfill_order(o.id, null);
    select * into o from public.orders where id = o.id;
  end if;

  return jsonb_build_object('order_id', o.id, 'status', o.status, 'amount_paise', o.amount_paise,
                            'list_price_paise', o.list_price_paise, 'discount_paise', o.discount_paise,
                            'provider', o.provider);
end $$;

-- SERVER ONLY: remember the Razorpay order id on our order (once).
create or replace function public.set_order_provider_order(p_order uuid, p_provider_order_id text)
returns void language plpgsql security definer set search_path = '' as $$
begin
  if p_provider_order_id is null or length(p_provider_order_id) < 5 then
    raise exception 'Invalid provider order id' using errcode = '22023';
  end if;
  update public.orders
     set provider_order_id = p_provider_order_id
   where id = p_order and status = 'pending' and provider = 'razorpay' and provider_order_id is null;
  if not found then
    raise exception 'Order cannot be linked to a gateway order' using errcode = '22023';
  end if;
end $$;
revoke execute on function public.set_order_provider_order(uuid, text) from public, anon, authenticated;
grant execute on function public.set_order_provider_order(uuid, text) to service_role;

-- Same signature as before (privileges are kept). A demo order can be marked paid only while
-- demo payments are switched on; a Razorpay order only with a payment id.
create or replace function public.mark_order_paid(p_order uuid, p_provider_payment_id text default null)
returns void language plpgsql security definer set search_path = '' as $$
declare v_provider text; v_amount int;
begin
  select provider, amount_paise into v_provider, v_amount from public.orders where id = p_order;
  if not found then raise exception 'Order not found' using errcode = 'P0002'; end if;
  if v_provider = 'demo' and not public.demo_payments_enabled() then
    raise exception 'Demo payments are disabled' using errcode = '42501';
  end if;
  if v_provider = 'razorpay' and (p_provider_payment_id is null or length(p_provider_payment_id) < 5) then
    raise exception 'A gateway payment id is required' using errcode = '22023';
  end if;
  perform public._fulfill_order(p_order, p_provider_payment_id);
end $$;


-- =============================================================================
-- 5. STAFF TWO-STEP SIGN-IN AT THE DATABASE LEVEL
-- With security_settings.require_staff_mfa = true, a faculty/admin session that has not passed the
-- authenticator step (JWT aal <> 'aal2') is treated as a student by every RLS policy and function.
-- The app enforces the same rule in the UI (requireRole); this is the second lock.
-- =============================================================================
create or replace function public.staff_mfa_ok()
returns boolean language plpgsql stable security definer set search_path = '' as $$
declare v_required boolean;
begin
  select require_staff_mfa into v_required from public.security_settings where id;
  if not coalesce(v_required, false) then return true; end if;
  return coalesce(auth.jwt() ->> 'aal', 'aal1') = 'aal2';
end $$;
revoke execute on function public.staff_mfa_ok() from public, anon, authenticated;

create or replace function public.is_staff(p_user uuid default auth.uid())
returns boolean language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.profiles
                  where id = p_user and role in ('faculty', 'admin') and not is_blocked)
     and (p_user is distinct from auth.uid() or public.staff_mfa_ok());
$$;

create or replace function public.is_admin(p_user uuid default auth.uid())
returns boolean language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.profiles
                  where id = p_user and role = 'admin' and not is_blocked)
     and (p_user is distinct from auth.uid() or public.staff_mfa_ok());
$$;
