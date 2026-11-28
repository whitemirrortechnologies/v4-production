import { NextResponse } from "next/server";
import { createServiceClient } from "@/lib/supabase/admin";
import { fetchRazorpayPayment, verifyWebhookSignature } from "@/security/payments";
import { rateLimit } from "@/security/rate-limit";
import { auditAction, logEvent } from "@/security/events";

// Razorpay webhook: the backstop for payments the browser never reported, and the only way we hear about
// refunds and disputes. Configure in the Razorpay dashboard:
//   URL     https://<your-site>/api/payments/razorpay
//   events  payment.captured, order.paid, refund.processed, payment.dispute.created
//   secret  RAZORPAY_WEBHOOK_SECRET
// Authentication is the HMAC signature (no cookies are involved, so there is nothing to forge cross-site).

type Entity = { id?: string; order_id?: string; payment_id?: string; amount?: number; currency?: string; status?: string; amount_refunded?: number };
type Body = { event?: string; payload?: { payment?: { entity?: Entity }; refund?: { entity?: Entity }; dispute?: { entity?: Entity } } };

const ok = () => NextResponse.json({ ok: true });
// Any failure to READ our own data must be answered with 500 so Razorpay retries: answering 200 would tell it the
// event was handled and a real payment (or refund) would be silently dropped.
const retry = (why: string) => {
  console.error(`[security] webhook lookup failed: ${why}`);
  return NextResponse.json({ error: "temporarily unavailable" }, { status: 500 });
};

export async function POST(req: Request) {
  const raw = await req.text();
  if (raw.length > 100_000 || !verifyWebhookSignature(raw, req.headers.get("x-razorpay-signature") ?? "")) {
    // Anyone can post here: log (and alert) only a bounded number of rejections so junk cannot fill the log.
    if (await rateLimit({ scope: "webhook-rejected", subject: "all", limit: 20, windowSec: 600, failClosed: true })) await logEvent("payment.webhook_rejected");
    return NextResponse.json({ error: "invalid signature" }, { status: 400 });
  }
  let body: Body;
  try {
    body = JSON.parse(raw);
  } catch {
    return NextResponse.json({ error: "bad request" }, { status: 400 });
  }
  const event = String(body.event ?? "").slice(0, 60);
  const eventId = (req.headers.get("x-razorpay-event-id") ?? "").slice(0, 80) || null;
  const service = createServiceClient();

  // Replays: an event we already finished is acknowledged without doing anything.
  if (eventId) {
    const { data: seen, error: seenError } = await service.from("payment_events").select("id").eq("provider_event_id", eventId).maybeSingle();
    if (seenError) return retry(seenError.message);
    if (seen) return ok();
  }
  const record = async (outcome: string, o: { orderId?: string; paymentId?: string; amount?: number; detail?: string } = {}) => {
    const { error } = await service.from("payment_events").insert({
      provider_event_id: eventId, event, outcome, order_id: o.orderId ?? null,
      provider_payment_id: o.paymentId ?? null, amount_paise: o.amount ?? null, detail: o.detail?.slice(0, 300) ?? null,
    });
    if (error && error.code !== "23505") console.error("[security] could not record payment event:", error.message);
  };

  const pay = body.payload?.payment?.entity;

  // ---- money received ----
  if ((event === "payment.captured" || event === "order.paid") && pay?.id && pay.order_id) {
    const { data: order, error: lookupError } = await service.from("orders").select("id,user_id,status,provider,amount_paise,provider_payment_id").eq("provider_order_id", pay.order_id).maybeSingle();
    if (lookupError) return retry(lookupError.message);
    // The charged amount must equal what the database computed for this order, in INR.
    if (!order || order.provider !== "razorpay" || pay.currency !== "INR" || pay.amount !== order.amount_paise) {
      await logEvent("payment.webhook_mismatch", { detail: `${pay.order_id} ${pay.id}`.slice(0, 280) });
      await record("mismatch", { orderId: order?.id, paymentId: pay.id, amount: pay.amount });
      return ok(); // retrying cannot fix a mismatch; a human must look (alerted above)
    }
    if ((pay.amount_refunded ?? 0) > 0 && order.status !== "paid") {
      // Refunded before we ever enrolled the buyer: do not grant access.
      await logEvent("payment.webhook_mismatch", { userId: order.user_id, detail: `${order.id} captured but already refunded` });
      await record("mismatch", { orderId: order.id, paymentId: pay.id, amount: pay.amount, detail: "refunded before fulfilment" });
      return ok();
    }
    if (order.status === "paid" && order.provider_payment_id && order.provider_payment_id !== pay.id) {
      // A second, different payment on an order that is already paid: the buyer was charged twice.
      await logEvent("payment.webhook_mismatch", { userId: order.user_id, detail: `${order.id} second payment ${pay.id}`.slice(0, 280) });
      await record("mismatch", { orderId: order.id, paymentId: pay.id, amount: pay.amount, detail: "duplicate payment on a paid order" });
      return ok();
    }
    if (order.status === "pending" || order.status === "failed") {
      // "failed" = we closed the order locally but the customer really paid (late payment): still enrol them.
      const { error } = await service.rpc("mark_order_paid", { p_order: order.id, p_provider_payment_id: pay.id });
      if (error) {
        // Answer 500 so Razorpay retries instead of dropping a real payment.
        await logEvent("payment.webhook_failed", { userId: order.user_id, detail: `${order.id}: ${error.message}`.slice(0, 280) });
        return NextResponse.json({ error: "could not fulfil" }, { status: 500 });
      }
      await auditAction(null, "payment.paid", "order", order.id, { via: "webhook", payment_id: pay.id, was: order.status });
      await logEvent("payment.paid", { userId: order.user_id, detail: `${order.id} via webhook${order.status === "failed" ? " (late)" : ""}` });
    } else if (order.status === "refunded") {
      await logEvent("payment.webhook_mismatch", { userId: order.user_id, detail: `${order.id} captured after refund` });
    }
    await record("paid", { orderId: order.id, paymentId: pay.id, amount: pay.amount });
    return ok();
  }

  // ---- money returned ----
  if (event === "refund.processed") {
    const refund = body.payload?.refund?.entity;
    const paymentId = refund?.payment_id ?? pay?.id;
    if (!paymentId || typeof refund?.amount !== "number") return ok();
    const { data: order, error: lookupError } = await service.from("orders").select("id,user_id,status,amount_paise").eq("provider_payment_id", paymentId).maybeSingle();
    if (lookupError) return retry(lookupError.message);
    if (!order) {
      // We may simply not have processed the capture yet (it failed once and Razorpay is retrying it). Ask Razorpay
      // which gateway order this payment belongs to; if that order is ours, answer 500 so this refund is retried
      // AFTER the capture lands (otherwise the buyer would end up enrolled on a refunded payment).
      const gateway = await fetchRazorpayPayment(paymentId);
      if (!gateway) return retry(`could not look up payment ${paymentId} at Razorpay`);
      if (gateway.order_id) {
        const { data: pending, error: pendingError } = await service.from("orders").select("id").eq("provider_order_id", gateway.order_id).maybeSingle();
        if (pendingError) return retry(pendingError.message);
        if (pending) return retry(`refund for ${paymentId} arrived before its capture was applied`);
      }
      await logEvent("payment.webhook_mismatch", { detail: `refund for unknown payment ${paymentId}` });
      await record("mismatch", { paymentId, amount: refund.amount });
      return ok();
    }
    if (refund.amount >= order.amount_paise) {
      // Full refund: the access this order paid for ends now (the database does it atomically).
      const { error } = await service.rpc("refund_order", { p_order: order.id, p_reason: `razorpay ${refund.id ?? ""}` });
      if (error) {
        await logEvent("payment.webhook_failed", { userId: order.user_id, detail: `refund ${order.id}: ${error.message}`.slice(0, 280) });
        return NextResponse.json({ error: "could not apply refund" }, { status: 500 });
      }
      await logEvent("payment.refunded", { userId: order.user_id, detail: order.id });
      await record("refunded", { orderId: order.id, paymentId, amount: refund.amount });
    } else {
      // A partial refund does not remove access automatically; a person decides.
      await logEvent("payment.partial_refund", { userId: order.user_id, detail: `${order.id} refunded ${refund.amount} of ${order.amount_paise}` });
      await record("partial_refund", { orderId: order.id, paymentId, amount: refund.amount });
    }
    return ok();
  }

  // ---- chargebacks ----
  if (event === "payment.dispute.created") {
    const dispute = body.payload?.dispute?.entity;
    const paymentId = dispute?.payment_id ?? pay?.id;
    const { data: order, error: lookupError } = paymentId
      ? await service.from("orders").select("id,user_id").eq("provider_payment_id", paymentId).maybeSingle()
      : { data: null, error: null };
    if (lookupError) return retry(lookupError.message);
    await logEvent("payment.dispute", { userId: order?.user_id, detail: `${order?.id ?? "unknown order"} payment ${paymentId ?? "?"}`.slice(0, 280) });
    await record("dispute", { orderId: order?.id, paymentId: paymentId ?? undefined, amount: dispute?.amount });
    return ok();
  }

  return ok(); // events we do not act on (payment.failed, order.* other than paid, ...)
}
