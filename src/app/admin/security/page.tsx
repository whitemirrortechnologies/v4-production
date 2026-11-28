import { requireAdmin } from "@/lib/auth";
import { createClient } from "@/lib/supabase/server";
import { Badge, Card, Empty, Notice, PageHeader } from "@/components/ui";

export const metadata = { title: "Security · Admin" };

type EventRow = { id: number; at: string; type: string; user_id: string | null; detail: string | null };
type AuditRow = { id: number; created_at: string; actor_id: string | null; action: string; entity_type: string; entity_id: string | null; details: Record<string, unknown> };

const BAD = new Set(["login.failure", "login.rate_limited", "mfa.failure", "mfa.rate_limited", "mfa.enrol_failure", "payment.bad_signature", "payment.webhook_rejected", "payment.webhook_mismatch", "payment.demo_blocked", "reset.rate_limited", "signup.rate_limited",
  "mfa.recovery_failed", "mfa.recovery_used", "mfa.unapproved_factor", "payment.unsettled", "payment.webhook_failed", "payment.dispute", "payment.partial_refund", "upload.rejected"]);
type Problem = { kind: string; order_id: string; user_id: string | null; amount_paise: number; at: string; detail: string };
const when = (iso: string) => new Date(iso).toLocaleString("en-IN", { dateStyle: "medium", timeStyle: "short" });

export default async function SecurityPage() {
  await requireAdmin("/admin/security");
  const supabase = await createClient();
  const since = new Date(Date.now() - 24 * 3600_000).toISOString();
  const [{ data: events }, { data: audit }, { data: recent }, { data: problems }, { data: status }] = await Promise.all([
    supabase.from("security_events").select("id,at,type,user_id,detail").order("at", { ascending: false }).limit(100),
    supabase.from("audit_log").select("id,created_at,actor_id,action,entity_type,entity_id,details").order("created_at", { ascending: false }).limit(50),
    supabase.from("security_events").select("type").gte("at", since).limit(5000),
    supabase.rpc("payment_reconciliation"),
    supabase.rpc("my_security_status"),
  ]);
  const lockOff = (status as { require_staff_mfa?: boolean } | null)?.require_staff_mfa === false;
  const counts = new Map<string, number>();
  (recent ?? []).forEach((e) => counts.set(e.type, (counts.get(e.type) ?? 0) + 1));
  const ids = [...new Set([...(events ?? []).map((e) => e.user_id), ...(audit ?? []).map((a) => a.actor_id)].filter(Boolean) as string[])];
  const { data: people } = ids.length ? await supabase.from("profiles").select("id,email,full_name").in("id", ids) : { data: [] };
  const who = (id: string | null) => { if (!id) return "system"; const p = people?.find((x) => x.id === id); return p?.email ?? p?.full_name ?? id.slice(0, 8); };
  const stat = (label: string, type: string, bad = false) => (
    <Card className="p-4"><p className="text-2xl font-semibold tracking-tight">{counts.get(type) ?? 0}</p><p className={`text-xs ${bad && (counts.get(type) ?? 0) > 0 ? "text-bad" : "text-ink-3"}`}>{label}</p></Card>
  );

  return (
    <>
      <PageHeader eyebrow="Operations" title="Security" subtitle="Sign-in activity, lockouts, payment checks and admin changes. Emails and IP addresses are stored only as hashes." />
      {lockOff && (
        <div className="mb-6"><Notice tone="error"><strong>The database two-step lock is OFF.</strong> A password-only staff session can still read and change data by calling the database directly. Once every faculty/admin has set up an authenticator, run <code>update public.security_settings set require_staff_mfa = true;</code> in the Supabase SQL editor. This is a launch blocker.</Notice></div>
      )}
      <div className="mb-8 grid grid-cols-2 gap-3 sm:grid-cols-4">
        {stat("Sign-ins (24h)", "login.success")}
        {stat("Failed sign-ins (24h)", "login.failure", true)}
        {stat("Rate-limit hits (24h)", "login.rate_limited", true)}
        {stat("Bad two-step codes (24h)", "mfa.failure", true)}
      </div>

      <h2 className="mb-3 font-display text-lg font-bold tracking-tight">Payments that need attention</h2>
      {(problems as Problem[] | null)?.length ? (
        <Card className="mb-10 divide-y divide-line border-bad/40">
          {(problems as Problem[]).map((p) => (
            <div key={`${p.kind}-${p.order_id}`} className="flex flex-wrap items-center gap-x-4 gap-y-1 px-4 py-2.5 text-sm">
              <span className="w-40 shrink-0 text-ink-3">{when(p.at)}</span>
              <Badge tone="bad">{p.kind.replaceAll("_", " ")}</Badge>
              <span className="min-w-0 flex-1 text-ink-3">₹{(p.amount_paise / 100).toLocaleString("en-IN")} · order {p.order_id.slice(0, 8)} · {p.detail}</span>
            </div>
          ))}
        </Card>
      ) : <p className="mb-10 text-sm text-ink-3">Every paid order has access and no refund is pending. The daily reconciliation (<code>npm run payments:reconcile</code>) checks Razorpay itself.</p>}

      <h2 className="mb-3 font-display text-lg font-bold tracking-tight">Recent security events</h2>
      {events?.length ? (
        <Card className="mb-10 divide-y divide-line">
          {(events as EventRow[]).map((e) => (
            <div key={e.id} className="flex flex-wrap items-center gap-x-4 gap-y-1 px-4 py-2.5 text-sm">
              <span className="w-40 shrink-0 text-ink-3">{when(e.at)}</span>
              <Badge tone={BAD.has(e.type) ? "bad" : "neutral"}>{e.type}</Badge>
              <span className="min-w-0 flex-1 truncate text-ink-3">{e.user_id ? who(e.user_id) : ""}{e.detail ? ` · ${e.detail}` : ""}</span>
            </div>
          ))}
        </Card>
      ) : <div className="mb-10"><Empty title="No events yet">Sign-ins and payment checks will appear here. If this stays empty after signing in, run the security migration.</Empty></div>}

      <h2 className="mb-3 font-display text-lg font-bold tracking-tight">Admin audit log</h2>
      {audit?.length ? (
        <Card className="divide-y divide-line">
          {(audit as AuditRow[]).map((a) => (
            <div key={a.id} className="flex flex-wrap items-center gap-x-4 gap-y-1 px-4 py-2.5 text-sm">
              <span className="w-40 shrink-0 text-ink-3">{when(a.created_at)}</span>
              <Badge tone="violet">{a.action}</Badge>
              <span className="min-w-0 flex-1 truncate text-ink-3">{who(a.actor_id)} · {a.entity_type}{a.entity_id ? ` ${a.entity_id.slice(0, 8)}` : ""}</span>
            </div>
          ))}
        </Card>
      ) : <Empty title="Nothing recorded yet" />}
    </>
  );
}
