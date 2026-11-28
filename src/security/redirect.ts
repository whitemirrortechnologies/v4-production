// One definition of "a safe same-site path" for every `next` parameter (login, signup, MFA, auth callback).
// Accepts only a path that starts with a single "/" and has no backslash, tab, newline or other control character
// (browsers treat "/\evil.com" and "/<tab>/evil.com" as "//evil.com", a different site).
const SAFE_PATH = /^\/(?!\/)[^\\\u0000-\u001f\u007f]*$/;

export function safePath(value: unknown, fallback = "/app"): string {
  return typeof value === "string" && SAFE_PATH.test(value) ? value : fallback;
}
