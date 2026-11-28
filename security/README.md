# V4 security

Everything added by the security hardening, in one place. The security code is kept separate from the
rest of the app so it is easy to review:

| What | Where |
|---|---|
| Security code (CSP, rate limits, password policy, two-step helpers, Razorpay, alerts, event log) | [`src/security/`](../src/security) |
| Database changes, part 1 (rate limits, event log, payment locks, staff two-step lock) | [`supabase/migrations/20261128000000_security.sql`](../supabase/migrations/20261128000000_security.sql) |
| Database changes, part 2 (least-privilege grants, refunds, late payments, ledger, reconciliation, authenticator invites and recovery codes) | [`supabase/migrations/20261129000000_security_hardening_2.sql`](../supabase/migrations/20261129000000_security_hardening_2.sql) |
| Database tests | [`supabase/tests/security.sql`](../supabase/tests/security.sql), [`security2.sql`](../supabase/tests/security2.sql) (run by `npm run db:test`) |
| Unit tests (signatures, file sniffing, recovery codes, password policy, CSP) | [`security/tests/unit.test.mts`](tests/unit.test.mts) (`npm run test:unit`) |
| CI, CodeQL, Dependabot, nightly backup, daily payment reconciliation | [`.github/`](../.github) |
| Scripts (live-site checks, backup, restore drill) | [`security/scripts/`](scripts) |
| Rollout steps | [`IMPLEMENTATION-PLAN.md`](IMPLEMENTATION-PLAN.md) |
| Environment variables | [`.env.example`](../.env.example) (security section) |

Small hooks into existing files (each is a few lines): `src/proxy.ts`, `src/lib/auth.ts`,
`src/app/(auth)/actions.ts`, `src/app/app/settings/actions.ts`, `src/app/checkout/**`,
`src/app/layout.tsx`, `next.config.ts`, the admin nav and users page.

## What it protects

| Risk | Control |
|---|---|
| Anyone could "pay" for a course with the demo button | Demo payments are refused in the app **and** in the database unless explicitly switched on (`security_settings.demo_payments`). Real payments only confirm with a valid Razorpay signature on the buyer's own order, for the exact amount the database computed. |
| Stolen staff password = full admin access | Faculty and admin must pass an authenticator-app code (Supabase MFA). Without it the session is sent to `/mfa`. Optional second lock in the database (`require_staff_mfa`). |
| Attacker with only a password enrols **their own** authenticator | Setup needs an **invite** (an admin allows it, a role change opens it, or a recovery code does). The server then records the factor as **approved**; the app and the database both ignore any verified factor that is not approved, even if it was created straight through the Auth API. |
| Lost phone | 10 one-time **recovery codes** (shown once, stored only as keyed hashes). A code removes the old authenticator, signs out every other device and opens a one-hour setup window. Use is logged and alerted. An admin can also reset someone else. |
| Buyer charged but not enrolled (tab closed, order expired) | Webhook enrols them even if the order was closed locally; webhook answers 500 whenever it cannot read the database, so Razorpay retries. Daily `payments:reconcile` compares every order with Razorpay. |
| Refund or chargeback | `refund.processed` ends the access that order paid for; partial refunds and disputes alert an admin. Everything is recorded in an append-only payment ledger. |
| Fake or unsettled payment confirmation | Confirmation needs the Razorpay signature **and** a server-to-server check that the payment is captured, in INR, on this gateway order, for exactly the amount the database computed. |
| Direct API abuse of checkout | The database caps unfinished orders (8 per hour) and lets a coupon be held by only one unfinished order, because clients can call the checkout RPC directly. |
| Over-broad database privileges | `anon` can no longer write or call signed-in-only RPCs; nobody can TRUNCATE (RLS does not cover it). |
| Disguised uploads | The first bytes of every uploaded video, PDF and thumbnail are checked against real file signatures before it is attached; a mismatch deletes the file. |
| Password guessing and bot sign-ups | Shared, database-backed rate limits on sign-in, sign-up, reset, two-step codes, checkout and password change. |
| Weak passwords | 12+ characters, common-password list, no email/name inside the password. |
| Cross-site scripting | Per-request nonce Content-Security-Policy plus the usual headers. |
| Reset link hijacking | Links always use `NEXT_PUBLIC_SITE_URL`, never a request header. Changing or resetting a password signs out every other device. |
| "Who did what?" | `/admin/security` shows sign-ins, lockouts, payment checks and the admin audit log. The security log is append-only; emails and IPs are stored only as keyed hashes. |
| Silent tampering | Critical events (two-step lockouts, bad payment signatures, demo-payment attempts, role changes) alert a Slack/Discord/Teams webhook and/or email. |
| Data loss | `npm run backup` exports every table with a checksum; `npm run backup:verify` is the restore drill. Turn on Supabase Pro daily backups as well. |

## Things that behave differently now

1. **Demo checkout is off by default.** To test checkout locally or on a preview, run once in the
   Supabase SQL editor of that project: `update public.security_settings set demo_payments = true;`
   (and it only works while Razorpay keys are *not* set and, in production, `V4_ALLOW_DEMO_PAYMENTS=1`).
2. **Faculty and admin are asked for a 6-digit code** at sign-in (always in production; locally set
   `V4_REQUIRE_STAFF_MFA=1` to try it).
3. **Passwords must be 12+ characters** for new sign-ups, resets and changes. Existing accounts keep working.
4. **Every page renders on request** (needed for per-request CSP nonces). Public catalog queries stay cached.

## Known limits

- **First enrolment is trust-on-first-use.** Until a staff member enrols an authenticator, someone with
  their password could enrol their own. Enrol every admin/faculty account right after deploying.
- Lost phone **and** lost recovery codes: another admin uses **Admin → Users → Reset two-step sign-in**. An admin cannot reset their own, so keep recovery codes for every admin and have at least two admins.
- **Existing first enrolment is now invite-gated** (see above), but the *first* admin needs a one-time SQL step to be invited (see the plan, Phase 3).
- File sniffing is not a malware scanner. Add a scanner on the storage bucket if you accept uploads from untrusted people (today only staff upload).
- Supabase has no per-device session list or idle timeout in its API: use *Authentication → Sessions* (Pro) to set a time-box and inactivity timeout. Users can **Sign out of all devices** in Settings.
- Partial refunds and disputes alert an admin but do not remove access automatically; a person decides.
- Rate limiting fails *open* if the limiter database call fails, so a database blip cannot lock everyone out.
  Supabase Auth's own limits still apply.
- A third-party penetration test is still recommended before a large launch.
