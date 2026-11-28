import "server-only";
import { createServiceClient } from "@/lib/supabase/admin";
import { matchesKind, type FileKind } from "./sniff";

// Uploads go from the browser straight to Supabase Storage, which only checks the content type the browser
// *claims*. Before a stored file is attached to a course or lecture, the first bytes are read and compared with
// the real file signature (PNG, JPEG, WebP, PDF, MP4, WebM). A mismatch deletes the file. This does not replace a
// malware scanner (see security/README.md), but it stops renamed HTML/script files being served as images or PDFs.

/** Reads the first bytes of a stored object and checks its signature. Deletes the object when it does not match. */
export async function verifyStoredFile(bucket: string, path: string, kind: FileKind): Promise<boolean> {
  if (!path || path.includes("..") || path.startsWith("/")) return false;
  const service = createServiceClient();
  try {
    const { data } = await service.storage.from(bucket).createSignedUrl(path, 60);
    if (!data?.signedUrl) return false;
    const res = await fetch(data.signedUrl, { headers: { Range: "bytes=0-31" }, signal: AbortSignal.timeout(10_000) });
    if (!res.ok) return false;
    const head = new Uint8Array(await res.arrayBuffer()).slice(0, 32);
    if (matchesKind(head, kind)) return true;
  } catch {
    return false;
  }
  await service.storage.from(bucket).remove([path]);
  return false;
}
