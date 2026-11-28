import { NextResponse } from "next/server";
import { createServiceClient } from "@/lib/supabase/admin";
import { verifyWebhookSignature } from "@/security/payments";
import { auditAction, logEvent } from "@/security/events";

// Backstop for payments the browser never reported (tab closed, network drop).
// Configure in the Razorpay dashboard: URL https://<your-site>/api/payments/razorpay,
// events payment.captured and order.paid, with RAZORPAY_WEBHOOK_SECRET as the secret.
export async function POST(req: Request) {
  const raw = await req.text();
  if (raw.length > 100_000 || !verifyWebhookSignature(raw, req.headers.get("x-razorpay-signature") ?? "")) {
    await logEvent("payment.webhook_rejected");
    return NextResponse.json({ error: "invalid signature" }, { status: 400 });
  }
  let body: { event?: string; payload?: { payment?: { entity?: { id?: string; order_id?: string; amount?: number; currency?: string } } } };
  try {
    body = JSON.parse(raw);
  } catch {
    return NextResponse.json({ error: "bad request" }, { status: 400 });
  }
  const pay = body.payload?.payment?.entity;
  if ((body.event === "payment.captured" || body.event === "order.paid") && pay?.id && pay.order_id) {
    const service = createServiceClient();
    const { data: order } = await service.from("orders").select("id,user_id,status,provider,amount_paise").eq("provider_order_id", pay.order_id).maybeSingle();
    // The charged amount must equal what the database computed for this order, in INR.
    if (order && order.provider === "razorpay" && pay.currency === "INR" && pay.amount === order.amount_paise) {
      if (order.status === "pending") {
        const { error } = await service.rpc("mark_order_paid", { p_order: order.id, p_provider_payment_id: pay.id });
        if (error) {
          // Answer 500 so Razorpay retries instead of dropping a real payment.
          await logEvent("payment.webhook_failed", { userId: order.user_id, detail: `${order.id}: ${error.message}`.slice(0, 280) });
          return NextResponse.json({ error: "could not fulfil" }, { status: 500 });
        }
        await auditAction(null, "payment.paid", "order", order.id, { via: "webhook", payment_id: pay.id });
        await logEvent("payment.paid", { userId: order.user_id, detail: `${order.id} via webhook` });
      }
    } else {
      await logEvent("payment.webhook_mismatch", { detail: pay.order_id });
    }
  }
  return NextResponse.json({ ok: true });
}
