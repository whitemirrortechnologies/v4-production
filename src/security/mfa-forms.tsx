"use client";

import { useActionState, useState, useTransition } from "react";
import { Button, Input, Label, Notice } from "@/components/ui";
import { startEnrol, verifyMfa, type EnrolState } from "@/app/(auth)/mfa/actions";

/** Six-digit code form, used both to confirm a new authenticator and to sign in with an existing one. */
export function CodeForm({ factorId, mode, next }: { factorId: string; mode: "enrol" | "login"; next: string }) {
  const [state, run, pending] = useActionState(verifyMfa, null);
  return (
    <form action={run} className="space-y-4">
      <input type="hidden" name="factor_id" value={factorId} />
      <input type="hidden" name="mode" value={mode} />
      <input type="hidden" name="next" value={next} />
      <label className="block">
        <Label>6-digit code</Label>
        <Input name="code" inputMode="numeric" autoComplete="one-time-code" pattern="[0-9 ]{6,7}" maxLength={7} placeholder="123 456" autoFocus required />
      </label>
      {state?.error && <Notice tone="error">{state.error}</Notice>}
      <Button type="submit" size="lg" className="w-full" disabled={pending}>{pending ? "Checking…" : mode === "enrol" ? "Turn on two-step sign-in" : "Verify and continue"}</Button>
    </form>
  );
}

/** Shows the QR code, then asks for the first code to prove the app is set up. */
export function EnrolPanel({ next }: { next: string }) {
  const [setup, setSetup] = useState<EnrolState | null>(null);
  const [pending, start] = useTransition();

  if (setup?.factorId) {
    return (
      <div className="space-y-5">
        <ol className="list-decimal space-y-1 pl-5 text-sm text-ink-3">
          <li>Open your authenticator app and add an account by scanning this code.</li>
          <li>Enter the 6-digit code the app shows.</li>
        </ol>
        {/* Data-URI SVG from Supabase Auth; allowed by the CSP (img-src data:). */}
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img src={setup.qr} alt="QR code to add this account to your authenticator app" width={192} height={192} className="mx-auto rounded-lg border border-line bg-white p-2" />
        <p className="break-all text-center text-xs text-ink-3">Can&apos;t scan? Enter this key instead: <span className="font-mono">{setup.secret}</span></p>
        <CodeForm factorId={setup.factorId} mode="enrol" next={next} />
      </div>
    );
  }
  return (
    <div className="space-y-4">
      {setup?.error && <Notice tone="error">{setup.error}</Notice>}
      <Button type="button" size="lg" className="w-full" disabled={pending} onClick={() => start(async () => setSetup(await startEnrol()))}>
        {pending ? "Preparing…" : "Set up authenticator app"}
      </Button>
    </div>
  );
}
