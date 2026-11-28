// Unit tests for the pure security logic. Run: npm run test:unit
import test from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { matchesKind } from "../../src/security/sniff.ts";
import { ALPHABET, newCode, normalizeRecoveryCode } from "../../src/security/recovery-format.ts";
import { passwordProblem } from "../../src/security/password.ts";
import { buildCsp, newNonce } from "../../src/security/csp.ts";
import { sameOrigin } from "../../src/security/origin.ts";
import { safePath } from "../../src/security/redirect.ts";

const bytes = (...n: number[]) => Uint8Array.from([...n, ...new Array(32).fill(0)]).slice(0, 32);
const text = (s: string) => Uint8Array.from([...Buffer.from(s.padEnd(32, " "))]);

test("file signatures: real files pass", () => {
  assert.ok(matchesKind(bytes(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a), "image"));
  assert.ok(matchesKind(bytes(0xff, 0xd8, 0xff, 0xe0), "image"));
  assert.ok(matchesKind(Uint8Array.from([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50, ...new Array(20).fill(0)]), "image"));
  assert.ok(matchesKind(text("%PDF-1.7"), "pdf"));
  assert.ok(matchesKind(bytes(0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70), "video"));
  assert.ok(matchesKind(bytes(0x1a, 0x45, 0xdf, 0xa3), "video"));
});

test("file signatures: disguised files are refused", () => {
  assert.equal(matchesKind(text("<!DOCTYPE html><script>alert(1)</script>"), "image"), false);
  assert.equal(matchesKind(text("<svg xmlns='http://www.w3.org/2000/svg' onload=alert(1)>"), "image"), false);
  assert.equal(matchesKind(text("<html><body>"), "pdf"), false);
  assert.equal(matchesKind(text("MZ\u0090\u0000 windows executable"), "video"), false);
  assert.equal(matchesKind(text("%PDF-1.7"), "image"), false, "a PDF is not an image");
  assert.equal(matchesKind(bytes(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a), "pdf"), false, "a PNG is not a PDF");
  assert.equal(matchesKind(new Uint8Array(0), "image"), false);
  assert.equal(matchesKind(new Uint8Array(4), "video"), false);
});

test("recovery codes: format, alphabet, uniqueness", () => {
  const seen = new Set<string>();
  for (let i = 0; i < 2000; i++) {
    const c = newCode();
    assert.match(c, /^[a-z2-9]{5}-[a-z2-9]{5}$/);
    assert.ok([...c.replace("-", "")].every((ch) => ALPHABET.includes(ch)));
    assert.equal(normalizeRecoveryCode(c), c);
    seen.add(c);
  }
  assert.equal(seen.size, 2000, "no repeats in 2000 codes");
});

test("recovery codes: tolerant input, strict validity", () => {
  assert.equal(normalizeRecoveryCode("ABCDE-FGHJK"), "abcde-fghjk");
  assert.equal(normalizeRecoveryCode("  abcde fghjk "), "abcde-fghjk");
  assert.equal(normalizeRecoveryCode("abcdefghjk"), "abcde-fghjk");
  for (const bad of ["", "abcde-fghj", "abcde-fghjkl", "abcde-fghj0", "abcde-fghjo", "abcde-fghj1", "abcde-fghji", "abcde-fghjl", "../../etc/pw", "abcde-fghj'; --", null]) {
    assert.equal(normalizeRecoveryCode(bad as never), null, `rejects ${String(bad)}`);
  }
});

test("password policy", () => {
  assert.ok(passwordProblem("short"));
  assert.ok(passwordProblem("a".repeat(129)));
  assert.ok(passwordProblem("password1234"), "common");
  assert.ok(passwordProblem("aaaaaaaaaaaaaa"), "one repeated character");
  assert.ok(passwordProblem("abababababababab"), "too few distinct characters");
  assert.ok(passwordProblem("xx-priya.sharma-xx", { email: "priya.sharma@example.com" }), "contains email name");
  assert.ok(passwordProblem("my-Rahul-secret-9", { name: "Rahul Verma" }), "contains first name");
  assert.equal(passwordProblem("correct horse battery staple"), null);
  assert.equal(passwordProblem("T7#vq9!Lm2$pXw4", { email: "a@b.co", name: "Sam" }), null);
});

test("CSP", () => {
  process.env.NEXT_PUBLIC_SUPABASE_URL = "https://abc.supabase.co";
  const n1 = newNonce(), n2 = newNonce();
  assert.notEqual(n1, n2);
  const csp = buildCsp(n1);
  const script = csp.split("; ").find((d) => d.startsWith("script-src"))!;
  assert.ok(script.includes(`'nonce-${n1}'`));
  assert.ok(!script.includes("'unsafe-inline'"));
  assert.ok(!script.includes("'unsafe-eval'") || process.env.NODE_ENV !== "production");
  for (const must of ["default-src 'self'", "object-src 'none'", "base-uri 'self'", "form-action 'self'", "frame-ancestors 'none'", "report-uri /api/csp-report"]) assert.ok(csp.includes(must), must);
  assert.ok(csp.includes("https://abc.supabase.co"));
});

test("sameOrigin", () => {
  process.env.NEXT_PUBLIC_SITE_URL = "https://v4.example.com";
  const req = (origin?: string) => new Request("https://v4.example.com/x", { method: "POST", headers: origin ? { origin } : {} });
  assert.equal(sameOrigin(req("https://v4.example.com")), true);
  assert.equal(sameOrigin(req("https://evil.example.com")), false);
  assert.equal(sameOrigin(req("https://v4.example.com.evil.com")), false);
  assert.equal(sameOrigin(req("null")), false);
  assert.equal(sameOrigin(req()), false, "missing Origin is refused");
});

test("Razorpay signatures", async () => {
  process.env.RAZORPAY_KEY_SECRET = "key_secret_for_tests";
  process.env.RAZORPAY_WEBHOOK_SECRET = "webhook_secret_for_tests";
  const { verifyCheckoutSignature, verifyWebhookSignature, demoPaymentsAllowed } = await import("../../src/security/payments.ts");
  const good = createHmac("sha256", "key_secret_for_tests").update("order_A1B2C3D4E5|pay_A1B2C3D4E5").digest("hex");
  assert.equal(verifyCheckoutSignature("order_A1B2C3D4E5", "pay_A1B2C3D4E5", good), true);
  assert.equal(verifyCheckoutSignature("order_A1B2C3D4E5", "pay_OTHER00000", good), false, "signature is bound to the payment id");
  assert.equal(verifyCheckoutSignature("order_OTHER00000", "pay_A1B2C3D4E5", good), false, "and to the order id");
  assert.equal(verifyCheckoutSignature("order_A1B2C3D4E5", "pay_A1B2C3D4E5", good.slice(0, -1) + (good.endsWith("0") ? "1" : "0")), false);
  assert.equal(verifyCheckoutSignature("order_A1B2C3D4E5", "pay_A1B2C3D4E5", ""), false);
  assert.equal(verifyCheckoutSignature("order_A1B2C3D4E5", "pay_A1B2C3D4E5", "zz"), false);
  const body = '{"event":"payment.captured"}';
  const hook = createHmac("sha256", "webhook_secret_for_tests").update(body).digest("hex");
  assert.equal(verifyWebhookSignature(body, hook), true);
  assert.equal(verifyWebhookSignature(body + " ", hook), false, "any change to the body breaks it");
  assert.equal(verifyWebhookSignature(body, createHmac("sha256", "key_secret_for_tests").update(body).digest("hex")), false, "the key secret is not the webhook secret");
  delete process.env.RAZORPAY_WEBHOOK_SECRET;
  assert.equal(verifyWebhookSignature(body, hook), false, "no webhook secret configured means nothing verifies");
  // demo gateway: never when Razorpay is configured, never in production unless explicitly allowed
  process.env.RAZORPAY_KEY_ID = "rzp_test_x";
  assert.equal(demoPaymentsAllowed(), false);
  delete process.env.RAZORPAY_KEY_ID;
  (process.env as Record<string, string>).NODE_ENV = "production";
  delete process.env.V4_ALLOW_DEMO_PAYMENTS;
  assert.equal(demoPaymentsAllowed(), false);
  process.env.V4_ALLOW_DEMO_PAYMENTS = "1";
  assert.equal(demoPaymentsAllowed(), true);
});

test("safePath: only same-site paths", () => {
  assert.equal(safePath("/app/courses?x=1#top", "/fallback"), "/app/courses?x=1#top");
  assert.equal(safePath("/", "/fallback"), "/");
  for (const bad of ["//evil.com", "/\\evil.com", "/\t/evil.com", "/\n/evil.com", "/\r//evil.com", "/ok\\..\\evil", "https://evil.com", "evil.com", "javascript:alert(1)", "", null, undefined, 42, "/\u0000x", "/a\u007fb"]) {
    assert.equal(safePath(bad, "/fallback"), "/fallback", `rejects ${JSON.stringify(bad)}`);
  }
  // whatever passes must resolve to the same site
  for (const ok of ["/app", "/admin/users?x=%2F%2Fevil.com", "/mfa?next=%2Fadmin"]) {
    assert.equal(new URL(safePath(ok, "/"), "https://v4.example.com").origin, "https://v4.example.com");
  }
});
