"use server";

import { redirect } from "next/navigation";
import { requireRole, requireViewer } from "@/lib/auth";
import { createClient } from "@/lib/supabase/server";
import { createServiceClient } from "@/lib/supabase/admin";
import { cleanCode, TOTP_PATTERN } from "@/security/mfa";
import { safePath } from "@/security/redirect";
import { approvedFactorIds, clearUserFactors, getMfaState, openEnrolInvite } from "@/security/mfa-state";
import { consumeRecoveryCode, issueRecoveryCodes, normalizeRecoveryCode } from "@/security/recovery";
import { clearRateLimit, ipRateLimit, rateLimit } from "@/security/rate-limit";
import { auditAction, logEvent } from "@/security/events";
import { sendEmail } from "@/security/alerts";

const safeNext = (v: FormDataEntryValue | null) => safePath(v, "/admin");

export type EnrolState = { error?: string; factorId?: string; qr?: string; secret?: string };
export type MfaState = { error?: string; codes?: string[]; next?: string } | null;

/**
 * First-time setup. Allowed only while an admin (or a recovery code) has opened an enrolment window for this
 * account: the browser can also talk to Supabase Auth directly, so a factor created outside this flow is never
 * approved and never counts (see public.mfa_approved_factors).
 */
export async function startEnrol(): Promise<EnrolState> {
  const { user, aal } = await requireViewer("/mfa");
  const state = await getMfaState();
  if (!state.approved && !state.invited) return { error: "An administrator must allow two-step setup for your account first." };
  if (!(await rateLimit({ scope: "mfa-enrol", subject: user.id, limit: 6, windowSec: 3600, failClosed: true }))) {
    return { error: "Too many attempts. Please wait an hour and try again." };
  }
  const supabase = await createClient();
  const { data: list } = await supabase.auth.mfa.listFactors();
  if (state.approved) {
    // Adding another authenticator while one already works needs a verified session first.
    if (aal !== "aal2") return { error: "Enter your current authenticator code first." };
    for (const f of list?.all ?? []) {
      if (f.factor_type === "totp" && f.status === "unverified") await supabase.auth.mfa.unenroll({ factorId: f.id });
    }
  } else {
    // Invited setup starts from a clean slate: anything that exists was not set up through an invite.
    if ((list?.all ?? []).length > 0) await logEvent("mfa.unapproved_factor", { userId: user.id, detail: `${list?.all.length} removed before invited setup` });
    const failed = await clearUserFactors(user.id);
    if (failed) return { error: "Could not start setup. Please try again." };
  }
  const { data, error } = await supabase.auth.mfa.enroll({ factorType: "totp", issuer: "V4", friendlyName: `V4 ${Date.now().toString(36)}` });
  if (error || !data) return { error: "Could not start setup. Please try again." };
  await logEvent("mfa.enrol_started", { userId: user.id });
  return { factorId: data.id, qr: data.totp.qr_code, secret: data.totp.secret };
}

/** Verifies a 6-digit code for enrolment ("enrol") or sign-in ("login"), upgrading the session to aal2. */
export async function verifyMfa(_: MfaState, form: FormData): Promise<MfaState> {
  const { user, aal } = await requireViewer("/mfa");
  const factorId = String(form.get("factor_id") ?? "");
  const mode = form.get("mode") === "enrol" ? "enrol" : "login";
  const code = cleanCode(form.get("code"));
  const next = safeNext(form.get("next"));

  // 10 guesses per 15 minutes per account (a 6-digit code has only a million combinations); refuse if the limiter is down.
  if (!(await rateLimit({ scope: "mfa", subject: user.id, limit: 10, windowSec: 900, failClosed: true })) || !(await ipRateLimit("mfa-ip", 60, 900))) {
    await logEvent("mfa.rate_limited", { userId: user.id });
    return { error: "Too many incorrect codes. Please wait 15 minutes and try again." };
  }
  if (!factorId || !TOTP_PATTERN.test(code)) return { error: "Enter the 6-digit code from your authenticator app." };

  const state = await getMfaState();
  if (mode === "login") {
    if (!(await approvedFactorIds(user.id)).includes(factorId)) {
      await logEvent("mfa.unapproved_factor", { userId: user.id, detail: "sign-in attempted with an unapproved factor" });
      return { error: "This authenticator is not recognised. Ask an administrator to reset your two-step sign-in." };
    }
  } else {
    // Enrolling needs an open invite (first authenticator) or an already-verified aal2 session (adding another one).
    // "approved" alone is NOT enough: a password-only session must never be able to add a second authenticator.
    const allowed = (state.invited && !state.approved) || (state.approved && aal === "aal2");
    if (!allowed) return { error: "An administrator must allow two-step setup for your account first." };
  }

  const supabase = await createClient();
  const { error } = await supabase.auth.mfa.challengeAndVerify({ factorId, code });
  if (error) {
    await logEvent(mode === "enrol" ? "mfa.enrol_failure" : "mfa.failure", { userId: user.id });
    return { error: "That code is not correct. Check the time on your phone and try again." };
  }
  await clearRateLimit("mfa", user.id);

  if (mode === "enrol") {
    const service = createServiceClient();
    // The factor just proved itself inside an invited window: approve it, use up the invite, hand out recovery codes.
    const approve = await service.from("mfa_approved_factors").upsert({ factor_id: factorId, user_id: user.id });
    if (approve.error) {
      await supabase.auth.mfa.unenroll({ factorId });
      return { error: "Could not finish setup. Please try again." };
    }
    await service.from("mfa_enrol_invites").delete().eq("user_id", user.id);
    let codes: string[];
    try {
      codes = await issueRecoveryCodes(user.id);
    } catch {
      codes = [];
    }
    await logEvent("mfa.enrolled", { userId: user.id });
    // Tell the account owner (best effort): if this was not them, they hear about it immediately.
    if (user.email) void sendEmail(user.email, "A two-step sign-in authenticator was added to your account", `An authenticator app was just set up for your ${process.env.NEXT_PUBLIC_SITE_NAME ?? "V4"} account. If this was not you, contact an administrator immediately.`).catch(() => {});
    return { codes, next };
  }
  await logEvent("mfa.success", { userId: user.id });
  redirect(next);
}

/**
 * Lost phone, but you kept your recovery codes: a valid one removes the old authenticator, signs out every other
 * device and opens a one-hour window to set up a new one. Strictly rate-limited, logged and alerted.
 */
export async function redeemRecoveryCode(_: MfaState, form: FormData): Promise<MfaState> {
  const { user } = await requireViewer("/mfa");
  const next = safeNext(form.get("next"));
  if (!(await rateLimit({ scope: "mfa-recovery", subject: user.id, limit: 5, windowSec: 900, failClosed: true })) || !(await ipRateLimit("mfa-recovery-ip", 20, 900))) {
    await logEvent("mfa.rate_limited", { userId: user.id, detail: "recovery code" });
    return { error: "Too many attempts. Please wait 15 minutes and try again." };
  }
  const code = normalizeRecoveryCode(form.get("code"));
  if (!code || !(await consumeRecoveryCode(user.id, code))) {
    await logEvent("mfa.recovery_failed", { userId: user.id });
    return { error: "That recovery code is not valid or was already used." };
  }
  await logEvent("mfa.recovery_used", { userId: user.id });
  await auditAction(user.id, "mfa.recovery_used", "profile", user.id);
  const failed = await clearUserFactors(user.id);
  if (failed) return { error: "Could not reset your authenticator. Ask an administrator to reset it." };
  await openEnrolInvite(user.id, 1, null, "recovery code");
  await (await createClient()).auth.signOut({ scope: "others" });
  await clearRateLimit("mfa-recovery", user.id);
  redirect(`/mfa?next=${encodeURIComponent(next)}`);
}

/** Replaces the unused recovery codes with a new set (needs a fully signed-in staff session). */
export async function regenerateRecoveryCodes(): Promise<MfaState> {
  const { user } = await requireRole(["faculty", "admin"], "/mfa/recovery");
  if (!(await rateLimit({ scope: "mfa-codes", subject: user.id, limit: 5, windowSec: 3600, failClosed: true }))) return { error: "Too many attempts. Please wait an hour." };
  try {
    const codes = await issueRecoveryCodes(user.id);
    await logEvent("mfa.recovery_regenerated", { userId: user.id });
    return { codes, next: "/admin" };
  } catch {
    return { error: "Could not create recovery codes. Please try again." };
  }
}
