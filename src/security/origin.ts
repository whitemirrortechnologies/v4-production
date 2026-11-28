// Server Actions are already protected by Next.js (it compares the Origin header with the host). Any custom
// cookie-authenticated route handler that changes data must do the same check; use this helper.
export function sameOrigin(req: Request): boolean {
  const origin = req.headers.get("origin");
  if (!origin) return false;
  const site = process.env.NEXT_PUBLIC_SITE_URL;
  try {
    const allowed = site ? new URL(site).origin : new URL(req.url).origin;
    return new URL(origin).origin === allowed;
  } catch {
    return false;
  }
}
