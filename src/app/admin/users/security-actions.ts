"use server";

import { requireAdmin } from "@/lib/auth";
import { createServiceClient } from "@/lib/supabase/admin";
import { dbMessage, refresh } from "@/lib/action";
import type { Result } from "@/lib/result";
import { auditAction, logEvent } from "@/security/events";

/**
 * Lost-phone recovery: an admin removes a staff member's authenticator so they can enrol a new one at next sign-in.
 * Admins cannot reset their own (ask another admin), so one account can never both lose and restore its own second step.
 */
export async function resetUserMfa(f: FormData): Promise<Result> {
  const { user: me } = await requireAdmin("/admin/users");
  const id = String(f.get("id") ?? "").trim();
  if (!/^[0-9a-f-]{36}$/i.test(id)) return { error: "Invalid user." };
  if (id === me.id) return { error: "Ask another admin to reset your two-step sign-in." };
  const service = createServiceClient();
  const { data, error } = await service.auth.admin.mfa.listFactors({ userId: id });
  if (error) return { error: dbMessage(error) };
  for (const factor of data?.factors ?? []) {
    const r = await service.auth.admin.mfa.deleteFactor({ id: factor.id, userId: id });
    if (r.error) return { error: dbMessage(r.error) };
  }
  await auditAction(me.id, "user.mfa_reset", "profile", id);
  await logEvent("mfa.reset", { userId: id, detail: `by ${me.id}` });
  refresh("/admin/users");
  return { ok: "Two-step sign-in reset. They will set it up again at next sign-in." };
}
