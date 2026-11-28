# V4 security

Everything added by the security hardening, in one place. The security code is kept separate from the
rest of the app so it is easy to review:

| What | Where |
|---|---|
| Security code (CSP, rate limits, password policy, two-step helpers, Razorpay, alerts, event log) | [`src/security/`](../src/security) |
| Database changes (rate limits, event log, payment locks, staff two-step lock) | [`supabase/migrations/20261128000000_security.sql`](../supabase/migrations/20261128000000_security.sql) |
| Database tests for the above | [`supabase/tests/security.sql`](../supabase/tests/security.sql) (run by `npm run db:test`) |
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
- Lost phone: another admin uses **Admin → Users → Reset two-step sign-in**. An admin cannot reset their own.
- No malware scanning of uploads (only file type and size limits). Add a scanner on the storage bucket if needed.
- Rate limiting fails *open* if the limiter database call fails, so a database blip cannot lock everyone out.
  Supabase Auth's own limits still apply.
- A third-party penetration test is still recommended before a large launch.
