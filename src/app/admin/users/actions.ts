"use server";

import { requireAdmin } from "@/lib/auth";
import { logEvent } from "@/security/events";
import { openEnrolInvite } from "@/security/mfa-state";
import { createClient } from "@/lib/supabase/server";
import { dbMessage, refresh } from "@/lib/action";
import type { Result } from "@/lib/result";

const str = (f: FormData, k: string) => String(f.get(k) ?? "").trim();

export async function updateUser(f: FormData): Promise<Result> {
  const role = str(f, "role");
  if (!["student", "faculty", "admin"].includes(role)) return;
  const supabase = await createClient();
  const { user: me } = await requireAdmin("/admin/users");
  const id = str(f, "id");
  const { data: before } = await supabase.from("profiles").select("role").eq("id", id).maybeSingle();
  const { error } = await supabase.from("profiles").update({ role, is_blocked: f.get("is_blocked") === "on" }).eq("id", id);
  if (error) return { error: dbMessage(error) };
  if (before && before.role !== role) {
    await logEvent("role.changed", { userId: id, detail: `${before.role} -> ${role} by ${me.id}` });
    // Newly promoted staff may set up their authenticator for the next 24 hours (the admin vouches for them).
    if (role !== "student") await openEnrolInvite(id, 24, me.id, "role change");
  }
  refresh("/admin/users");
  return { ok: "User updated" };
}
