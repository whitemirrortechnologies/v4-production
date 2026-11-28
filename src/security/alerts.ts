import "server-only";

// Critical events are pushed to a webhook (Slack / Discord / Teams compatible) and/or email, so a human
// hears about them without watching the log. Set V4_ALERT_WEBHOOK_URL and/or V4_ALERT_EMAIL.

/** True when a transactional email provider (Resend) is configured. */
export function emailConfigured(): boolean {
  return Boolean(process.env.RESEND_API_KEY && process.env.V4_EMAIL_FROM);
}

export async function sendEmail(to: string, subject: string, text: string): Promise<boolean> {
  if (!emailConfigured()) return false;
  try {
    const res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({ from: process.env.V4_EMAIL_FROM, to: [to], subject, text }),
      signal: AbortSignal.timeout(10_000),
    });
    return res.ok;
  } catch {
    return false;
  }
}

const lastAlert = new Map<string, number>();

/** At most one alert per kind per 5 minutes per server instance. Never throws. Awaited by callers so serverless runtimes do not cut it off. */
export async function alert(kind: string, text: string): Promise<void> {
  const webhook = process.env.V4_ALERT_WEBHOOK_URL;
  const to = process.env.V4_ALERT_EMAIL;
  if (!webhook && !to) return;
  const now = Date.now();
  if ((lastAlert.get(kind) ?? 0) > now - 5 * 60_000) return;
  lastAlert.set(kind, now);
  const message = `[V4 security] ${text}`;
  const jobs: Promise<unknown>[] = [];
  if (webhook) {
    jobs.push(fetch(webhook, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: message, content: message }), signal: AbortSignal.timeout(8000),
    }));
  }
  if (to && emailConfigured()) jobs.push(sendEmail(to, `V4 security alert: ${kind}`, message));
  await Promise.allSettled(jobs);
}
