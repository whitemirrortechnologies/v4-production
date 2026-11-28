import "server-only";
import { headers } from "next/headers";

/** Collapses IPv6 to its /64 so rotating addresses inside one subnet cannot dodge limits. */
export function normalizeIp(ip: string): string {
  const v = ip.trim().replace(/^\[|\]$/g, "").replace(/^::ffff:/i, "");
  if (!v.includes(":")) return v;
  const [head, tail = ""] = v.split("::");
  const h = head ? head.split(":") : [];
  const t = tail ? tail.split(":") : [];
  const full = [...h, ...Array(Math.max(0, 8 - h.length - t.length)).fill("0"), ...t];
  return `${full.slice(0, 4).map((g) => g.toLowerCase().replace(/^0+(?=.)/, "")).join(":")}::/64`;
}

/**
 * The caller's IP, or null when it cannot be trusted. Forwarding headers are client-controlled unless a
 * proxy we run overwrites them, so they are used only on Vercel (which sets the client IP as the first
 * hop) or when V4_TRUST_PROXY=1 (the last hop is the one our own proxy appended). Otherwise IP-based
 * limits are skipped and per-account limits carry the load, instead of letting a forged header dodge
 * or poison them.
 */
export async function clientIp(): Promise<string | null> {
  const h = await headers();
  const xff = h.get("x-forwarded-for");
  if (!xff) return null;
  if (process.env.VERCEL) return normalizeIp(xff.split(",")[0]);
  if (process.env.V4_TRUST_PROXY === "1") return normalizeIp(xff.split(",").pop() ?? "");
  return null;
}
