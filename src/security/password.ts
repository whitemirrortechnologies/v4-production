// Password policy for sign-up, reset and change. Pure functions: safe to import anywhere.
// Also set the same minimum length in Supabase (Authentication -> Providers -> Email) and turn on
// "Prevent use of leaked passwords" (Pro plan) so the dashboard and this code agree.

export const PASSWORD_MIN = 12;
export const PASSWORD_MAX = 128;

const COMMON = new Set(
  (
    "password passw0rd password1 password12 password123 password1234 123456789012 1234567890123 qwertyuiopas qwerty123456 " +
    "iloveyou1234 administrator admin1234567 letmein12345 welcome12345 welcome1234 abc123456789 111111111111 000000000000 " +
    "changeme1234 changemenow1 football1234 monkey123456 dragon123456 sunshine1234 princess1234 master123456 login1234567 " +
    "passwordpassword qwertyqwerty 123456123456 zaq12wsxcde3 1q2w3e4r5t6y trustno1trustno1 v4v4v4v4v4v4 cat2026cat2026"
  ).split(" "),
);

/** Returns a user-facing problem with the password, or null if it is acceptable. */
export function passwordProblem(password: string, ctx: { email?: string | null; name?: string | null } = {}): string | null {
  if (password.length < PASSWORD_MIN) return `Use at least ${PASSWORD_MIN} characters.`;
  if (password.length > PASSWORD_MAX) return `Use at most ${PASSWORD_MAX} characters.`;
  const lower = password.toLowerCase();
  if (COMMON.has(lower) || /^(.)\1+$/.test(password)) return "That password is too common. Choose something less guessable.";
  if (new Set(lower).size < 5) return "Use a wider mix of characters.";
  const local = ctx.email?.split("@")[0]?.toLowerCase();
  if (local && local.length >= 4 && lower.includes(local)) return "Your password should not contain your email.";
  const first = ctx.name?.trim().split(/\s+/)[0]?.toLowerCase();
  if (first && first.length >= 4 && lower.includes(first)) return "Your password should not contain your name.";
  return null;
}
