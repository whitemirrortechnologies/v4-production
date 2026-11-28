// Restore drill: checks a backup file's checksum and structure. Changes nothing.
//   npm run backup:verify -- backups/v4-backup-<date>.json
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";

const file = process.argv[2];
if (!file || !existsSync(file)) { console.error("Usage: npm run backup:verify -- <backup.json>"); process.exit(2); }
const text = readFileSync(file, "utf8");
const sha = createHash("sha256").update(text).digest("hex");
const sumFile = `${file}.sha256`;
const expected = existsSync(sumFile) ? readFileSync(sumFile, "utf8").split(/\s+/)[0] : null;
let ok = true;
const say = (pass, msg) => { console.log(`${pass ? "PASS" : "FAIL"}  ${msg}`); if (!pass) ok = false; };

say(expected !== null, "checksum file present");
say(expected === sha, "SHA-256 matches");
let data;
try { data = JSON.parse(text); } catch { say(false, "file is valid JSON"); process.exit(1); }
say(true, "file is valid JSON");
say(data.source === "supabase" && data.tables && typeof data.tables === "object", "has a tables object");
for (const t of ["profiles", "courses", "questions", "orders", "enrollments", "test_attempts"]) say(Array.isArray(data.tables?.[t]), `table "${t}" present (${data.tables?.[t]?.length ?? 0} rows)`);
say((data.tables?.profiles ?? []).some((p) => p.role === "admin"), "contains at least one admin");
console.log(ok ? "\nBackup verified. Nothing was changed." : "\nBackup verification FAILED");
process.exit(ok ? 0 : 1);
