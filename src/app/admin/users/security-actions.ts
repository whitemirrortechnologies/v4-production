"use server";

import { requireAdmin } from "@/lib/auth";
import { createServiceClient } from "@/lib/supabase/admin";
import { dbMessage, refresh } from "@/lib/action";
import type { Result } from "@/lib/result";
import { auditAction, logEvent } from "@/security/events";
import { clearUserFactors, openEnrolInvite } from "@/security/mfa-state";

/**
 * Lost-phone recovery: an admin removes a staff member's authenticator so they can enrol a new one at next sign-in.
 * Admins cannot reset their own (ask another admin), so one account can never both lose and restore its own second step.
 */
export async function resetUserMfa(f: FormData): Promise<Result> {
  const { user: me } = await requireAdmin("/admin/users");
  const id = String(f.get("id") ?? "").trim();
  if (!/^[0-9a-f-]{36}$/i.test(id)) return { error: "Invalid user." };
  if (id === me.id) return { error: "Ask another admin to reset your two-step sign-in." };
  const failed = await clearUserFactors(id);
  if (failed) return { error: "Could not reset two-step sign-in. Please try again." };
  await createServiceClient().from("mfa_recovery_codes").delete().eq("user_id", id);
  await openEnrolInvite(id, 8, me.id, "admin reset");
  await auditAction(me.id, "user.mfa_reset", "profile", id);
  await logEvent("mfa.reset", { userId: id, detail: `by ${me.id}` });
  refresh("/admin/users");
  return { ok: "Two-step sign-in reset. They have 8 hours to set it up again at next sign-in." };
}

/** Lets a faculty/admin account set up its first authenticator within the next 8 hours (the admin vouches for the person). */
export async function allowMfaSetup(f: FormData): Promise<Result> {
  const { user: me } = await requireAdmin("/admin/users");
  const id = String(f.get("id") ?? "").trim();
  if (!/^[0-9a-f-]{36}$/i.test(id)) return { error: "Invalid user." };
  if (id === me.id) return { error: "Ask another admin to open setup for you (or use the SQL steps in security/IMPLEMENTATION-PLAN.md)." };
  const { data: profile } = await createServiceClient().from("profiles").select("role,is_blocked").eq("id", id).maybeSingle();
  if (!profile || profile.is_blocked || !["faculty", "admin"].includes(profile.role)) return { error: "Only active faculty and admin accounts need two-step sign-in." };
  await openEnrolInvite(id, 8, me.id, "admin allowed");
  await auditAction(me.id, "user.mfa_setup_allowed", "profile", id);
  await logEvent("mfa.setup_allowed", { userId: id, detail: `by ${me.id}` });
  refresh("/admin/users");
  return { ok: "They can set up an authenticator at their next sign-in (within 8 hours). Ask them to do it now." };
}
