// File signature checks (pure, no imports). Used by uploads.ts.

export type FileKind = "image" | "pdf" | "video";

const startsWith = (b: Uint8Array, sig: number[], at = 0) => sig.every((v, i) => b[at + i] === v);

export function matchesKind(b: Uint8Array, kind: FileKind): boolean {
  if (kind === "pdf") return startsWith(b, [0x25, 0x50, 0x44, 0x46, 0x2d]);                     // %PDF-
  if (kind === "image") {
    return startsWith(b, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])                      // PNG
      || startsWith(b, [0xff, 0xd8, 0xff])                                                       // JPEG
      || (startsWith(b, [0x52, 0x49, 0x46, 0x46]) && startsWith(b, [0x57, 0x45, 0x42, 0x50], 8)) // WebP
      || startsWith(b, [0x47, 0x49, 0x46, 0x38]);                                                // GIF
  }
  return startsWith(b, [0x66, 0x74, 0x79, 0x70], 4)                                              // MP4 ("ftyp")
    || startsWith(b, [0x1a, 0x45, 0xdf, 0xa3]);                                                  // WebM / Matroska
}
