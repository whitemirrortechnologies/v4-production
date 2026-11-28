-- Checks for supabase/migrations/20261129000000_security_hardening_2.sql: privileges, late payments, refunds,
-- limits, ledger, reconciliation, authenticator approval. Runs after security.sql. Never on production.
\set ON_ERROR_STOP 1
reset role;
insert into auth.users (id, email, raw_user_meta_data) values
 ('00000000-0000-0000-0000-000000000005','s5@v4.test','{"full_name":"Student Five"}'),
 ('00000000-0000-0000-0000-000000000006','s6@v4.test','{"full_name":"Student Six"}'),
 ('00000000-0000-0000-0000-000000000007','s7@v4.test','{"full_name":"Student Seven"}');
select id as pid from public.products where is_active and type = 'course' and coalesce(sale_price_paise, price_paise) > 0
 and course_id in (select id from public.courses where status = 'published') limit 1 \gset
select set_config('t.pid', :'pid', false);

-- ---------- A. privileges ----------
set role anon;
select public.t_expect_error($q$insert into public.profiles (id, email) values (gen_random_uuid(), 'x@x.x')$q$, 'permission denied');
select public.t_expect_error($q$delete from public.courses$q$, 'permission denied');
select public.t_expect_error($q$truncate public.audit_log$q$, 'permission denied');
select public.t_expect_error(format('select public.create_order(%L)', :'pid'), 'permission denied');
select public.t_expect_error($q$select public.start_test_attempt(gen_random_uuid())$q$, 'permission denied');
do $$ begin perform count(*) from public.courses; end $$;      -- the public catalog still works for visitors
reset role;
set role authenticated; select public.t_as('00000000-0000-0000-0000-000000000005');
select public.t_expect_error($q$truncate public.orders$q$, 'permission denied');
select public.t_expect_error($q$truncate public.enrollments$q$, 'permission denied');
do $$ declare n int; begin
  update public.orders set status = 'paid';
  get diagnostics n = row_count;
  assert n = 0, 'a student cannot change any order (RLS filters every row)';
end $$;
reset role;

-- ---------- B. payments ----------
-- late payment: the buyer closed the tab, the order was failed locally, then the gateway reports the payment
set role authenticated; select public.t_as('00000000-0000-0000-0000-000000000005');
select public.create_order(:'pid', null, 'razorpay') ->> 'order_id' as oid \gset
reset role;
select set_config('t.oid', :'oid', false);
set role service_role;
select public.set_order_provider_order(:'oid', 'order_Late1234567');
select public.mark_order_failed(:'oid');
select public.mark_order_paid(:'oid', 'pay_Late1234567');
reset role;
do $$ begin
  assert (select status from public.orders where id = current_setting('t.oid')::uuid) = 'paid', 'late payment is honoured';
  assert (select count(*) from public.enrollments where user_id = '00000000-0000-0000-0000-000000000005' and is_active) = 1, 'buyer enrolled';
end $$;
-- the same gateway payment can never settle a second order
set role authenticated; select public.t_as('00000000-0000-0000-0000-000000000006');
select public.create_order(:'pid', null, 'razorpay') ->> 'order_id' as oid2 \gset
reset role;
select set_config('t.oid2', :'oid2', false);
set role service_role;
select public.t_expect_error(format('select public.mark_order_paid(%L, ''pay_Late1234567'')', :'oid2'), 'duplicate key');
-- a refunded order cannot be paid again
reset role;

-- refunds
set role authenticated; select public.t_as('00000000-0000-0000-0000-000000000005');
select public.t_expect_error(format('select public.refund_order(%L, ''x'')', :'oid'), 'permission denied');
reset role;
set role service_role;
select public.t_expect_error(format('select public.refund_order(%L)', :'oid2'), 'pending');
select public.refund_order(:'oid', 'test');
select public.refund_order(:'oid', 'test');   -- idempotent
select public.t_expect_error(format('select public.mark_order_paid(%L, ''pay_Other123456'')', :'oid'), 'refunded');
reset role;
do $$ begin
  assert (select status from public.orders where id = current_setting('t.oid')::uuid) = 'refunded', 'order refunded';
  assert (select count(*) from public.enrollments where user_id = '00000000-0000-0000-0000-000000000005' and is_active) = 0, 'access removed';
  assert exists (select 1 from public.audit_log where action = 'payment.refunded'), 'refund audited';
end $$;

-- pending-order cap (clients can call the RPC directly, bypassing the app's rate limiter)
set role authenticated; select public.t_as('00000000-0000-0000-0000-000000000007');
do $$ declare i int; begin
  for i in 1..8 loop perform public.create_order(current_setting('t.pid')::uuid, null, 'razorpay'); end loop;
end $$;
select public.t_expect_error(format('select public.create_order(%L, null, ''razorpay'')', :'pid'), 'Too many unfinished');
reset role;

-- stale orders are closed; a real late payment can still be honoured (tested above)
update public.orders set created_at = now() - interval '2 days' where user_id = '00000000-0000-0000-0000-000000000007';
set role service_role;
do $$ begin assert public.fail_stale_orders() >= 8, 'stale orders closed'; end $$;
reset role;

-- payment ledger: append-only, one row per gateway event, admin-readable
set role service_role;
insert into public.payment_events (provider_event_id, event, outcome) values ('evt_1', 'payment.captured', 'paid');
select public.t_expect_error($q$insert into public.payment_events (provider_event_id, event, outcome) values ('evt_1', 'payment.captured', 'paid')$q$, 'duplicate key');
select public.t_expect_error($q$update public.payment_events set outcome = 'x'$q$, 'append-only');
reset role;
set role authenticated; select public.t_as('00000000-0000-0000-0000-000000000005');
do $$ begin assert (select count(*) from public.payment_events) = 0, 'students cannot read the ledger'; end $$;
select public.t_as('00000000-0000-0000-0000-00000000000a');
do $$ begin assert (select count(*) from public.payment_events) = 1, 'admin reads the ledger'; end $$;
reset role;

-- reconciliation: a paid order without access is reported to admins only
update public.orders set status = 'paid', paid_at = now(), provider_payment_id = 'pay_Recon123456' where id = current_setting('t.oid2')::uuid;
update public.enrollments set is_active = false where user_id = '00000000-0000-0000-0000-000000000006';
set role authenticated; select public.t_as('00000000-0000-0000-0000-00000000000a');
do $$ begin assert exists (select 1 from public.payment_reconciliation() where kind = 'paid_without_access'), 'admin sees the problem'; end $$;
select public.t_as('00000000-0000-0000-0000-000000000005');
do $$ begin assert not exists (select 1 from public.payment_reconciliation()), 'students see nothing'; end $$;
reset role;

-- ---------- C. authenticator approval ----------
set role authenticated; select public.t_as('00000000-0000-0000-0000-000000000005');
select public.t_expect_error($q$select * from public.mfa_recovery_codes$q$, 'permission denied');
select public.t_expect_error($q$select * from public.mfa_enrol_invites$q$, 'permission denied');
select public.t_expect_error($q$select public.grant_staff_enrol_invites(1)$q$, 'permission denied');
select public.t_expect_error($q$select public.mfa_has_approved_factor('00000000-0000-0000-0000-00000000000a')$q$, 'permission denied');
do $$ begin assert (public.my_mfa_state() ->> 'approved')::boolean = false, 'students have no approved authenticator'; end $$;
reset role;

-- invites for staff who have none
set role service_role;
do $$ begin assert public.grant_staff_enrol_invites(24) >= 2, 'admin and faculty are invited'; end $$;
reset role;
do $$ begin assert (select count(*) from public.mfa_enrol_invites where expires_at > now()) >= 2, 'invites stored'; end $$;

-- an attacker who enrols their OWN authenticator through the Auth API gets an unapproved factor: it never counts
update public.security_settings set require_staff_mfa = true;
insert into auth.mfa_factors (id, user_id, status) values ('bbbbbbbb-0000-0000-0000-00000000000f', '00000000-0000-0000-0000-00000000000f', 'verified');
set role authenticated;
select set_config('request.jwt.claims', '{"sub":"00000000-0000-0000-0000-00000000000f","aal":"aal2"}', false);
do $$ begin assert not public.is_staff(), 'aal2 with an unapproved factor is not staff'; end $$;
reset role;
-- once the server approves the factor (invite flow) it counts, but only while verified
insert into public.mfa_approved_factors (factor_id, user_id) values ('bbbbbbbb-0000-0000-0000-00000000000f', '00000000-0000-0000-0000-00000000000f');
set role authenticated;
select set_config('request.jwt.claims', '{"sub":"00000000-0000-0000-0000-00000000000f","aal":"aal2"}', false);
do $$ begin assert public.is_staff(), 'aal2 with an approved factor is staff'; end $$;
select set_config('request.jwt.claims', '{"sub":"00000000-0000-0000-0000-00000000000f","aal":"aal1"}', false);
do $$ begin assert not public.is_staff(), 'aal1 never counts'; end $$;
reset role;
update auth.mfa_factors set status = 'unverified' where id = 'bbbbbbbb-0000-0000-0000-00000000000f';
set role authenticated;
select set_config('request.jwt.claims', '{"sub":"00000000-0000-0000-0000-00000000000f","aal":"aal2"}', false);
do $$ begin assert not public.is_staff(), 'an unverified factor never counts'; end $$;
reset role;
update public.security_settings set require_staff_mfa = false;


-- ---------- review fixes ----------
-- a verified factor that was NOT approved poisons the account for the DB lock, even next to an approved one
update auth.mfa_factors set status = 'verified' where id = 'bbbbbbbb-0000-0000-0000-00000000000f';
update public.security_settings set require_staff_mfa = true;
set role authenticated;
select set_config('request.jwt.claims', '{"sub":"00000000-0000-0000-0000-00000000000f","aal":"aal2"}', false);
do $$ begin assert public.is_staff(), 'baseline: approved factor + aal2 is staff'; end $$;
reset role;
insert into auth.mfa_factors (id, user_id, status) values ('cccccccc-0000-0000-0000-00000000000f', '00000000-0000-0000-0000-00000000000f', 'verified');
set role authenticated;
select set_config('request.jwt.claims', '{"sub":"00000000-0000-0000-0000-00000000000f","aal":"aal2"}', false);
do $$ begin
  assert not public.is_staff(), 'a stray verified factor (enrolled through the Auth API) blocks the account';
  assert (public.my_mfa_state() ->> 'stray')::boolean, 'the app can see the stray factor';
end $$;
reset role;
delete from auth.mfa_factors where id = 'cccccccc-0000-0000-0000-00000000000f';
set role authenticated;
select set_config('request.jwt.claims', '{"sub":"00000000-0000-0000-0000-00000000000f","aal":"aal2"}', false);
do $$ begin assert public.is_staff(), 'removing the stray factor restores access'; end $$;
reset role;
update public.security_settings set require_staff_mfa = false;

-- the Auth hook: unapproved factors and code guessing
delete from public.mfa_enrol_invites;
do $$ declare r jsonb; i int; begin
  r := public.hook_mfa_verification_attempt('{"user_id":"00000000-0000-0000-0000-00000000000f","factor_id":"bbbbbbbb-0000-0000-0000-00000000000f","valid":true}');
  assert r ->> 'decision' = 'continue', 'approved factor continues';
  r := public.hook_mfa_verification_attempt('{"user_id":"00000000-0000-0000-0000-00000000000f","factor_id":"dddddddd-0000-0000-0000-00000000000f","valid":true}');
  assert r ->> 'decision' = 'reject', 'unapproved factor is rejected without an invite';
  insert into public.mfa_enrol_invites (user_id, expires_at) values ('00000000-0000-0000-0000-00000000000f', now() + interval '1 hour');
  r := public.hook_mfa_verification_attempt('{"user_id":"00000000-0000-0000-0000-00000000000f","factor_id":"dddddddd-0000-0000-0000-00000000000f","valid":true}');
  assert r ->> 'decision' = 'continue', 'unapproved factor is allowed while an invite is open (that is enrolment)';
  delete from public.mfa_enrol_invites;
  for i in 1..10 loop
    perform public.hook_mfa_verification_attempt('{"user_id":"00000000-0000-0000-0000-00000000000a","factor_id":"aaaaaaaa-0000-0000-0000-00000000000a","valid":false}');
  end loop;
  r := public.hook_mfa_verification_attempt('{"user_id":"00000000-0000-0000-0000-00000000000a","factor_id":"aaaaaaaa-0000-0000-0000-00000000000a","valid":true}');
  assert r ->> 'decision' = 'reject' and r ->> 'message' ilike '%Too many%', 'ten wrong codes lock the account for 15 minutes';
end $$;
set role authenticated; select public.t_as('00000000-0000-0000-0000-000000000005');
select public.t_expect_error($q$select public.hook_mfa_verification_attempt('{}')$q$, 'permission denied');
reset role;

-- coupons cannot be raced or oversubscribed through unfinished orders
insert into auth.users (id, email, raw_user_meta_data) values
 ('00000000-0000-0000-0000-000000000008','s8@v4.test','{"full_name":"Student Eight"}'),
 ('00000000-0000-0000-0000-000000000009','s9@v4.test','{"full_name":"Student Nine"}');
insert into public.coupons (code, discount_type, discount_value, max_redemptions, max_per_user)
values ('ONEUSE', 'percent', 10, 1, 1);
set role authenticated; select public.t_as('00000000-0000-0000-0000-000000000008');
select public.create_order(:'pid', 'ONEUSE', 'razorpay') ->> 'order_id' as cid \gset
select public.t_expect_error(format('select public.create_order(%L, ''ONEUSE'', ''razorpay'')', :'pid'), 'already used this coupon');
select public.t_as('00000000-0000-0000-0000-000000000009');
select public.t_expect_error(format('select public.create_order(%L, ''ONEUSE'', ''razorpay'')', :'pid'), 'fully used');
reset role;

-- retention: noisy low-severity rows can be purged after 30 days, important ones cannot
insert into public.security_events (type, at) values ('csp.violation', now() - interval '40 days'), ('mfa.reset', now() - interval '40 days');
select public.t_expect_error($q$delete from public.security_events where type = 'mfa.reset'$q$, 'kept for 400 days');
set role service_role;
do $$ begin assert public.purge_low_severity_events() >= 1, 'old noise purged'; end $$;
reset role;
do $$ begin
  assert not exists (select 1 from public.security_events where type = 'csp.violation' and at < now() - interval '30 days'), 'csp noise gone';
  assert exists (select 1 from public.security_events where type = 'mfa.reset'), 'important rows stay';
end $$;

-- dashboard status is for admins only
set role authenticated; select public.t_as('00000000-0000-0000-0000-00000000000a');
do $$ begin assert (public.my_security_status() ->> 'require_staff_mfa')::boolean = false, 'admin sees the switch'; end $$;
select public.t_as('00000000-0000-0000-0000-000000000005');
do $$ begin assert public.my_security_status() is null, 'students see nothing'; end $$;
reset role;

\echo ALL SECURITY PART 2 CHECKS PASSED
