"use client";

import { useActionState, useState, useTransition } from "react";
import { Button, Input, Label, Notice } from "@/components/ui";
import { regenerateRecoveryCodes, startEnrol, redeemRecoveryCode, verifyMfa, type EnrolState, type MfaState } from "@/app/(auth)/mfa/actions";

/** The ten one-time codes, shown once. */
export function RecoveryCodes({ codes, next }: { codes: string[]; next?: string }) {
  return (
    <div className="space-y-4">
      <Notice tone="success">Two-step sign-in is on.</Notice>
      <h2 className="font-display text-lg font-bold tracking-tight">Save your recovery codes</h2>
      <p className="text-sm text-ink-3">If you lose your phone, each of these codes can be used <strong>once</strong> to set up a new authenticator. They will not be shown again. Store them in a password manager or print them; do not keep them next to your password.</p>
      {codes.length ? (
        <ul className="grid grid-cols-2 gap-2 rounded-lg border border-line bg-wash p-4 font-mono text-sm">
          {codes.map((c) => <li key={c}>{c}</li>)}
        </ul>
      ) : <Notice tone="error">Recovery codes could not be created. Ask an administrator, or create them later from Settings.</Notice>}
      {next && <a href={next} className="block"><Button type="button" size="lg" className="w-full">I have saved them, continue</Button></a>}
    </div>
  );
}

/** Six-digit code form, used both to confirm a new authenticator and to sign in with an existing one. */
export function CodeForm({ factorId, mode, next }: { factorId: string; mode: "enrol" | "login"; next: string }) {
  const [state, run, pending] = useActionState<MfaState, FormData>(verifyMfa, null);
  if (state?.codes) return <RecoveryCodes codes={state.codes} next={state.next} />;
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

/** "I lost my phone": one recovery code resets the authenticator and lets you set up a new one. */
export function RecoveryForm({ next }: { next: string }) {
  const [state, run, pending] = useActionState<MfaState, FormData>(redeemRecoveryCode, null);
  return (
    <details className="mt-6 rounded-lg border border-line p-4 text-sm">
      <summary className="cursor-pointer font-medium">Lost your phone? Use a recovery code</summary>
      <form action={run} className="mt-4 space-y-3">
        <input type="hidden" name="next" value={next} />
        <label className="block"><Label>Recovery code</Label><Input name="code" autoComplete="off" spellCheck={false} placeholder="abcde-fghjk" required /></label>
        {state?.error && <Notice tone="error">{state.error}</Notice>}
        <p className="text-xs text-ink-3">This removes your current authenticator and signs out your other devices. You will then set up a new one.</p>
        <Button type="submit" variant="outline" disabled={pending}>{pending ? "Checking…" : "Use recovery code"}</Button>
      </form>
    </details>
  );
}

/** Settings: replace the unused recovery codes with a new set. */
export function RegenerateCodes({ remaining }: { remaining: number }) {
  const [state, setState] = useState<MfaState>(null);
  const [pending, start] = useTransition();
  if (state?.codes) return <RecoveryCodes codes={state.codes} />;
  return (
    <div className="space-y-3">
      <p className="text-sm text-ink-3">{remaining} unused recovery code{remaining === 1 ? "" : "s"} left. Creating new codes makes the old ones stop working.</p>
      {state?.error && <Notice tone="error">{state.error}</Notice>}
      <Button type="button" variant="outline" disabled={pending} onClick={() => start(async () => setState(await regenerateRecoveryCodes()))}>{pending ? "Creating…" : "Create new recovery codes"}</Button>
    </div>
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
