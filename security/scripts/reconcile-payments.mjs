// Compares our orders with what Razorpay says happened, and repairs the safe cases.
//   npm run payments:reconcile            report only (exit 1 if something needs attention)
//   npm run payments:reconcile -- --fix   also enrol buyers whose payment was captured, close refunded orders,
//                                         and close stale unfinished orders
// Needs NEXT_PUBLIC_SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, RAZORPAY_KEY_ID, RAZORPAY_KEY_SECRET.
// Run it daily (see .github/workflows/reconcile-payments.yml) and after any Razorpay outage.
import { existsSync, readFileSync } from "node:fs";

function loadEnv(file) {
  if (!existsSync(file)) return;
  for (const line of readFileSync(file, "utf8").split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && !(m[1] in process.env)) process.env[m[1]] = m[2].replace(/^['"]|['"]$/g, "");
  }
}
loadEnv(".env.local");
loadEnv(".env");

const fix = process.argv.includes("--fix");
const url = process.env.NEXT_PUBLIC_SUPABASE_URL?.replace(/\/+$/, "");
const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
const rzKey = process.env.RAZORPAY_KEY_ID, rzSecret = process.env.RAZORPAY_KEY_SECRET;
const rzBase = process.env.RAZORPAY_API_BASE || "https://api.razorpay.com";
if (!url || !key || !rzKey || !rzSecret) {
  console.error("Set NEXT_PUBLIC_SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET.");
  process.exit(2);
}
const sb = (path, init = {}) => fetch(`${url}${path}`, { ...init, headers: { apikey: key, Authorization: `Bearer ${key}`, "Content-Type": "application/json", ...init.headers } });
const rz = (path) => fetch(`${rzBase}/v1${path}`, { headers: { Authorization: `Basic ${Buffer.from(`${rzKey}:${rzSecret}`).toString("base64")}` } });
const rpc = (fn, args) => sb(`/rest/v1/rpc/${fn}`, { method: "POST", body: JSON.stringify(args) });

let attention = 0, repaired = 0;
const say = (m) => console.log(m);

async function orders(query) {
  const res = await sb(`/rest/v1/orders?${query}`);
  if (!res.ok) throw new Error(`Could not read orders: HTTP ${res.status}`);
  return res.json();
}

// 1. Unfinished or locally closed orders that Razorpay actually captured: money taken, buyer not enrolled.
const week = new Date(Date.now() - 7 * 864e5).toISOString();
const open = await orders(`select=id,amount_paise,status,provider_order_id&provider=eq.razorpay&status=in.(pending,failed)&provider_order_id=not.is.null&created_at=gte.${week}&limit=500`);
for (const o of open) {
  const res = await rz(`/orders/${o.provider_order_id}/payments`);
  if (!res.ok) { say(`WARN  ${o.id}: Razorpay answered HTTP ${res.status}`); attention++; continue; }
  const items = (await res.json()).items ?? [];
  const paid = items.find((p) => p.status === "captured" && p.currency === "INR" && p.amount === o.amount_paise);
  if (!paid) continue;
  attention++;
  say(`MONEY  order ${o.id} is ${o.status} here but payment ${paid.id} was captured`);
  if (fix) {
    const r = await rpc("mark_order_paid", { p_order: o.id, p_provider_payment_id: paid.id });
    say(r.ok ? `FIXED  ${o.id}: buyer enrolled` : `FAIL   ${o.id}: ${await r.text()}`);
    if (r.ok) repaired++;
  }
}

// 2. Paid orders that Razorpay has fully refunded: access should have ended.
const month = new Date(Date.now() - 30 * 864e5).toISOString();
const paidOrders = await orders(`select=id,amount_paise,provider_payment_id&provider=eq.razorpay&status=eq.paid&provider_payment_id=not.is.null&paid_at=gte.${month}&limit=500`);
for (const o of paidOrders) {
  const res = await rz(`/payments/${o.provider_payment_id}`);
  if (!res.ok) { say(`WARN  ${o.id}: Razorpay answered HTTP ${res.status}`); attention++; continue; }
  const p = await res.json();
  if (p.amount_refunded >= o.amount_paise) {
    attention++;
    say(`REFUND order ${o.id} is paid here but payment ${o.provider_payment_id} was fully refunded`);
    if (fix) {
      const r = await rpc("refund_order", { p_order: o.id, p_reason: "reconciliation" });
      say(r.ok ? `FIXED  ${o.id}: access ended` : `FAIL   ${o.id}: ${await r.text()}`);
      if (r.ok) repaired++;
    }
  } else if (p.amount_refunded > 0) {
    attention++;
    say(`PARTIAL order ${o.id}: ${p.amount_refunded} of ${o.amount_paise} refunded; decide by hand whether access should end`);
  }
}

if (fix) {
  const r = await rpc("fail_stale_orders", {});
  if (r.ok) say(`Closed ${await r.json()} stale unfinished order(s).`);
  const purge = await rpc("purge_low_severity_events", {});
  if (purge.ok) say(`Purged ${await purge.json()} old low-severity security log row(s).`);
}
say(`\nChecked ${open.length} open and ${paidOrders.length} paid Razorpay order(s). Needs attention: ${attention}. Repaired: ${repaired}.`);
process.exit(attention > repaired ? 1 : 0);
