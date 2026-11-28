import "server-only";
import { cache } from "react";
import { redirect } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import type { Profile, Role } from "@/lib/types";
import { staffMfaRequired } from "@/security/mfa";
import { getMfaState, removeStrayFactors } from "@/security/mfa-state";

/**
 * Current user + profile (null when signed out). Cached per request.
 * Uses getClaims(): with Supabase's asymmetric signing keys the token is verified locally
 * (no network call). On older projects it falls back to asking the Auth server.
 */
export const getViewer = cache(async () => {
  const supabase = await createClient();
  const { data } = await supabase.auth.getClaims();
  const claims = data?.claims;
  if (!claims?.sub) return null;
  const { data: profile } = await supabase.from("profiles").select("*").eq("id", claims.sub).maybeSingle<Profile>();
  if (!profile) return null;
  // aal2 = this session passed the authenticator-app step; aal1 = password only.
  const aal = (claims.aal as string | undefined) === "aal2" ? "aal2" : "aal1";
  return { user: { id: claims.sub, email: (claims.email as string | undefined) ?? profile.email ?? null }, profile, aal };
});

export async function requireViewer(next = "/app") {
  const v = await getViewer();
  if (!v) redirect(`/login?next=${encodeURIComponent(next)}`);
  if (v.profile.is_blocked) redirect("/login?error=blocked");
  return v;
}

export async function requireRole(roles: Role[], next: string) {
  const v = await requireViewer(next);
  if (!roles.includes(v.profile.role)) redirect("/app");
  // Faculty and admin must also pass the authenticator step (two-step sign-in).
  // The authenticator must also have been set up through an invite (see security/README.md): a factor that
  // someone enrolled on their own through the Auth API never counts.
  if (staffMfaRequired(v.profile.role)) {
    const mfa = await getMfaState();
    if (mfa.stray) {
      await removeStrayFactors(v.user.id);
      redirect("/login?error=security");
    }
    if (v.aal !== "aal2" || !mfa.approved) redirect(`/mfa?next=${encodeURIComponent(next)}`);
  }
  return v;
}
export const requireStaff = (next = "/admin") => requireRole(["faculty", "admin"], next);
export const requireAdmin = (next = "/admin") => requireRole(["admin"], next);
