// Per-request Content-Security-Policy with a nonce (see src/proxy.ts).
//
// Scripts run only if they carry this request's nonce ('strict-dynamic' then lets those scripts
// load their own chunks), so an injected inline <script> cannot execute. Styles keep
// 'unsafe-inline' because React inline style attributes cannot carry a nonce.

function supabaseOrigin(): string {
  try {
    return new URL(process.env.NEXT_PUBLIC_SUPABASE_URL ?? "").origin;
  } catch {
    return "https://*.supabase.co";
  }
}

export function buildCsp(nonce: string): string {
  const isDev = process.env.NODE_ENV !== "production";
  const supabase = supabaseOrigin();
  return [
    "default-src 'self'",
    `script-src 'self' 'nonce-${nonce}' 'strict-dynamic' https://checkout.razorpay.com${isDev ? " 'unsafe-eval'" : ""}`,
    "style-src 'self' 'unsafe-inline'",
    // Thumbnails, question images and avatars live in public Supabase buckets; admins may also paste https URLs.
    "img-src 'self' data: blob: https:",
    // Lecture videos are played from short-lived signed Supabase Storage URLs.
    `media-src 'self' blob: ${supabase}`,
    "font-src 'self' data:",
    // Browser -> Supabase (auth, storage uploads) and Razorpay's checkout reporting.
    `connect-src 'self' ${supabase} https://api.razorpay.com https://lumberjack.razorpay.com${isDev ? " ws: wss:" : ""}`,
    "frame-src https://api.razorpay.com https://checkout.razorpay.com",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
    "report-uri /api/csp-report",
    // Not in development: it would upgrade http://localhost assets to https.
    ...(isDev ? [] : ["upgrade-insecure-requests"]),
  ].join("; ");
}

export function newNonce(): string {
  return Buffer.from(crypto.randomUUID()).toString("base64");
}
