-- Checks for supabase/migrations/20261128000000_security.sql: payments, rate limits, security log, staff two-step.
-- Runs right after e2e.sql on the same throwaway database (see run.sh). Never on production.
\set ON_ERROR_STOP 1
reset role;

insert into auth.users (id, email, raw_user_meta_data) values
 ('00000000-0000-0000-0000-000000000003','s3@v4.test','{"full_name":"Student Three"}'),
 ('00000000-0000-0000-0000-000000000004','s4@v4.test','{"full_name":"Student Four"}');
select id as pid from public.products where is_active and type = 'course' and coalesce(sale_price_paise, price_paise) > 0
 and course_id in (select id from public.courses where status = 'published') limit 1 \gset
\if :{?pid}
\else
  \echo no paid published product found in the e2e data
  \quit
\endif

-- ---------- demo gateway is off by default ----------
update public.security_settings set demo_payments = false;
set role authenticated; select public.t_as('00000000-0000-0000-0000-000000000003');
select public.t_expect_error(format('select public.create_order(%L, null, ''demo'')', :'pid'), 'not available');
do $$ begin assert (select count(*) from public.orders where user_id = '00000000-0000-0000-0000-000000000003') = 0, 'no order left behind'; end $$;

-- ---------- Razorpay order lifecycle ----------
select public.create_order(:'pid', null, 'razorpay') ->> 'order_id' as oid \gset
select set_config('t.oid', :'oid', false), set_config('t.pid', :'pid', false);
-- students cannot link, settle or fail an order themselves
select public.t_expect_error(format('select public.set_order_provider_order(%L, ''order_Test123456'')', :'oid'), 'permission denied');
select public.t_expect_error(format('select public.mark_order_paid(%L, ''pay_Test123456'')', :'oid'), 'permission denied');
reset role;
do $$ begin assert (select provider = 'razorpay' and status = 'pending' from public.orders where id = current_setting('t.oid')::uuid), 'razorpay order pending'; end $$;

set role service_role;
select public.set_order_provider_order(:'oid', 'order_Test123456');
select public.t_expect_error(format('select public.set_order_provider_order(%L, ''order_Other12345'')', :'oid'), 'cannot be linked');
select public.t_expect_error(format('select public.mark_order_paid(%L, null)', :'oid'), 'payment id is required');
select public.mark_order_paid(:'oid', 'pay_Test123456');
select public.mark_order_paid(:'oid', 'pay_Test123456');   -- idempotent (browser callback + webhook)
reset role;
do $$ begin
  assert (select status from public.orders where id = current_setting('t.oid')::uuid) = 'paid', 'order paid';
  assert (select count(*) from public.enrollments where user_id = '00000000-0000-0000-0000-000000000003' and product_id = current_setting('t.pid')::uuid) = 1, 'one enrollment';
end $$;
-- the gateway order id is unique
set role service_role;
select public.t_expect_error(format('insert into public.orders (user_id, product_id, list_price_paise, discount_paise, amount_paise, provider, provider_order_id) select user_id, product_id, list_price_paise, discount_paise, amount_paise, provider, ''order_Test123456'' from public.orders where id = %L', :'oid'), 'duplicate key');
reset role;

-- ---------- a demo order cannot be settled once the switch is off ----------
update public.security_settings set demo_payments = true;
set role authenticated; select public.t_as('00000000-0000-0000-0000-000000000004');
select public.create_order(:'pid', null, 'demo') ->> 'order_id' as did \gset
reset role;
select set_config('t.did', :'did', false);
update public.security_settings set demo_payments = false;
set role service_role;
select public.t_expect_error(format('select public.mark_order_paid(%L, ''demo_x'')', :'did'), 'disabled');
reset role;
do $$ begin assert (select status from public.orders where id = current_setting('t.did')::uuid) = 'pending', 'demo order stays pending'; end $$;

-- ---------- rate limits ----------
set role service_role;
do $$ declare r1 boolean; r2 boolean; r3 boolean; r4 boolean; begin
  r1 := public.consume_rate_limit('k-test', 2, 60);
  r2 := public.consume_rate_limit('k-test', 2, 60);
  r3 := public.consume_rate_limit('k-test', 2, 60);
  assert r1 and r2 and not r3, 'third attempt is refused';
  perform public.clear_rate_limit('k-test');
  r4 := public.consume_rate_limit('k-test', 2, 60);
  assert r4, 'counter cleared';
end $$;
update public.rate_limits set reset_at = now() - interval '1 second' where key = 'k-test';
do $$ begin assert public.consume_rate_limit('k-test', 2, 60), 'window reopens after it expires'; end $$;
reset role;
set role authenticated; select public.t_as('00000000-0000-0000-0000-000000000003');
select public.t_expect_error($q$select public.consume_rate_limit('x', 1, 1)$q$, 'permission denied');
select public.t_expect_error($q$select count(*) from public.rate_limits$q$, 'permission denied');
select public.t_expect_error($q$select * from public.security_settings$q$, 'permission denied');
reset role;

-- ---------- security events: append-only, admin-readable ----------
set role service_role;
insert into public.security_events (type, user_id, detail) values ('login.failure', '00000000-0000-0000-0000-000000000003', 'test');
reset role;
set role authenticated; select public.t_as('00000000-0000-0000-0000-000000000003');
do $$ begin assert (select count(*) from public.security_events) = 0, 'students see no events'; end $$;
select public.t_expect_error($q$insert into public.security_events (type) values ('forged')$q$, 'permission denied');
select public.t_as('00000000-0000-0000-0000-00000000000a');
do $$ begin assert (select count(*) from public.security_events) >= 1, 'admin reads events'; end $$;
reset role;
select public.t_expect_error($q$update public.security_events set type = 'edited'$q$, 'append-only');
select public.t_expect_error($q$delete from public.security_events$q$, 'kept for 400 days');
delete from public.security_events where false;

-- ---------- staff two-step at the database level ----------
do $$ begin assert public.is_staff('00000000-0000-0000-0000-00000000000f'), 'faculty is staff'; end $$;
update public.security_settings set require_staff_mfa = true;
set role authenticated;
select set_config('request.jwt.claims', '{"sub":"00000000-0000-0000-0000-00000000000f","aal":"aal1"}', false);
do $$ begin assert not public.is_staff(), 'password-only faculty session is not staff'; end $$;
select set_config('request.jwt.claims', '{"sub":"00000000-0000-0000-0000-00000000000a","aal":"aal1"}', false);
do $$ begin
  assert not public.is_admin(), 'password-only admin session is not admin';
  assert (select count(*) from public.security_events) = 0, 'and cannot read the security log';
end $$;
reset role;
-- an approved, verified authenticator is what makes aal2 count (see security2.sql for the unapproved case)
insert into auth.mfa_factors (id, user_id, status) values ('aaaaaaaa-0000-0000-0000-00000000000a', '00000000-0000-0000-0000-00000000000a', 'verified');
insert into public.mfa_approved_factors (factor_id, user_id) values ('aaaaaaaa-0000-0000-0000-00000000000a', '00000000-0000-0000-0000-00000000000a');
set role authenticated;
select set_config('request.jwt.claims', '{"sub":"00000000-0000-0000-0000-00000000000a","aal":"aal2"}', false);
do $$ begin
  assert public.is_admin(), 'aal2 admin session is admin';
  assert (select count(*) from public.security_events) >= 1, 'and reads the security log';
end $$;
-- students are never affected
select set_config('request.jwt.claims', '{"sub":"00000000-0000-0000-0000-000000000003","aal":"aal1"}', false);
do $$ begin assert not public.is_staff(), 'student is not staff either way'; end $$;
reset role;
update public.security_settings set require_staff_mfa = false;
delete from public.mfa_approved_factors; delete from auth.mfa_factors;

\echo ALL SECURITY CHECKS PASSED
