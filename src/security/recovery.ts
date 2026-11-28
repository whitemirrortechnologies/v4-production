import "server-only";
import { createServiceClient } from "@/lib/supabase/admin";
import { keyedHash } from "./hash";
import { COUNT, newCode, normalizeRecoveryCode } from "./recovery-format";

export { normalizeRecoveryCode };

// Recovery codes: ten one-time codes shown once when a staff member sets up their authenticator.
// A code lets someone who lost their phone (and still knows their password) remove the old authenticator
// and set up a new one, without waiting for another admin. Codes are random (50 bits each), stored only as
// keyed hashes, single-use, and every use is logged and alerted.

const hashOf = (userId: string, code: string) => keyedHash(`recovery:${userId}:${code}`);

/** Replaces any unused codes with a fresh set and returns the plain codes. This is the only time they exist in readable form. */
export async function issueRecoveryCodes(userId: string): Promise<string[]> {
  const service = createServiceClient();
  const codes = Array.from({ length: COUNT }, newCode);
  const del = await service.from("mfa_recovery_codes").delete().eq("user_id", userId).is("used_at", null);
  if (del.error) throw del.error;
  const ins = await service.from("mfa_recovery_codes").insert(codes.map((c) => ({ user_id: userId, code_hash: hashOf(userId, c) })));
  if (ins.error) throw ins.error;
  return codes;
}

/** Atomically spends a code: true only for the first caller with a valid, unused code. */
export async function consumeRecoveryCode(userId: string, code: string): Promise<boolean> {
  const { data, error } = await createServiceClient()
    .from("mfa_recovery_codes")
    .update({ used_at: new Date().toISOString() })
    .eq("user_id", userId).eq("code_hash", hashOf(userId, code)).is("used_at", null)
    .select("id");
  if (error) return false;
  return (data?.length ?? 0) === 1;
}
