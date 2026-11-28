import "server-only";
import { createServiceClient } from "@/lib/supabase/admin";
import { keyedHash } from "./hash";
import { clientIp } from "./ip";

// Shared (database-backed) rate limiting, so every server instance sees the same counters.
// Keys are keyed hashes of `scope:subject`: raw emails and IPs are never stored.
// If the limiter itself is unreachable it fails OPEN by default (and logs): a database blip must not lock
// every student out. Limits on guessable secrets (authenticator and recovery codes, resets) set failClosed. Supabase Auth still applies its own limits to sign-in and email sending.

export interface Limit {
  scope: string;
  /** Raw email, user id or IP. Stored only as a keyed hash. */
  subject: string;
  limit: number;
  windowSec: number;
  /** Refuse (instead of allow) when the limiter itself is unreachable. Use for guessable secrets: codes, resets, payments. */
  failClosed?: boolean;
}

const keyOf = (scope: string, subject: string) => keyedHash(`${scope}:${subject.toLowerCase()}`);

/** Counts one attempt. Returns true while the subject is still within its limit. */
export async function rateLimit(l: Limit): Promise<boolean> {
  try {
    const { data, error } = await createServiceClient().rpc("consume_rate_limit", {
      p_key: keyOf(l.scope, l.subject), p_limit: l.limit, p_window_seconds: l.windowSec,
    });
    if (error) throw error;
    return data === true;
  } catch (e) {
    console.error(`[security] rate limiter unavailable (${l.scope}):`, (e as Error).message);
    return !l.failClosed;
  }
}

/** Forgets a subject's counter (for example after a successful sign-in). */
export async function clearRateLimit(scope: string, subject: string): Promise<void> {
  try {
    await createServiceClient().rpc("clear_rate_limit", { p_key: keyOf(scope, subject) });
  } catch {
    // best effort
  }
}

/** Per-IP limit. Quietly allows the request when the IP cannot be trusted (see clientIp). */
export async function ipRateLimit(scope: string, limit: number, windowSec: number, failClosed = false): Promise<boolean> {
  const ip = await clientIp();
  return ip ? rateLimit({ scope, subject: ip, limit, windowSec, failClosed }) : true;
}

export const TOO_MANY = "Too many attempts. Please wait a few minutes and try again.";
