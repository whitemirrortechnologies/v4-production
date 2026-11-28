import { NextResponse } from "next/server";
import { ipRateLimit, rateLimit } from "@/security/rate-limit";
import { logEvent } from "@/security/events";

// Browsers post a report here when the Content-Security-Policy blocks something. Anyone can post to it, so it is
// small, strictly rate-limited per IP (fails closed), and records only short, cleaned fields.
export async function POST(req: Request) {
  const done = new NextResponse(null, { status: 204 });
  const length = Number(req.headers.get("content-length") ?? NaN);
  if (!Number.isFinite(length) || length > 8_000) return done; // chunked or oversized bodies are ignored
  if (!(await ipRateLimit("csp-report", 20, 600, true)) || !(await rateLimit({ scope: "csp-report-all", subject: "all", limit: 60, windowSec: 600, failClosed: true }))) return done;
  let r: Record<string, unknown> = {};
  try {
    const body = JSON.parse((await req.text()).slice(0, 8_000));
    r = (body["csp-report"] ?? body) as Record<string, unknown>;
  } catch {
    return done;
  }
  const clean = (v: unknown) => String(v ?? "").replace(/[^\x20-\x7e]/g, "").slice(0, 80);
  await logEvent("csp.violation", { detail: `${clean(r["violated-directive"] ?? r["effectiveDirective"])} blocked ${clean(r["blocked-uri"] ?? r["blockedURL"])} on ${clean(r["document-uri"] ?? r["documentURL"])}` });
  return done;
}
