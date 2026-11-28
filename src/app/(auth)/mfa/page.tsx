import Link from "next/link";
import { redirect } from "next/navigation";
import { Logo } from "@/components/logo";
import { Credit } from "@/components/credit";
import { Button } from "@/components/ui";
import { requireViewer } from "@/lib/auth";
import { env } from "@/lib/env";
import { createClient } from "@/lib/supabase/server";
import { staffMfaRequired } from "@/security/mfa";
import { CodeForm, EnrolPanel } from "@/security/mfa-forms";
import { signOut } from "../actions";

export const metadata = { title: "Two-step sign-in" };

export default async function MfaPage({ searchParams }: { searchParams: Promise<{ next?: string }> }) {
  const { next } = await searchParams;
  const dest = next && next.startsWith("/") && !next.startsWith("//") ? next : "/admin";
  const { profile, aal } = await requireViewer(`/mfa?next=${encodeURIComponent(dest)}`);
  if (!staffMfaRequired(profile.role) || aal === "aal2") redirect(profile.role === "student" ? "/app" : dest);

  const supabase = await createClient();
  const { data } = await supabase.auth.mfa.listFactors();
  const factor = data?.totp?.[0]; // verified authenticator, if any

  return (
    <main className="flex min-h-dvh items-center justify-center px-5 py-12">
      <div className="rise w-full max-w-sm">
        <Link href="/" className="mb-10 inline-flex"><Logo name={env.siteName} className="h-14" /></Link>
        {factor ? (
          <>
            <h1 className="h1" style={{ fontSize: "2.25rem" }}>Two-step sign-in</h1>
            <p className="mb-8 mt-2 text-ink-3">Open your authenticator app and enter the 6-digit code for {env.siteName}.</p>
            <CodeForm factorId={factor.id} mode="login" next={dest} />
          </>
        ) : (
          <>
            <h1 className="h1" style={{ fontSize: "2.25rem" }}>Set up two-step sign-in</h1>
            <p className="mb-8 mt-2 text-ink-3">Faculty and admin accounts need an authenticator app (Google Authenticator, Authy, 1Password…). It takes a minute and protects the whole platform.</p>
            <EnrolPanel next={dest} />
          </>
        )}
        <form action={signOut} className="mt-8 text-center">
          <Button type="submit" variant="ghost" size="sm">Sign out</Button>
        </form>
        <Credit className="mt-12" />
      </div>
    </main>
  );
}
