"use server";

import { redirect } from "next/navigation";
import { requireViewer } from "@/lib/auth";
import { createClient } from "@/lib/supabase/server";
import { cleanCode, TOTP_PATTERN } from "@/security/mfa";
import { clearRateLimit, rateLimit } from "@/security/rate-limit";
import { logEvent } from "@/security/events";
import type { AuthState } from "../actions";

const safeNext = (v: FormDataEntryValue | null) => {
  const n = typeof v === "string" ? v : "";
  return n.startsWith("/") && !n.startsWith("//") && !n.includes("\\") ? n : "/admin";
};

export type EnrolState = { error?: string; factorId?: string; qr?: string; secret?: string };

/** First-time setup: creates a TOTP factor and returns the QR code to scan. Nothing is trusted until a code is verified. */
export async function startEnrol(): Promise<EnrolState> {
  const { user, aal } = await requireViewer("/mfa");
  const supabase = await createClient();
  const { data: list } = await supabase.auth.mfa.listFactors();
  // Adding a second authenticator while one already works needs a verified session first.
  if ((list?.totp ?? []).length > 0 && aal !== "aal2") return { error: "Enter your current authenticator code first." };
  // Remove abandoned, never-verified setups so they do not pile up.
  for (const f of list?.all ?? []) {
    if (f.factor_type === "totp" && f.status === "unverified") await supabase.auth.mfa.unenroll({ factorId: f.id });
  }
  const { data, error } = await supabase.auth.mfa.enroll({ factorType: "totp", issuer: "V4", friendlyName: `V4 ${Date.now().toString(36)}` });
  if (error || !data) return { error: "Could not start setup. Please try again." };
  await logEvent("mfa.enrol_started", { userId: user.id });
  return { factorId: data.id, qr: data.totp.qr_code, secret: data.totp.secret };
}

/** Verifies a 6-digit code for both enrolment ("enrol") and normal sign-in ("login"), then upgrades the session to aal2. */
export async function verifyMfa(_: AuthState, form: FormData): Promise<AuthState> {
  const { user } = await requireViewer("/mfa");
  const factorId = String(form.get("factor_id") ?? "");
  const mode = form.get("mode") === "enrol" ? "enrol" : "login";
  const code = cleanCode(form.get("code"));

  // 10 guesses per 15 minutes per account (a 6-digit code has only a million combinations).
  if (!(await rateLimit({ scope: "mfa", subject: user.id, limit: 10, windowSec: 900 }))) {
    await logEvent("mfa.rate_limited", { userId: user.id });
    return { error: "Too many incorrect codes. Please wait 15 minutes and try again." };
  }
  if (!factorId || !TOTP_PATTERN.test(code)) return { error: "Enter the 6-digit code from your authenticator app." };

  const supabase = await createClient();
  const { error } = await supabase.auth.mfa.challengeAndVerify({ factorId, code });
  if (error) {
    await logEvent(mode === "enrol" ? "mfa.enrol_failure" : "mfa.failure", { userId: user.id });
    return { error: "That code is not correct. Check the time on your phone and try again." };
  }
  await clearRateLimit("mfa", user.id);
  await logEvent(mode === "enrol" ? "mfa.enrolled" : "mfa.success", { userId: user.id });
  redirect(safeNext(form.get("next")));
}
