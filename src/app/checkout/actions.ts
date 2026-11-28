"use server";

import { redirect } from "next/navigation";
import { requireViewer } from "@/lib/auth";
import { createClient } from "@/lib/supabase/server";
import { createServiceClient } from "@/lib/supabase/admin";
import { refresh } from "@/lib/action";
import { createRazorpayOrder, demoPaymentsAllowed, paymentIsSettled, razorpayConfigured, verifyCheckoutSignature } from "@/security/payments";
import { auditAction, logEvent } from "@/security/events";
import { rateLimit } from "@/security/rate-limit";

const str = (f: FormData, k: string) => String(f.get(k) ?? "").trim();
const back = (productId: string, error: string, coupon?: string) =>
  redirect(`/checkout/${productId}?error=${encodeURIComponent(error)}${coupon ? `&coupon=${encodeURIComponent(coupon)}` : ""}`);

export async function startCheckout(f: FormData) {
  const productId = str(f, "product_id"), coupon = str(f, "coupon").slice(0, 40);
  const { user } = await requireViewer(`/checkout/${productId}`);
  if (!(await rateLimit({ scope: "checkout", subject: user.id, limit: 10, windowSec: 600 }))) {
    back(productId, "Too many attempts. Please wait a few minutes.", coupon);
  }

  // Real gateway when configured; the demo gateway only where it is explicitly allowed (never by accident in production).
  const provider = razorpayConfigured() ? "razorpay" : demoPaymentsAllowed() ? "demo" : null;
  const supabase = await createClient();
  // Free (₹0) courses never need a gateway, so they are created with whichever provider is available.
  const { data, error } = await supabase.rpc("create_order", { p_product: productId, p_coupon_code: coupon || null, p_provider: provider ?? "razorpay" });
  if (error) back(productId, error.message, coupon);
  const order = data as { order_id: string; status: string; amount_paise: number; provider: string };

  if (order.status === "paid") {
    refresh("/app");
    redirect(`/checkout/pay/${order.order_id}?paid=1`);
  }
  if (!provider) {
    await createServiceClient().rpc("mark_order_failed", { p_order: order.order_id });
    back(productId, "Online payment is not available right now. Please contact support.", coupon);
  }

  if (order.provider === "razorpay") {
    // The amount is the one the database computed for this order, never anything from the browser.
    const service = createServiceClient();
    const rz = await createRazorpayOrder(order.amount_paise, order.order_id);
    if (!rz) {
      await service.rpc("mark_order_failed", { p_order: order.order_id });
      back(productId, "Could not start the payment. Please try again.", coupon);
    } else {
      const { error: linkError } = await service.rpc("set_order_provider_order", { p_order: order.order_id, p_provider_order_id: rz.id });
      if (linkError) back(productId, "Could not start the payment. Please try again.", coupon);
    }
    await logEvent("payment.order_created", { userId: user.id, email: user.email ?? undefined, detail: order.order_id });
  }
  redirect(`/checkout/pay/${order.order_id}`);
}

/** Browser callback after Razorpay's window reports success. Only a valid signature on this user's own order enrols them. */
export async function confirmRazorpayPayment(
  orderId: string, razorpayOrderId: string, paymentId: string, signature: string,
): Promise<{ ok: true } | { error: string }> {
  const { user } = await requireViewer(`/checkout/pay/${orderId}`);
  if (!(await rateLimit({ scope: "pay-confirm", subject: user.id, limit: 20, windowSec: 600, failClosed: true }))) return { error: "Too many attempts. Please wait a few minutes." };

  const supabase = await createClient();
  // RLS: users can only see their own orders, so finding it also proves ownership.
  const { data: order } = await supabase.from("orders").select("id,user_id,status,provider,provider_order_id,amount_paise").eq("id", orderId).maybeSingle();
  if (!order || order.user_id !== user.id || order.provider !== "razorpay") return { error: "Order not found." };
  if (order.status === "paid") return { ok: true };
  if (order.status !== "pending" && order.status !== "failed") return { error: "This order can no longer be paid. Start again from the course page." };
  if (!order.provider_order_id || order.provider_order_id !== razorpayOrderId) return { error: "Payment does not match this order." };

  if (!verifyCheckoutSignature(razorpayOrderId, paymentId, signature)) {
    await logEvent("payment.bad_signature", { userId: user.id, email: user.email ?? undefined, detail: order.id });
    return { error: "Payment could not be verified. If you were charged, contact support with your payment id." };
  }
  // Ask Razorpay itself: captured, INR, this gateway order, exactly the amount we computed.
  if (!(await paymentIsSettled(paymentId, razorpayOrderId, order.amount_paise))) {
    await logEvent("payment.unsettled", { userId: user.id, email: user.email ?? undefined, detail: `${order.id} ${paymentId}`.slice(0, 280) });
    return { error: "We could not confirm this payment with the bank yet. If you were charged it will complete automatically within a few minutes." };
  }
  const { error } = await createServiceClient().rpc("mark_order_paid", { p_order: order.id, p_provider_payment_id: String(paymentId).slice(0, 64) });
  if (error) return { error: "We could not confirm your enrolment yet. If you were charged it will complete automatically within a few minutes." };
  await auditAction(user.id, "payment.paid", "order", order.id, { via: "browser" });
  await logEvent("payment.paid", { userId: user.id, email: user.email ?? undefined, detail: order.id });
  refresh("/app", "/");
  return { ok: true };
}

/** DEMO PAYMENT: confirms or fails a pending demo order. Refused unless demo payments are explicitly allowed. */
export async function settleDemoPayment(f: FormData) {
  const orderId = str(f, "order_id");
  const { user } = await requireViewer(`/checkout/pay/${orderId}`);
  if (!demoPaymentsAllowed()) {
    await logEvent("payment.demo_blocked", { userId: user.id, email: user.email ?? undefined, detail: orderId });
    redirect("/app");
  }
  const supabase = await createClient();
  // RLS: users can only see their own orders, so this also proves ownership.
  const { data: order } = await supabase.from("orders").select("id,status,user_id,provider").eq("id", orderId).maybeSingle();
  if (!order || order.user_id !== user.id || order.status !== "pending" || order.provider !== "demo") redirect("/app");

  const service = createServiceClient();
  if (f.get("outcome") === "fail") {
    await service.rpc("mark_order_failed", { p_order: orderId });
    redirect(`/checkout/pay/${orderId}`);
  }
  const { error } = await service.rpc("mark_order_paid", { p_order: orderId, p_provider_payment_id: `demo_${crypto.randomUUID()}` });
  if (error) redirect(`/checkout/pay/${orderId}?error=${encodeURIComponent(error.message)}`);
  await auditAction(user.id, "payment.paid", "order", orderId, { via: "demo" });
  refresh("/app", "/");
  redirect(`/checkout/pay/${orderId}?paid=1`);
}
