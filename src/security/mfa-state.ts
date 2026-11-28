import "server-only";
import { cache } from "react";
import { createClient } from "@/lib/supabase/server";
import { createServiceClient } from "@/lib/supabase/admin";

export interface MfaState { approved: boolean; invited: boolean; recoveryCodes: number }

/**
 * The signed-in user's authenticator status, read from the database (cached per request):
 *  approved  = has a verified authenticator that was set up through an invite (a factor someone created
 *              through the Auth API on their own never counts)
 *  invited   = an admin (or a recovery code) currently allows them to set one up
 */
export const getMfaState = cache(async (): Promise<MfaState> => {
  const supabase = await createClient();
  const { data } = await supabase.rpc("my_mfa_state");
  const s = (data ?? {}) as { approved?: boolean; invited?: boolean; recovery_codes?: number };
  return { approved: s.approved === true, invited: s.invited === true, recoveryCodes: Number(s.recovery_codes ?? 0) };
});

/** The user's approved, verified authenticators (server only). */
export async function approvedFactorIds(userId: string): Promise<string[]> {
  const service = createServiceClient();
  const { data: approved } = await service.from("mfa_approved_factors").select("factor_id").eq("user_id", userId);
  if (!approved?.length) return [];
  const { data: factors } = await service.auth.admin.mfa.listFactors({ userId });
  const verified = new Set((factors?.factors ?? []).filter((f) => f.status === "verified").map((f) => f.id));
  return approved.map((a) => a.factor_id as string).filter((id) => verified.has(id));
}

/** Opens (or renews) a window in which this user may set up an authenticator. */
export async function openEnrolInvite(userId: string, hours: number, createdBy: string | null, reason: string): Promise<void> {
  const { error } = await createServiceClient().from("mfa_enrol_invites").upsert({
    user_id: userId, expires_at: new Date(Date.now() + hours * 3_600_000).toISOString(), created_by: createdBy, reason,
  });
  if (error) throw error;
}

/** Removes every authenticator of a user and forgets which were approved. */
export async function clearUserFactors(userId: string): Promise<string | null> {
  const service = createServiceClient();
  const { data, error } = await service.auth.admin.mfa.listFactors({ userId });
  if (error) return error.message;
  for (const f of data?.factors ?? []) {
    const r = await service.auth.admin.mfa.deleteFactor({ id: f.id, userId });
    if (r.error) return r.error.message;
  }
  const del = await service.from("mfa_approved_factors").delete().eq("user_id", userId);
  return del.error?.message ?? null;
}
