import "server-only";
import { createHmac, timingSafeEqual } from "node:crypto";

// Razorpay Standard Checkout. The amount always comes from the database (orders.amount_paise, fixed by
// create_order/_quote), the browser's "payment succeeded" callback is accepted only with a valid HMAC
// signature on an order that belongs to the signed-in user, and a webhook is the backstop if the browser
// closes before it can confirm. Fulfilment (mark_order_paid) is idempotent in the database.

export function razorpayConfigured(): boolean {
  return Boolean(process.env.RAZORPAY_KEY_ID && process.env.RAZORPAY_KEY_SECRET);
}

/**
 * The demo gateway marks an order paid without charging anyone, so it must never run on a real
 * deployment by accident. App-level rule: only outside production (or with V4_ALLOW_DEMO_PAYMENTS=1),
 * and never once Razorpay is configured. The database enforces a second lock (security_settings.demo_payments).
 */
export function demoPaymentsAllowed(): boolean {
  if (razorpayConfigured()) return false;
  return process.env.NODE_ENV !== "production" || process.env.V4_ALLOW_DEMO_PAYMENTS === "1";
}

function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a, "utf8");
  const y = Buffer.from(b, "utf8");
  return x.length === y.length && timingSafeEqual(x, y);
}

/** Checkout callback signature: HMAC-SHA256(order_id|payment_id) with the key secret. */
export function verifyCheckoutSignature(orderId: string, paymentId: string, signature: string): boolean {
  const secret = process.env.RAZORPAY_KEY_SECRET;
  if (!secret || !orderId || !paymentId || !signature) return false;
  return safeEqual(createHmac("sha256", secret).update(`${orderId}|${paymentId}`).digest("hex"), signature);
}

/** Webhook signature: HMAC-SHA256(raw body) with the webhook secret. */
export function verifyWebhookSignature(rawBody: string, signature: string): boolean {
  const secret = process.env.RAZORPAY_WEBHOOK_SECRET;
  if (!secret || !signature) return false;
  return safeEqual(createHmac("sha256", secret).update(rawBody).digest("hex"), signature);
}

/** Creates the gateway order. `amountPaise` is read from our own orders row, never from the browser. */
export async function createRazorpayOrder(amountPaise: number, receipt: string): Promise<{ id: string } | null> {
  const auth = Buffer.from(`${process.env.RAZORPAY_KEY_ID}:${process.env.RAZORPAY_KEY_SECRET}`).toString("base64");
  try {
    // RAZORPAY_API_BASE exists so tests can point at a local mock; leave it unset in production.
    const res = await fetch(`${process.env.RAZORPAY_API_BASE || "https://api.razorpay.com"}/v1/orders`, {
      method: "POST",
      headers: { Authorization: `Basic ${auth}`, "Content-Type": "application/json" },
      body: JSON.stringify({ amount: amountPaise, currency: "INR", receipt: receipt.slice(0, 40) }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) return null;
    const body = (await res.json()) as { id?: string };
    return body.id ? { id: body.id } : null;
  } catch {
    return null;
  }
}
