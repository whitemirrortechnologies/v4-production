"use server";

import { redirect } from "next/navigation";
import { requireViewer } from "@/lib/auth";
import { createClient } from "@/lib/supabase/server";
import { refresh } from "@/lib/action";
import type { Result } from "@/lib/result";
import { passwordProblem } from "@/security/password";
import { rateLimit, TOO_MANY } from "@/security/rate-limit";
import { logEvent } from "@/security/events";

export async function updateProfile(f: FormData): Promise<Result> {
  const { user } = await requireViewer("/app/settings");
  const name = String(f.get("full_name") ?? "").trim();
  if (name.length < 2) return { error: "Please enter your name" };
  const phone = String(f.get("phone") ?? "").replace(/[^\d+]/g, "");
  const supabase = await createClient();
  const { error } = await supabase.from("profiles").update({
    full_name: name, phone: phone || null, target_exam_id: String(f.get("target_exam_id") ?? "") || null,
  }).eq("id", user.id);
  if (error) return { error: error.message };
  refresh("/app", "/app/settings");
  return { ok: "Profile saved" };
}

export async function changePassword(f: FormData): Promise<Result> {
  const { user, profile } = await requireViewer("/app/settings");
  const pw = String(f.get("password") ?? "");
  if (pw !== String(f.get("confirm") ?? "")) return { error: "Passwords don't match" };
  const problem = passwordProblem(pw, { email: user.email, name: profile.full_name });
  if (problem) return { error: problem };
  if (!(await rateLimit({ scope: "pwchange", subject: user.id, limit: 5, windowSec: 900 }))) return { error: TOO_MANY };
  const supabase = await createClient();
  const { error } = await supabase.auth.updateUser({ password: pw });
  if (error) return { error: error.message };
  // Other devices are signed out; this one stays signed in.
  await supabase.auth.signOut({ scope: "others" });
  await logEvent("password.changed", { userId: user.id, email: user.email ?? undefined });
  return { ok: "Password changed" };
}

/** Ends every session of this account on every device, this one included (use after losing a device or a suspected breach). */
export async function signOutEverywhere() {
  const { user } = await requireViewer("/app/settings");
  const supabase = await createClient();
  await supabase.auth.signOut({ scope: "global" });
  await logEvent("session.signout_everywhere", { userId: user.id, email: user.email ?? undefined });
  redirect("/login");
}
