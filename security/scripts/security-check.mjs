// Black-box security checks against a running V4 server.
//   npm run build && npm start      then in another terminal:
//   npm run security:check                              (default http://localhost:3000)
//   V4_CHECK_URL=https://your-site npm run security:check
// Exits non-zero if any check fails, so it can run in CI after a deploy.
const base = (process.env.V4_CHECK_URL || "http://localhost:3000").replace(/\/+$/, "");
const isHttps = base.startsWith("https://");
let failed = 0;

function check(name, ok, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : detail ? `  -> ${detail}` : ""}`);
  if (!ok) failed++;
}
const get = (p, init = {}) => fetch(base + p, { redirect: "manual", ...init });

const home = await get("/login");
const h = (k) => home.headers.get(k) ?? "";
const csp = h("content-security-policy");
const scriptSrc = (csp.split(";").find((d) => d.trim().startsWith("script-src")) ?? "").trim();
const html = await home.text();
const nonce = /'nonce-([A-Za-z0-9+/=]+)'/.exec(scriptSrc)?.[1];

check("Page loads", home.status === 200, `status ${home.status}`);
check("CSP present", csp.includes("default-src 'self'"));
check("CSP script-src uses a nonce", Boolean(nonce), scriptSrc);
check("CSP script-src has no 'unsafe-inline'", !scriptSrc.includes("'unsafe-inline'"), scriptSrc);
check("Page scripts carry this request's nonce", Boolean(nonce) && html.includes(`nonce="${nonce}"`), "inline scripts would be blocked");
check("CSP blocks framing (frame-ancestors 'none')", csp.includes("frame-ancestors 'none'"));
check("CSP object-src 'none'", csp.includes("object-src 'none'"));
check("CSP allows Razorpay checkout only for scripts and frames", scriptSrc.includes("https://checkout.razorpay.com") && csp.includes("frame-src https://api.razorpay.com https://checkout.razorpay.com"));
check("Nonce differs per request", (await get("/login")).headers.get("content-security-policy") !== csp);
check("X-Content-Type-Options: nosniff", h("x-content-type-options") === "nosniff");
check("X-Frame-Options: DENY", h("x-frame-options") === "DENY");
check("Referrer-Policy set", h("referrer-policy") !== "");
check("Permissions-Policy set", h("permissions-policy").includes("camera=()"));
check("Strict-Transport-Security set", h("strict-transport-security").includes("max-age="));
check("Cross-Origin-Opener-Policy set", h("cross-origin-opener-policy") !== "");
check("No X-Powered-By header", !home.headers.has("x-powered-by"));
if (isHttps) check("CSP upgrades insecure requests", csp.includes("upgrade-insecure-requests"));

for (const p of ["/app", "/app/settings", "/admin", "/admin/security", "/admin/users", "/mfa"]) {
  const r = await get(p);
  const loc = r.headers.get("location") ?? "";
  check(`${p} needs sign-in`, r.status >= 300 && r.status < 400 && loc.includes("/login"), `status ${r.status} -> ${loc}`);
}

const hook = await get("/api/payments/razorpay", { method: "POST", body: '{"event":"payment.captured"}' });
check("Payment webhook rejects unsigned requests", hook.status === 400, `status ${hook.status}`);
const hook2 = await get("/api/payments/razorpay", { method: "POST", headers: { "x-razorpay-signature": "deadbeef" }, body: '{"event":"payment.captured"}' });
check("Payment webhook rejects a wrong signature", hook2.status === 400, `status ${hook2.status}`);

for (const p of ["/.env", "/.env.local", "/.git/config", "/package.json", "/supabase/migrations/20261128000000_security.sql", "/src/proxy.ts"]) {
  const r = await get(p);
  const body = r.status === 200 ? (await r.text()).slice(0, 400) : "";
  check(`${p} is not served`, r.status !== 200 || (/<html/i.test(body) && !/SUPABASE_SERVICE_ROLE|service_role|RAZORPAY_KEY_SECRET/.test(body)), `status ${r.status}`);
}

check("Login page leaks no secrets", !/service_role|RAZORPAY_KEY_SECRET|SECURITY_HASH_SECRET|sb_secret_/.test(html));

// ---- part 2 ----
check("CSP reports violations to /api/csp-report", csp.includes("report-uri /api/csp-report"));
const rep = await get("/api/csp-report", { method: "POST", headers: { "content-type": "application/csp-report" }, body: "not json at all" });
check("CSP report endpoint accepts garbage quietly (204)", rep.status === 204, `status ${rep.status}`);
const repGet = await get("/api/csp-report");
check("CSP report endpoint is POST-only", repGet.status === 405, `status ${repGet.status}`);
const hook3 = await get("/api/payments/razorpay", { method: "POST", body: '{"event":"payment.captured"}' });
check("Payment webhook rejects a missing signature", hook3.status === 400, `status ${hook3.status}`);
const hook4 = await get("/api/payments/razorpay", { method: "POST", headers: { "x-razorpay-signature": "00" }, body: "x".repeat(150_000) });
check("Payment webhook rejects an oversized body", hook4.status === 400, `status ${hook4.status}`);
const hook5 = await get("/api/payments/razorpay");
check("Payment webhook is POST-only", hook5.status === 405, `status ${hook5.status}`);
for (const p of ["/mfa", "/mfa/recovery", "/admin", "/admin/security", "/admin/users", "/app", "/app/settings", "/checkout/pay/00000000-0000-0000-0000-000000000000"]) {
  const r = await get(p);
  const to = r.headers.get("location") ?? "";
  check(`${p} sends signed-out visitors to /login`, [301, 302, 303, 307, 308].includes(r.status) && to.includes("/login"), `status ${r.status} -> ${to}`);
}

console.log(failed ? `\n${failed} check(s) FAILED` : "\nAll security checks passed");
process.exit(failed ? 1 : 0);
