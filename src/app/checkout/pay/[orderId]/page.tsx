import { notFound } from "next/navigation";
import { requireViewer } from "@/lib/auth";
import { createClient } from "@/lib/supabase/server";
import { SiteFooter, SiteHeader } from "@/components/site-header";
import { Button, Card, LinkButton, Notice } from "@/components/ui";
import { rupees } from "@/lib/format";
import { IconCheck } from "@/components/icons";
import { settleDemoPayment } from "../../actions";
import { env } from "@/lib/env";
import { demoPaymentsAllowed } from "@/security/payments";
import { RazorpayButton } from "@/security/razorpay-button";

export const metadata = { title: "Payment" };

export default async function PayPage({ params, searchParams }: {
  params: Promise<{ orderId: string }>; searchParams: Promise<{ paid?: string; error?: string }>;
}) {
  const { orderId } = await params;
  const { user, profile } = await requireViewer(`/checkout/pay/${orderId}`);
  const { error } = await searchParams;
  const supabase = await createClient();
  const { data: order } = await supabase
    .from("orders").select("id,status,provider,provider_order_id,amount_paise,product:products(course:courses(title,slug))").eq("id", orderId).maybeSingle();
  if (!order) notFound();
  const one = <T,>(v: T | T[] | null) => (Array.isArray(v) ? v[0] : v) ?? null;
  const product = one(order.product as { course: unknown } | { course: unknown }[] | null);
  const course = one(product?.course as { title: string; slug: string } | { title: string; slug: string }[] | null);

  return (
    <>
      <SiteHeader />
      <main className="mx-auto max-w-md px-5 py-16 text-center">
        {order.status === "paid" ? (
          <Card className="rise p-8">
            <div className="mx-auto flex size-14 items-center justify-center rounded-full bg-good/10 text-good"><IconCheck size={26} /></div>
            <h1 className="mt-5 text-2xl font-semibold tracking-tight">You&apos;re in</h1>
            <p className="mt-2 text-ink-3">{course ? `You now have access to ${course.title}.` : "Your purchase is complete."}</p>
            <div className="mt-6 flex flex-col gap-2">
              {course && <LinkButton href={`/app/learn/${course.slug}`} variant="violet" size="lg">Start learning</LinkButton>}
              <LinkButton href="/app" variant="secondary">Go to dashboard</LinkButton>
            </div>
          </Card>
        ) : order.provider === "razorpay" && order.provider_order_id ? (
          <Card className="p-8 text-left">
            <h1 className="text-2xl font-semibold tracking-tight">Complete your payment</h1>
            <p className="mt-2 text-ink-3">You&apos;ll pay securely on Razorpay. Your access starts as soon as the payment is confirmed.</p>
            <p className="mt-5 text-3xl font-semibold tracking-tight">{rupees(order.amount_paise)}</p>
            {error && <div className="mt-4"><Notice tone="error">{error}</Notice></div>}
            {order.status === "pending" ? (
              <div className="mt-6">
                <RazorpayButton orderId={order.id} providerOrderId={order.provider_order_id} keyId={process.env.RAZORPAY_KEY_ID ?? ""}
                  amountPaise={order.amount_paise} title={course?.title ?? "Course"} siteName={env.siteName}
                  name={profile.full_name ?? ""} email={user.email ?? ""} label={`Pay ${rupees(order.amount_paise)}`} />
              </div>
            ) : (
              <div className="mt-4"><Notice tone="error">That payment did not go through. Start again from the course page.</Notice></div>
            )}
          </Card>
        ) : order.provider === "demo" && demoPaymentsAllowed() ? (
          <Card className="p-8 text-left">
            <h1 className="text-2xl font-semibold tracking-tight">Demo payment</h1>
            <p className="mt-2 text-ink-3">No real gateway is connected yet. Choose an outcome to simulate.</p>
            <p className="mt-5 text-3xl font-semibold tracking-tight">{rupees(order.amount_paise)}</p>
            {order.status === "failed" && <div className="mt-4"><Notice tone="error">That payment failed. Start again from the course page.</Notice></div>}
            {error && <div className="mt-4"><Notice tone="error">{error}</Notice></div>}
            {order.status === "pending" && (
              <form action={settleDemoPayment} className="mt-6 flex flex-col gap-2">
                <input type="hidden" name="order_id" value={order.id} />
                <Button name="outcome" value="success" size="lg" variant="violet" type="submit">Simulate successful payment</Button>
                <Button name="outcome" value="fail" variant="secondary" type="submit">Simulate failure</Button>
              </form>
            )}
          </Card>
        ) : (
          <Card className="p-8 text-left">
            <h1 className="text-2xl font-semibold tracking-tight">Payment unavailable</h1>
            <p className="mt-2 text-ink-3">Online payment isn&apos;t available for this order right now. Please contact support.</p>
          </Card>
        )}
      </main>
      <SiteFooter />
    </>
  );
}
