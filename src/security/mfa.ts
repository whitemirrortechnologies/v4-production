import type { Role } from "@/lib/types";

// Authenticator-app (TOTP) two-step sign-in for faculty and admin, using Supabase Auth's built-in MFA.
// A session that has passed the second step carries `aal2` in its JWT; password-only sessions are `aal1`.
//
//  - UI/app layer: requireRole() in src/lib/auth.ts sends staff without aal2 to /mfa.
//  - Database layer: set security_settings.require_staff_mfa = true (see supabase/migrations/..._security.sql)
//    and RLS treats aal1 staff sessions as students. Turn that on after every staff member has enrolled.

/**
 * Whether this role must pass the second step. Always on in production (set V4_REQUIRE_STAFF_MFA=0 to
 * switch it off there); in development set V4_REQUIRE_STAFF_MFA=1 to try the flow.
 */
export function staffMfaRequired(role: Role): boolean {
  if (role === "student") return false;
  const flag = process.env.V4_REQUIRE_STAFF_MFA;
  return process.env.NODE_ENV === "production" ? flag !== "0" : flag === "1";
}

export const TOTP_PATTERN = /^\d{6}$/;
export const cleanCode = (v: FormDataEntryValue | null) => String(v ?? "").replace(/\s+/g, "");
