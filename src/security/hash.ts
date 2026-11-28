import "server-only";
import { createHmac } from "node:crypto";

let warned = false;

/**
 * Key for hashing emails/IPs in logs and rate-limit keys, so the stored values cannot be reversed.
 * Order: SECURITY_HASH_SECRET -> derived from the service-role key (a server secret that is always set
 * in production) -> a fixed development value.
 */
function hashKey(): string {
  const own = process.env.SECURITY_HASH_SECRET;
  if (own && own.length >= 32) return own;
  const service = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (service) {
    if (process.env.NODE_ENV === "production" && !warned) {
      warned = true;
      console.warn("[security] SECURITY_HASH_SECRET is not set (32+ chars). Deriving the hashing key from the service-role key; set SECURITY_HASH_SECRET so rotating one does not change the other.");
    }
    return createHmac("sha256", "v4:hash").update(service).digest("hex");
  }
  return "v4-development-hash-key";
}

/** Keyed, truncated hash. Stable for the same input, not reversible. */
export function keyedHash(value: string): string {
  return createHmac("sha256", hashKey()).update(value).digest("hex").slice(0, 32);
}
