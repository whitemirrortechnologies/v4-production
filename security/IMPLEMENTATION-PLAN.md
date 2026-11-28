# Security rollout: step by step

Do these in order. Each phase is safe on its own.

## Phase 0: before you deploy

- [ ] Rotate any Supabase key that was ever committed or shared (Dashboard → Settings → API).
- [ ] Generate two random 32+ character secrets: `SECURITY_HASH_SECRET` (and keep `SUPABASE_SERVICE_ROLE_KEY` server-only).

## Phase 1: database (5 min)

In the Supabase SQL editor run, **in this order**, `supabase/migrations/20261128000000_security.sql` and then
`supabase/migrations/20261129000000_security_hardening_2.sql`. Both are safe to re-run and neither changes what students see. Check:

```sql
select * from public.security_settings;     -- one row: require_staff_mfa = false, demo_payments = false
```

## Phase 2: configuration (Vercel → Settings → Environment Variables)

| Variable | Needed | Notes |
|---|---|---|
| `NEXT_PUBLIC_SITE_URL` | yes | `https://your-domain` (no trailing slash). Used in email links. |
| `SECURITY_HASH_SECRET` | yes | 32+ random characters. |
| `V4_ALERT_WEBHOOK_URL` and/or `V4_ALERT_EMAIL` | recommended | Slack/Discord/Teams webhook; email needs the Resend settings. |
| `RESEND_API_KEY`, `V4_EMAIL_FROM` | for email alerts | Optional. Auth emails use Supabase SMTP (see LAUNCH_TODO). |
| `V4_REQUIRE_STAFF_MFA` | optional | On in production by default; `0` switches the app-level check off. |
| `V4_TRUST_PROXY` | self-hosting only | `1` if you run your own reverse proxy (not needed on Vercel). |
| `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET`, `RAZORPAY_WEBHOOK_SECRET` | for paid courses | Use **test** keys first. |
| `V4_ALLOW_DEMO_PAYMENTS` | never in production | See "Things that behave differently". |

In Supabase → Authentication:
- **Providers → Email**: minimum password length **12**; turn **Confirm email** on; turn on *Secure password change*.
- **Multi-Factor (MFA)**: make sure **TOTP** is enabled.
- **URL Configuration**: Site URL = `NEXT_PUBLIC_SITE_URL`; add `https://your-domain/auth/callback` to Redirect URLs.

Deploy, then `npm run security:check` against the live URL (all checks must pass).

## Phase 3: staff two-step sign-in (about 5 min per person)

Setup is **invite-gated**: nobody can attach an authenticator to a staff account unless an admin (or a recovery code) opened a setup window for it. For the very first admins there is nobody to invite them, so run this once in the SQL editor, right before you enrol (it opens an 8-hour window for every faculty/admin without an authenticator, so run it when they are ready to enrol *now*):

```sql
select public.grant_staff_enrol_invites(8);
```

1. Sign in as admin → you are sent to `/mfa` → **Set up authenticator app** → scan the QR code → enter the code.
2. **Save the 10 recovery codes** shown next (password manager or print). They are shown once.
3. Do the same for **at least two admins** (so a lost phone can be recovered) and every faculty account. Later, an admin opens setup for a new colleague with **Admin → Users → Allow authenticator setup** (8 h), and promoting someone to faculty/admin opens a 24-hour window automatically. Every enrolment alerts you and emails the account owner.
4. Test in a private window: password alone must not reach `/admin`; a recovery code must work once and then fail.
5. In Supabase → Authentication → Hooks enable **MFA Verification Attempt** with `public.hook_mfa_verification_attempt` (plan permitting): it rejects unapproved authenticators and locks guessing after 10 wrong codes in 15 minutes, even when someone talks to the Auth API directly.
6. Only now, in the SQL editor: `update public.security_settings set require_staff_mfa = true;`
   **This is a launch blocker** (the admin Security page shows a red banner until you do it). It adds the database-level lock: a staff session counts only if it passed the authenticator step **and** every verified authenticator on the account is an approved one. Everything else is treated as a student by every table.
   (To undo in an emergency: set it back to `false`.)

## Phase 4: payments (Razorpay)

1. Razorpay dashboard → API Keys: create **test** keys; set the three Razorpay variables; redeploy.
2. Dashboard → Webhooks: URL `https://your-domain/api/payments/razorpay`, events `payment.captured` and `order.paid`, secret = `RAZORPAY_WEBHOOK_SECRET`.
   Events to tick: `payment.captured`, `order.paid`, `refund.processed`, `payment.dispute.created`. Keep **auto-capture on** in Razorpay (orders are created with `payment_capture`; the server also captures a payment left "authorized").
3. Buy a course with a Razorpay test card. Confirm the enrolment appears and `/admin/security` shows `payment.paid`.
4. Start a second purchase and close the tab mid-payment: the webhook should still enrol the buyer.
5. Refund the first payment fully in the Razorpay dashboard: the enrolment must end within a minute (`payment.refunded`). A partial refund must raise an alert instead.
6. Switch to live keys only after steps 3-5 pass.
7. Add the repository secrets used by the daily jobs (Phase 6) so `payments:reconcile` can run.
8. Make sure `demo_payments` is `false` in production (it is by default).

## Phase 5: verify on the live site

```bash
V4_CHECK_URL=https://your-domain npm run security:check
```

Then by hand: register with a weak password (rejected); fail sign-in 9 times (locked for 15 minutes);
suspend a test student (cannot sign in); open `/admin/security` and see the events.

## Phase 6: operations

| Cadence | Task |
|---|---|
| Every push (automatic) | `.github/workflows/ci.yml`: typecheck, unit tests, build, header checks, database tests (incl. re-running both migrations), `npm audit`, secret scan. CodeQL weekly. Dependabot weekly. |
| Daily (automatic) | `backup.yml` exports, verifies and **encrypts** every table (artifact kept 30 days). Needs repo secrets `NEXT_PUBLIC_SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, `BACKUP_PASSPHRASE`. Supabase Pro also keeps its own daily backups. |
| Daily (automatic) | `reconcile-payments.yml` compares orders with Razorpay and repairs safe cases; it fails (GitHub emails you) if something needs a human. Needs `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET` as well. |
| Monthly | Restore drill: download the artifact, decrypt with `openssl enc -d -aes-256-cbc -pbkdf2 -iter 200000 -in <file>.enc -out backup.json -pass env:BACKUP_PASSPHRASE`, then `npm run backup:verify -- backup.json` |
| Weekly | Read `/admin/security` (failed sign-ins, rate-limit hits, audit log) |
| On alert | Open the event on `/admin/security`; rotate secrets if tampering is suspected |

## Later (not in this change)

| Item | Suggested approach |
|---|---|
| Malware scanning of uploads | Scanner service on the storage bucket (only needed if non-staff can upload) |
| Session time-box and inactivity timeout | Supabase Pro: *Authentication → Sessions* |
| Third-party penetration test | Commission before large-scale launch |
