import { randomInt } from "node:crypto";

// Recovery code format (pure). Used by recovery.ts.

export const ALPHABET = "abcdefghjkmnpqrstuvwxyz23456789"; // no 0/o/1/i/l
export const COUNT = 10;

export const newCode = () => {
  let s = "";
  for (let i = 0; i < 10; i++) s += ALPHABET[randomInt(ALPHABET.length)];
  return `${s.slice(0, 5)}-${s.slice(5)}`;
};

/** Accepts the code with or without the dash, any case, stray spaces. Returns null if it cannot be a code. */
export function normalizeRecoveryCode(input: FormDataEntryValue | null): string | null {
  const raw = String(input ?? "").toLowerCase().replace(/[\s-]+/g, "");
  if (raw.length !== 10 || [...raw].some((c) => !ALPHABET.includes(c))) return null;
  return `${raw.slice(0, 5)}-${raw.slice(5)}`;
}
