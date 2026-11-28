"use server";

import { redirect } from "next/navigation";
import { headers } from "next/headers";
import { z } from "zod";
import { createClient } from "@/lib/supabase/server";
import { passwordProblem } from "@/security/password";
import { clearRateLimit, ipRateLimit, rateLimit, TOO_MANY } from "@/security/rate-limit";
import { logEvent } from "@/security/events";

export type AuthState = { error?: string; message?: string } | null;

/** Only allow same-site relative redirects. */
const safeNext = (n: FormDataEntryValue | null) =>
  typeof n === "string" && n.startsWith("/") && !n.startsWith("//") && !n.includes("\\") ? n : "/app";

const email = z.string().trim().toLowerCase().max(254).pipe(z.email("Enter a valid email address"));
/** Sign-in never judges length: Supabase decides (existing accounts may have shorter passwords). */
const signInCreds = z.object({ email, password: z.string().min(1, "Enter your password").max(1024) });

/**
 * Origin used in email links. Prefer the configured site URL: the Origin/Host headers are
 * client-controlled and must not decide where a reset link points.
 */
async function siteOrigin(): Promise<string> {
  const configured = process.env.NEXT_PUBLIC_SITE_URL?.replace(/\/+$/, "");
  if (configured) return configured;
  const h = await headers();
  return h.get("origin") ?? `https://${h.get("host")}`;
}

export async function signIn(_: AuthState, form: FormData): Promise<AuthState> {
  const parsed = signInCreds.safeParse({ email: form.get("email"), password: form.get("password") });
  if (!parsed.success) return { error: parsed.error.issues[0].message };
  const { email: addr, password } = parsed.data;

  // 8 tries per account and 40 per network address, per 15 minutes.
  const okAcct = await rateLimit({ scope: "login:acct", subject: addr, limit: 8, windowSec: 900 });
  const okIp = await ipRateLimit("login:ip", 40, 900);
  if (!okAcct || !okIp) {
    await logEvent("login.rate_limited", { email: addr });
    return { error: TOO_MANY };
  }

  const supabase = await createClient();
  const { data, error } = await supabase.auth.signInWithPassword({ email: addr, password });
  if (error || !data.user) {
    await logEvent("login.failure", { email: addr });
    return { error: "Incorrect email or password" };
  }
  await clearRateLimit("login:acct", addr);
  await logEvent("login.success", { userId: data.user.id, email: addr });
  // Faculty and admin are sent on to the authenticator step by requireRole() when they open /admin.
  redirect(safeNext(form.get("next")));
}

export async function signUp(_: AuthState, form: FormData): Promise<AuthState> {
  const name = String(form.get("full_name") ?? "").trim();
  if (name.length < 2 || name.length > 80 || /\p{Cc}/u.test(name)) return { error: "Please enter your name" };
  const parsed = email.safeParse(form.get("email"));
  if (!parsed.success) return { error: parsed.error.issues[0].message };
  const password = String(form.get("password") ?? "");
  const problem = passwordProblem(password, { email: parsed.data, name });
  if (problem) return { error: problem };

  // 3 sign-ups per email and 10 per network address, per hour.
  const okEmail = await rateLimit({ scope: "signup:email", subject: parsed.data, limit: 3, windowSec: 3600, failClosed: true });
  const okIp = await ipRateLimit("signup:ip", 10, 3600, true);
  if (!okEmail || !okIp) {
    await logEvent("signup.rate_limited", { email: parsed.data });
    return { error: "Too many sign-ups. Please try again later." };
  }

  const origin = await siteOrigin();
  const supabase = await createClient();
  const { data, error } = await supabase.auth.signUp({
    email: parsed.data, password,
    options: { data: { full_name: name }, emailRedirectTo: `${origin}/auth/callback?next=/app` },
  });
  if (error) return { error: error.message };
  await logEvent("signup", { userId: data.user?.id, email: parsed.data });
  if (!data.session) return { message: "Check your email to confirm your account, then sign in." };
  redirect(safeNext(form.get("next")));
}

export async function signOut() {
  const supabase = await createClient();
  await supabase.auth.signOut();
  redirect("/");
}

export async function requestReset(_: AuthState, form: FormData): Promise<AuthState> {
  const parsed = email.safeParse(form.get("email"));
  if (!parsed.success) return { error: "Enter a valid email address" };

  const okEmail = await rateLimit({ scope: "reset:email", subject: parsed.data, limit: 3, windowSec: 900, failClosed: true });
  const okIp = await ipRateLimit("reset:ip", 10, 900, true);
  if (!okEmail || !okIp) {
    await logEvent("reset.rate_limited", { email: parsed.data });
    return { error: "Too many reset requests. Please wait a few minutes and try again." };
  }

  const origin = await siteOrigin();
  const supabase = await createClient();
  await supabase.auth.resetPasswordForEmail(parsed.data, { redirectTo: `${origin}/auth/callback?next=/reset-password` });
  await logEvent("reset.requested", { email: parsed.data });
  // Same message whether or not the account exists (don't reveal who has an account).
  return { message: "If an account exists for that email, a reset link is on its way. Check your inbox and spam folder." };
}

export async function setNewPassword(_: AuthState, form: FormData): Promise<AuthState> {
  const pw = String(form.get("password") ?? "");
  if (pw !== String(form.get("confirm") ?? "")) return { error: "Passwords don't match" };
  if (!(await ipRateLimit("setpw:ip", 20, 900, true))) return { error: TOO_MANY };

  const supabase = await createClient();
  const { data: who } = await supabase.auth.getUser();
  const problem = passwordProblem(pw, { email: who.user?.email });
  if (problem) return { error: problem };

  const { error } = await supabase.auth.updateUser({ password: pw });
  if (error) return { error: error.message.includes("session") ? "This reset link has expired. Request a new one." : error.message };
  // Sign out every other device: whoever had the old password (or the reset link) loses access.
  await supabase.auth.signOut({ scope: "others" });
  await logEvent("reset.completed", { userId: who.user?.id, email: who.user?.email ?? undefined });
  redirect("/app?password=updated");
}
