import Link from "next/link";
import { Card } from "@/components/ui";
import { requireRole } from "@/lib/auth";
import { getMfaState } from "@/security/mfa-state";
import { RegenerateCodes } from "@/security/mfa-forms";

export const metadata = { title: "Recovery codes" };

export default async function RecoveryPage() {
  await requireRole(["faculty", "admin"], "/mfa/recovery");
  const state = await getMfaState();
  return (
    <main className="mx-auto max-w-md px-5 py-14">
      <Link href="/admin" className="text-sm text-ink-3">← Back to admin</Link>
      <h1 className="h1 mb-6 mt-4" style={{ fontSize: "2rem" }}>Recovery codes</h1>
      <Card className="p-6"><RegenerateCodes remaining={state.recoveryCodes} /></Card>
    </main>
  );
}
