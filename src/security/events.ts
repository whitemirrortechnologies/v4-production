import "server-only";
import { createServiceClient } from "@/lib/supabase/admin";
import { alert } from "./alerts";
import { keyedHash } from "./hash";
import { clientIp } from "./ip";

// Security event log (sign-ins, resets, lockouts, payments) in public.security_events.
// Emails and IPs are stored only as keyed hashes. Logging never breaks the request that triggered it.

/** Events that also page a human (webhook / email). */
const CRITICAL_EVENTS = new Set([
  "mfa.rate_limited", "mfa.reset", "payment.bad_signature", "payment.webhook_rejected",
  "payment.webhook_mismatch", "payment.demo_blocked", "role.changed", "payment.dispute", "payment.partial_refund",
  "payment.webhook_failed", "mfa.recovery_used", "mfa.unapproved_factor", "mfa.enrolled", "mfa.setup_allowed", "csp.violation_burst",
]);

export async function logEvent(type: string, o: { userId?: string | null; email?: string; detail?: string } = {}): Promise<void> {
  if (CRITICAL_EVENTS.has(type)) await alert(type, `${type}${o.detail ? ` (${o.detail})` : ""}`);
  try {
    const ip = await clientIp().catch(() => null);
    const { error } = await createServiceClient().from("security_events").insert({
      type,
      user_id: o.userId ?? null,
      email_hash: o.email ? keyedHash(`email:${o.email.toLowerCase()}`) : null,
      ip_hash: ip ? keyedHash(`ip:${ip}`) : null,
      detail: o.detail?.slice(0, 300) ?? null,
    });
    if (error) throw error;
  } catch (e) {
    console.error(`[security] could not record event ${type}:`, (e as Error).message);
  }
}

/** Application-level audit entry (the database already audits role, price and free-flag changes itself). */
export async function auditAction(actorId: string | null, action: string, entityType: string, entityId?: string | null, details: Record<string, unknown> = {}): Promise<void> {
  try {
    const { error } = await createServiceClient().from("audit_log").insert({
      actor_id: actorId, action, entity_type: entityType, entity_id: entityId ?? null, details,
    });
    if (error) throw error;
  } catch (e) {
    console.error(`[security] could not write audit entry ${action}:`, (e as Error).message);
  }
}
