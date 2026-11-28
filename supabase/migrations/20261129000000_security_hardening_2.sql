-- =============================================================================
-- V4 SECURITY HARDENING, PART 2 (run AFTER 20261128000000_security.sql)
--
-- A. Database privileges     least privilege for anon/authenticated (no TRUNCATE, no anon writes, no anon RPCs)
-- B. Payments                late-payment safety, refunds, payment event ledger, reconciliation, order limits
-- C. Authenticator (staff)   enrolment invites, approved factors, recovery codes, DB-level check
--
-- Safe to re-run. Nothing here changes what students can do.
-- =============================================================================


-- =============================================================================
-- A. DATABASE PRIVILEGES
-- Supabase grants every privilege on new tables to anon and authenticated and relies on RLS.
-- RLS does not cover TRUNCATE, REFERENCES or TRIGGER, and anon never needs to write anything,
-- so those privileges are removed (defence in depth).
-- =============================================================================
revoke truncate, references, trigger on all tables in schema public from anon, authenticated;
revoke insert, update, delete on all tables in schema public from anon;
alter default privileges in schema public revoke truncate, references, trigger on tables from anon, authenticated;
alter default privileges in schema public revoke insert, update, delete on tables from anon;

-- RPCs that only make sense for a signed-in user. (Helper functions used inside RLS policies, such as
-- course_visible() and has_course_access(), stay callable because policies run as the caller.)
do $$
declare f text;
begin
  for f in
    select p.oid::regprocedure::text
      from pg_proc p join pg_namespace n on n.oid = p.pronamespace
     where n.nspname = 'public' and p.prosecdef
       and p.proname in ('admin_daily_activity', 'admin_storage_usage', 'answer_practice_question', 'create_order',
                         'end_practice_session', 'finish_test_section', 'get_attempt_paper', 'get_attempt_result',
                         'get_practice_session', 'get_test_leaderboard', 'preview_price', 'save_lecture_progress',
                         'save_test_response', 'start_practice_session', 'start_test_attempt', 'submit_test_attempt')
  loop
    execute format('revoke execute on function %s from public, anon', f);
    execute format('grant execute on function %s to authenticated, service_role', f);
  end loop;
end $$;


-- =============================================================================
-- B. PAYMENTS
-- =============================================================================

-- One gateway payment can settle only one order.
create unique index if not exists orders_provider_payment_id_key
  on public.orders (provider_payment_id) where provider_payment_id is not null;

-- ---------- payment event ledger (append-only) ----------
create table if not exists public.payment_events (
  id                  bigint generated always as identity primary key,
  at                  timestamptz not null default now(),
  provider_event_id   text unique,          -- Razorpay's x-razorpay-event-id (replays are recorded once)
  event               text not null,
  order_id            uuid,                 -- no foreign key: the ledger outlives the order
  provider_payment_id text,
  amount_paise        int,
  outcome             text not null,        -- paid | refunded | partial_refund | dispute | mismatch | ignored
  detail              text check (detail is null or length(detail) <= 300)
);
create index if not exists payment_events_at    on public.payment_events (at desc);
create index if not exists payment_events_order on public.payment_events (order_id);
alter table public.payment_events enable row level security;
revoke all on public.payment_events from anon, authenticated;
grant select on public.payment_events to authenticated;
drop policy if exists "admin read payment events" on public.payment_events;
create policy "admin read payment events" on public.payment_events for select to authenticated
  using (public.is_admin());
drop trigger if exists payment_events_immutable on public.payment_events;
create trigger payment_events_immutable before update or delete on public.payment_events
  for each row execute function public.security_events_immutable();

-- ---------- fulfilment ----------
-- Differences from the original: (1) a real gateway payment that arrives after the order was closed locally
-- (tab abandoned, order expired) is honoured instead of stranding the buyer's money; (2) for Razorpay orders
-- the coupon caps never block a payment that already happened (they are enforced when the order is created).
create or replace function public._fulfill_order(p_order uuid, p_provider_payment_id text)
returns void language plpgsql security definer set search_path = '' as $$
declare
  o public.orders;
  c public.coupons;
  v_exp timestamptz;
begin
  select * into o from public.orders where id = p_order for update;
  if not found then raise exception 'Order not found' using errcode = 'P0002'; end if;
  if o.status = 'paid' then return; end if;  -- idempotent (webhooks can repeat)
  if o.status = 'failed' and o.provider = 'razorpay' and p_provider_payment_id is not null then
    null;  -- late payment on a closed order: money was taken, so grant access
  elsif o.status <> 'pending' then
    raise exception 'Order is %', o.status using errcode = '22023';
  end if;

  if o.coupon_id is not null then
    select * into c from public.coupons where id = o.coupon_id for update;  -- serialise redemptions
    if o.provider <> 'razorpay'
       and c.max_redemptions is not null
       and (select count(*) from public.coupon_redemptions where coupon_id = c.id) >= c.max_redemptions then
      raise exception 'Coupon was fully used before payment completed' using errcode = '22023';
    end if;
    insert into public.coupon_redemptions (coupon_id, user_id, order_id, discount_paise)
    values (o.coupon_id, o.user_id, o.id, o.discount_paise)
    on conflict (order_id) do nothing;
  end if;

  update public.orders
     set status = 'paid', paid_at = now(),
         provider_payment_id = coalesce(p_provider_payment_id, provider_payment_id)
   where id = o.id;

  v_exp := public._enrollment_expiry(o.product_id, now());
  insert into public.enrollments as e (user_id, product_id, order_id, starts_at, expires_at)
  values (o.user_id, o.product_id, o.id, now(), v_exp)
  on conflict (user_id, product_id) do update
     set order_id = excluded.order_id,
         is_active = true,
         starts_at = case when e.expires_at is not null and e.expires_at <= now() then now() else e.starts_at end,
         expires_at = case when (e.expires_at is null and e.is_active) or excluded.expires_at is null then null
                           else greatest(e.expires_at, excluded.expires_at) end;
end $$;

-- ---------- checkout limits ----------
-- Same as the previous create_order plus two limits that the app-level rate limiter cannot enforce
-- (clients may call this RPC directly): at most 8 unfinished orders per hour, and a coupon can be
-- held by only one unfinished order at a time (so a single-use coupon cannot be spent twice in parallel).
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
  if (select count(*) from public.orders
       where user_id = v_user and status = 'pending' and created_at > now() - interval '1 hour') >= 8 then
    raise exception 'Too many unfinished payments. Please complete one or wait a while.' using errcode = '53400';
  end if;

  select * into r from public._quote(v_user, p_product, p_coupon_code);

  if r.coupon_id is not null and exists (select 1 from public.orders
       where user_id = v_user and coupon_id = r.coupon_id and status = 'pending'
         and created_at > now() - interval '2 hours') then
    raise exception 'Finish or wait out your unfinished payment that uses this coupon first' using errcode = '22023';
  end if;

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
revoke execute on function public.create_order(uuid, text, text) from public, anon;
grant execute on function public.create_order(uuid, text, text) to authenticated, service_role;

-- ---------- refunds ----------
-- SERVER ONLY: a full refund closes the order and removes the access it paid for.
create or replace function public.refund_order(p_order uuid, p_reason text default null)
returns void language plpgsql security definer set search_path = '' as $$
declare o public.orders;
begin
  select * into o from public.orders where id = p_order for update;
  if not found then raise exception 'Order not found' using errcode = 'P0002'; end if;
  if o.status = 'refunded' then return; end if;   -- idempotent
  if o.status <> 'paid' then raise exception 'Order is %', o.status using errcode = '22023'; end if;

  update public.orders set status = 'refunded' where id = o.id;
  update public.enrollments
     set is_active = false, expires_at = least(coalesce(expires_at, now()), now())
   where order_id = o.id;
  insert into public.audit_log (actor_id, action, entity_type, entity_id, details)
  values (null, 'payment.refunded', 'order', o.id, jsonb_build_object('reason', left(coalesce(p_reason, ''), 200)));
end $$;
revoke execute on function public.refund_order(uuid, text) from public, anon, authenticated;
grant execute on function public.refund_order(uuid, text) to service_role;

-- ---------- housekeeping ----------
-- SERVER ONLY: closes unfinished orders older than 24 hours. A real payment that still arrives is honoured.
create or replace function public.fail_stale_orders()
returns int language plpgsql security definer set search_path = '' as $$
declare n int;
begin
  update public.orders set status = 'failed' where status = 'pending' and created_at < now() - interval '24 hours';
  get diagnostics n = row_count;
  return n;
end $$;
revoke execute on function public.fail_stale_orders() from public, anon, authenticated;
grant execute on function public.fail_stale_orders() to service_role;

-- ---------- reconciliation (admin page) ----------
create or replace function public.payment_reconciliation()
returns table (kind text, order_id uuid, user_id uuid, amount_paise int, at timestamptz, detail text)
language sql stable security definer set search_path = '' as $$
  select 'paid_without_access', o.id, o.user_id, o.amount_paise, o.paid_at,
         'Order is paid but the buyer has no active enrollment'
    from public.orders o
   where public.is_admin() and o.status = 'paid' and o.amount_paise > 0
     and not exists (select 1 from public.enrollments e
                      where e.user_id = o.user_id and e.product_id = o.product_id and e.is_active)
  union all
  select 'refunded_with_access', o.id, o.user_id, o.amount_paise, o.updated_at,
         'Order is refunded but the enrollment is still active'
    from public.orders o
   where public.is_admin() and o.status = 'refunded'
     and exists (select 1 from public.enrollments e where e.order_id = o.id and e.is_active)
  union all
  select 'pending_needs_gateway_check', o.id, o.user_id, o.amount_paise, o.created_at,
         'Gateway order opened over 20 minutes ago and never confirmed; check it in Razorpay (npm run payments:reconcile)'
    from public.orders o
   where public.is_admin() and o.status = 'pending' and o.provider = 'razorpay' and o.provider_order_id is not null
     and o.created_at < now() - interval '20 minutes' and o.created_at > now() - interval '7 days'
  order by 5 desc;
$$;
revoke execute on function public.payment_reconciliation() from public, anon;
grant execute on function public.payment_reconciliation() to authenticated, service_role;


-- =============================================================================
-- C. AUTHENTICATOR FOR STAFF: invites, approved factors, recovery codes
--
-- The browser can talk to Supabase Auth directly, so "who may enrol an authenticator" cannot be enforced only
-- in our UI. These tables make it enforceable in the database:
--   mfa_enrol_invites   an admin (or a recovery code) opens a short window in which a user may set up an authenticator
--   mfa_approved_factors  the server records which verified factor was set up inside such a window
-- staff_mfa_ok() (and the app's requireRole) accept an aal2 session only if the user has a verified factor that is
-- ALSO approved. A password-only attacker who enrols their own factor through the API gets an unapproved factor,
-- which never counts.
-- =============================================================================
create table if not exists public.mfa_enrol_invites (
  user_id    uuid primary key,
  expires_at timestamptz not null,
  created_by uuid,
  reason     text,
  created_at timestamptz not null default now()
);
create table if not exists public.mfa_approved_factors (
  factor_id   uuid primary key,
  user_id     uuid not null,
  approved_at timestamptz not null default now()
);
create index if not exists mfa_approved_factors_user on public.mfa_approved_factors (user_id);
create table if not exists public.mfa_recovery_codes (
  id         uuid primary key default gen_random_uuid(),
  user_id    uuid not null,
  code_hash  text not null,                 -- keyed hash computed by the app; the code itself is never stored
  created_at timestamptz not null default now(),
  used_at    timestamptz,
  unique (user_id, code_hash)
);
create index if not exists mfa_recovery_codes_user on public.mfa_recovery_codes (user_id) where used_at is null;
alter table public.mfa_enrol_invites enable row level security;
alter table public.mfa_approved_factors enable row level security;
alter table public.mfa_recovery_codes enable row level security;
revoke all on public.mfa_enrol_invites, public.mfa_approved_factors, public.mfa_recovery_codes from anon, authenticated;
-- no policies: only the server (service role) and the SQL editor can read or write these.

-- Does this user have a verified authenticator that was approved?
create or replace function public.mfa_has_approved_factor(p_user uuid)
returns boolean language sql stable security definer set search_path = '' as $$
  select exists (select 1
                   from auth.mfa_factors f
                   join public.mfa_approved_factors a on a.factor_id = f.id and a.user_id = f.user_id
                  where f.user_id = p_user and f.status = 'verified');
$$;
revoke execute on function public.mfa_has_approved_factor(uuid) from public, anon, authenticated;
grant execute on function public.mfa_has_approved_factor(uuid) to service_role;

-- What the signed-in user sees about their own setup (used by the app on every staff request).
create or replace function public.my_mfa_state()
returns jsonb language sql stable security definer set search_path = '' as $$
  select jsonb_build_object(
    'approved', public.mfa_has_approved_factor(auth.uid()),
    'invited',  exists (select 1 from public.mfa_enrol_invites i where i.user_id = auth.uid() and i.expires_at > now()),
    'recovery_codes', (select count(*) from public.mfa_recovery_codes c where c.user_id = auth.uid() and c.used_at is null));
$$;
revoke execute on function public.my_mfa_state() from public, anon;
grant execute on function public.my_mfa_state() to authenticated, service_role;

-- Database-level lock: with require_staff_mfa on, staff need an aal2 session AND an approved verified factor.
create or replace function public.staff_mfa_ok()
returns boolean language plpgsql stable security definer set search_path = '' as $$
declare v_required boolean;
begin
  select require_staff_mfa into v_required from public.security_settings where id;
  if not coalesce(v_required, false) then return true; end if;
  return coalesce(auth.jwt() ->> 'aal', 'aal1') = 'aal2' and public.mfa_has_approved_factor(auth.uid());
end $$;
revoke execute on function public.staff_mfa_ok() from public, anon, authenticated;

-- For the SQL editor: let every faculty/admin without an approved authenticator set one up in the next N hours.
-- Run it right before you enrol your team (see security/IMPLEMENTATION-PLAN.md).
create or replace function public.grant_staff_enrol_invites(p_hours int default 24)
returns int language plpgsql security definer set search_path = '' as $$
declare n int;
begin
  if p_hours < 1 or p_hours > 168 then raise exception 'hours must be between 1 and 168' using errcode = '22023'; end if;
  insert into public.mfa_enrol_invites (user_id, expires_at, reason)
  select p.id, now() + make_interval(hours => p_hours), 'bootstrap'
    from public.profiles p
   where p.role in ('faculty', 'admin') and not p.is_blocked and not public.mfa_has_approved_factor(p.id)
  on conflict (user_id) do update set expires_at = excluded.expires_at, reason = excluded.reason;
  get diagnostics n = row_count;
  return n;
end $$;
revoke execute on function public.grant_staff_enrol_invites(int) from public, anon, authenticated;
grant execute on function public.grant_staff_enrol_invites(int) to service_role;

-- Verified factors that exist today (set up before this migration) are approved once, so nobody is locked out.
insert into public.mfa_approved_factors (factor_id, user_id)
select f.id, f.user_id from auth.mfa_factors f
 where f.status = 'verified' and f.factor_type = 'totp'
on conflict (factor_id) do nothing;
