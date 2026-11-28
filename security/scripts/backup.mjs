// Full export of every V4 table with a checksum, using the Supabase service-role key.
//   npm run backup
// Supabase Pro also takes daily automatic backups; this script is the off-site copy you control.
// Backups contain user data: keep them private and encrypted at rest. Never commit them.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

function loadEnv(file) {
  if (!existsSync(file)) return;
  for (const line of readFileSync(file, "utf8").split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && !(m[1] in process.env)) process.env[m[1]] = m[2].replace(/^['"]|['"]$/g, "");
  }
}
loadEnv(".env.local");
loadEnv(".env");

// Order does not matter for a backup; the list is every table created by the migrations.
export const TABLES = [
  "exams", "syllabus_sections", "topics", "profiles", "courses", "course_subjects", "course_modules", "course_chapters",
  "lectures", "chapter_topics", "question_groups", "questions", "question_options", "question_keys", "tests", "test_sections",
  "test_questions", "test_series", "test_series_tests", "course_tests", "products", "bundle_items", "coupons", "coupon_products",
  "orders", "coupon_redemptions", "enrollments", "test_attempts", "test_responses", "practice_sessions", "practice_answers",
  "question_bookmarks", "question_reports", "lecture_progress", "lecture_doubts", "doubt_replies", "audit_log", "security_events",
];

const url = process.env.NEXT_PUBLIC_SUPABASE_URL?.replace(/\/+$/, "");
const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
if (!url || !key) throw new Error("Set NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY (in .env.local or the environment).");

const dir = process.env.V4_BACKUP_DIR || "backups";
mkdirSync(dir, { recursive: true });
const tables = {};
for (const t of TABLES) {
  const rows = [];
  for (let from = 0; ; from += 1000) {
    const res = await fetch(`${url}/rest/v1/${t}?select=*`, { headers: { apikey: key, Authorization: `Bearer ${key}`, Range: `${from}-${from + 999}`, "Range-Unit": "items" } });
    if (res.status === 404) break; // table not created yet
    if (!res.ok) throw new Error(`Export of ${t} failed: HTTP ${res.status}`);
    const page = await res.json();
    rows.push(...page);
    if (page.length < 1000) break;
  }
  tables[t] = rows;
}
const backup = { createdAt: new Date().toISOString(), source: "supabase", tables };
const out = path.join(dir, `v4-backup-${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
const text = JSON.stringify(backup);
writeFileSync(out, text, { mode: 0o600 });
const sha = createHash("sha256").update(text).digest("hex");
writeFileSync(`${out}.sha256`, `${sha}  ${path.basename(out)}\n`);
const count = Object.values(tables).reduce((n, r) => n + r.length, 0);
console.log(`Backup written: ${out}\nRecords: ${count} across ${Object.keys(tables).length} tables\nSHA-256: ${sha}`);
