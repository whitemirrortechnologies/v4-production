import Link from "next/link";
import { redirect } from "next/navigation";
import { Logo } from "@/components/logo";
import { Credit } from "@/components/credit";
import { Button, Notice } from "@/components/ui";
import { requireViewer } from "@/lib/auth";
import { env } from "@/lib/env";
import { staffMfaRequired } from "@/security/mfa";
import { safePath } from "@/security/redirect";
import { approvedFactorIds, getMfaState, removeStrayFactors } from "@/security/mfa-state";
import { CodeForm, EnrolPanel, RecoveryForm } from "@/security/mfa-forms";
import { signOut } from "../actions";

export const metadata = { title: "Two-step sign-in" };

export default async function MfaPage({ searchParams }: { searchParams: Promise<{ next?: string }> }) {
  const { next } = await searchParams;
  const dest = safePath(next, "/admin");
  const { user, profile, aal } = await requireViewer(`/mfa?next=${encodeURIComponent(dest)}`);
  const state = await getMfaState();
  if (staffMfaRequired(profile.role) && state.stray) {
    await removeStrayFactors(user.id);
    redirect("/login?error=security");
  }
  if (!staffMfaRequired(profile.role) || (aal === "aal2" && state.approved)) redirect(profile.role === "student" ? "/app" : dest);

  const factorId = state.approved ? (await approvedFactorIds(user.id))[0] : undefined;

  return (
    <main className="flex min-h-dvh items-center justify-center px-5 py-12">
      <div className="rise w-full max-w-sm">
        <Link href="/" className="mb-10 inline-flex"><Logo name={env.siteName} className="h-14" /></Link>
        {factorId ? (
          <>
            <h1 className="h1" style={{ fontSize: "2.25rem" }}>Two-step sign-in</h1>
            <p className="mb-8 mt-2 text-ink-3">Open your authenticator app and enter the 6-digit code for {env.siteName}.</p>
            <CodeForm factorId={factorId} mode="login" next={dest} />
            <RecoveryForm next={dest} />
          </>
        ) : state.invited ? (
          <>
            <h1 className="h1" style={{ fontSize: "2.25rem" }}>Set up two-step sign-in</h1>
            <p className="mb-8 mt-2 text-ink-3">Faculty and admin accounts need an authenticator app (Google Authenticator, Authy, 1Password…). It takes a minute and protects the whole platform.</p>
            <EnrolPanel next={dest} />
          </>
        ) : (
          <>
            <h1 className="h1" style={{ fontSize: "2.25rem" }}>Two-step sign-in is required</h1>
            <p className="mb-6 mt-2 text-ink-3">Your account has not been cleared to set up an authenticator yet.</p>
            <Notice tone="info">Ask an administrator to open <strong>Admin → Users → Allow authenticator setup</strong> for your account, then reload this page. If you set one up on your own earlier, they need to reset it first.</Notice>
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
