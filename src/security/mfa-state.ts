import "server-only";
import { cache } from "react";
import { createClient } from "@/lib/supabase/server";
import { createServiceClient } from "@/lib/supabase/admin";
import { logEvent } from "./events";

export interface MfaState { approved: boolean; stray: boolean; invited: boolean; recoveryCodes: number }

/**
 * The signed-in user's authenticator status, read from the database (cached per request):
 *  approved  = has a verified authenticator that was set up through an invite (a factor someone created
 *              through the Auth API on their own never counts)

 *  stray     = a verified authenticator exists that was NOT set up through an invite (someone enrolled it straight
 *              through the Auth API). The JWT cannot say which factor a session used, so such an account fails closed
 *              until the stray factor is removed and every session is ended (see removeStrayFactors).
 *  invited   = an admin (or a recovery code) currently allows them to set one up
 */
export const getMfaState = cache(async (): Promise<MfaState> => {
  const supabase = await createClient();
  const { data } = await supabase.rpc("my_mfa_state");
  const s = (data ?? {}) as { approved?: boolean; stray?: boolean; invited?: boolean; recovery_codes?: number };
  return { approved: s.approved === true, stray: s.stray === true, invited: s.invited === true, recoveryCodes: Number(s.recovery_codes ?? 0) };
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

/**
 * A verified factor nobody approved: remove it, end every session of the account (including the intruder's) and
 * alert. The rightful owner signs in again with their approved authenticator; the intruder cannot.
 */
export async function removeStrayFactors(userId: string): Promise<void> {
  const service = createServiceClient();
  const { data } = await service.from("mfa_approved_factors").select("factor_id").eq("user_id", userId);
  const approved = new Set((data ?? []).map((a) => a.factor_id as string));
  const { data: factors } = await service.auth.admin.mfa.listFactors({ userId });
  let removed = 0;
  for (const f of factors?.factors ?? []) {
    if (!approved.has(f.id) && (await service.auth.admin.mfa.deleteFactor({ id: f.id, userId })).error == null) removed++;
  }
  await (await createClient()).auth.signOut({ scope: "global" });
  await logEvent("mfa.unapproved_factor", { userId, detail: `${removed} unapproved authenticator(s) removed, all sessions ended` });
}
