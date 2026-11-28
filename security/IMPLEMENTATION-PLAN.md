# Security rollout: step by step

Do these in order. Each phase is safe on its own.

## Phase 0: before you deploy

- [ ] Rotate any Supabase key that was ever committed or shared (Dashboard → Settings → API).
- [ ] Generate two random 32+ character secrets: `SECURITY_HASH_SECRET` (and keep `SUPABASE_SERVICE_ROLE_KEY` server-only).

## Phase 1: database (5 min)

In the Supabase SQL editor, run `supabase/migrations/20261128000000_security.sql`. It is safe to re-run.
It does not change anything students see. Check:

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

1. Sign in as admin → you are sent to `/mfa` → **Set up authenticator app** → scan the QR code → enter the code.
2. Do the same for **at least two admins** (so a lost phone can be recovered) and every faculty account.
3. Test in a private window: password alone must not reach `/admin`.
4. Only now, in the SQL editor: `update public.security_settings set require_staff_mfa = true;`
   This adds the database-level lock: a password-only staff session is treated as a student by every table.
   (To undo in an emergency: set it back to `false`.)

## Phase 4: payments (Razorpay)

1. Razorpay dashboard → API Keys: create **test** keys; set the three Razorpay variables; redeploy.
2. Dashboard → Webhooks: URL `https://your-domain/api/payments/razorpay`, events `payment.captured` and `order.paid`, secret = `RAZORPAY_WEBHOOK_SECRET`.
3. Buy a course with a Razorpay test card. Confirm the enrolment appears and `/admin/security` shows `payment.paid`.
4. Start a second purchase and close the tab mid-payment: the webhook should still enrol the buyer.
5. Switch to live keys only after steps 3 and 4 pass.
6. Make sure `demo_payments` is `false` in production (it is by default).

## Phase 5: verify on the live site

```bash
V4_CHECK_URL=https://your-domain npm run security:check
```

Then by hand: register with a weak password (rejected); fail sign-in 9 times (locked for 15 minutes);
suspend a test student (cannot sign in); open `/admin/security` and see the events.

## Phase 6: operations

| Cadence | Task |
|---|---|
| Every deploy | `npm run typecheck`, `npm run security:check` against staging |
| Daily | `npm run backup` (store off-site, encrypted). Supabase Pro also keeps daily backups. |
| Monthly | Restore drill: `npm run backup:verify -- backups/<file>.json` |
| Weekly | Read `/admin/security` (failed sign-ins, rate-limit hits, audit log) |
| On alert | Open the event on `/admin/security`; rotate secrets if tampering is suspected |

## Later (not in this change)

| Item | Suggested approach |
|---|---|
| Malware scanning of uploads | Scanner service on the storage bucket |
| Recovery codes for lost phones | Supabase MFA recovery codes (currently marked experimental) |
| Third-party penetration test | Commission before large-scale launch |
