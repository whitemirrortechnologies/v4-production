"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { Button, Notice } from "@/components/ui";
import { confirmRazorpayPayment } from "@/app/checkout/actions";

interface RazorpayOptions {
  key: string;
  amount: number;
  currency: "INR";
  order_id: string;
  name: string;
  description: string;
  prefill: { name: string; email: string };
  handler: (r: { razorpay_order_id: string; razorpay_payment_id: string; razorpay_signature: string }) => void;
  modal: { ondismiss: () => void };
}
declare global {
  interface Window {
    Razorpay?: new (o: RazorpayOptions) => { open: () => void };
  }
}

function loadCheckout(): Promise<boolean> {
  if (window.Razorpay) return Promise.resolve(true);
  return new Promise((resolve) => {
    const s = document.createElement("script");
    s.src = "https://checkout.razorpay.com/v1/checkout.js";
    s.onload = () => resolve(true);
    s.onerror = () => resolve(false);
    document.body.appendChild(s);
  });
}

/** Opens Razorpay's payment window for an order we already created on the server. */
export function RazorpayButton({
  orderId, providerOrderId, keyId, amountPaise, title, siteName, name, email, label,
}: {
  orderId: string; providerOrderId: string; keyId: string; amountPaise: number; title: string;
  siteName: string; name: string; email: string; label: string;
}) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function pay() {
    setBusy(true);
    setError(null);
    if (!(await loadCheckout()) || !window.Razorpay) {
      setError("Could not load the payment window. Check your connection and try again.");
      setBusy(false);
      return;
    }
    new window.Razorpay({
      key: keyId, amount: amountPaise, currency: "INR", order_id: providerOrderId,
      name: siteName, description: title, prefill: { name, email },
      handler: async (r) => {
        const done = await confirmRazorpayPayment(orderId, r.razorpay_order_id, r.razorpay_payment_id, r.razorpay_signature);
        if ("error" in done) { setError(done.error); setBusy(false); }
        else router.push(`/checkout/pay/${orderId}?paid=1`);
      },
      modal: { ondismiss: () => setBusy(false) },
    }).open();
  }

  return (
    <div className="space-y-3">
      {error && <Notice tone="error">{error}</Notice>}
      <Button type="button" variant="violet" size="lg" className="w-full" onClick={pay} disabled={busy}>{busy ? "Processing…" : label}</Button>
    </div>
  );
}
