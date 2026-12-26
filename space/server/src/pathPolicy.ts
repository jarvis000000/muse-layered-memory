import { posix } from "node:path";

/**
 * Single source of truth for which home-relative paths the memory space
 * may name, which of them are read-only executable scripts, and what a
 * legal backup filename looks like. Shared by actions.ts (snapshot
 * schema + every write entry point) and privileged.ts (live inventory +
 * reads) so the two sides can never drift apart. Keep the inventory in
 * sync with tools/collect_memory_snapshot.py (Python collector).
 *
 * Canonical managed paths are "~/<rel>" where <rel> is home-relative,
 * POSIX-separated, already normalized, and inside the inventory below.
 *
 * INVENTORY CONTRACT (three sides must agree — this file,
 * tools/collect_memory_snapshot.py, tools/apply_write_queue.py):
 * STATIC inventory only. A path routed from MEMORY.md but outside
 * isInventoried() below is NOT collected into snapshots, NOT
 * displayed, and NOT writable through the queue; routing alone never
 * expands the inventory. To manage a new location, add it to the
 * static lists/patterns on all three sides in the same change.
 * (Chosen over "routed = inventoried": a routing-table edit must not
 * silently authorize reading/writing arbitrary home paths.)
 */

export const MANAGED_ROOT = [
  "MEMORY.md",
  "IDENTITY.md",
  "USER.md",
  "SOUL.md",
  "AGENTS.md",
  "HEARTBEAT.md",
  "TOOLS.md",
  "PROACTIVE_PREFERENCES.md",
];

/** Executable scripts + their guard files. Owner decision (1.3,方案 A):
    execution-class scripts are read-only in the space — listed and
    viewable, but saveFile refuses to save them. */
export const SCRIPT_EXTRA = [
  "hooks/scripts/side-chat-memory-daily-cleanup.sh",
  "hooks/scripts/memory-architecture-audit.sh",
  "hooks/scripts/memory-pending-push-watch.sh",
  "hooks/scripts/memory-snapshot-daily.sh",
  "hooks/scripts/memory-repo-update-check.sh",
  "workspace/memory-tools/memory_audit.py",
  "workspace/memory-tools/apply_write_queue.py",
  "workspace/memory-tools/check_update.py",
  "workspace/memory-tools/collect_memory_snapshot.py",
  "workspace/memory-tools/backup_retention.py",
  "workspace/memory-tools/find_duplicates.py",
  "workspace/side-chat-memory-guard/README.md",
  "workspace/side-chat-memory-guard/authorized-hashes.txt",
];

/** Exact extra inventory files (glob categories are matched by pattern). */
export const EXTRA_EXACT = [
  "workspace/system/system_prompt.md",
  "assets/onboarding_tour/memory_import.md",
  "hooks/definitions/side-chat-memory-daily-cleanup.json",
  "hooks/definitions/memory-architecture-audit.json",
  "hooks/definitions/memory-pending-push-watch.json",
  "hooks/definitions/memory-snapshot-daily.json",
  "hooks/definitions/memory-repo-update-check.json",
  "hooks/logs/side-chat-memory-daily-cleanup.jsonl",
  "hooks/logs/memory-architecture-audit.jsonl",
  "hooks/logs/memory-pending-push-watch.jsonl",
  "hooks/logs/memory-snapshot-daily.jsonl",
  "hooks/logs/memory-repo-update-check.jsonl",
  "workspace/memory-tools/pending-push.json",
  "hooks/state/baseline-hashes.txt",
  "hooks/state/candidates.json",
  "hooks/state/last-scan-date",
  ".hermes/memories/MEMORY.md",
  ".hermes/memories/USER.md",
  ".hermes/SOUL.md",
  "config/skills.yaml",
  "config/home.yaml",
  "config/workspace-state.json",
  "user/voice_lifecycle.json",
  ".MEMORY.md.new",
  "workspace/your_files/memory-system-reuse-guide.md",
  "workspace/ts-spaces/memory-manager/tools/collect_memory_snapshot.py",
  "workspace/ts-spaces/memory-manager/tools/backup_retention.py",
  "workspace/ts-spaces/memory-manager/tools/apply_write_queue.py",
];

// Unicode-aware segment: topic/docs filenames may be CJK etc. (the
// Python collector's glob + \w are Unicode-aware; ASCII-only \w here
// would reject a whole snapshot over one Chinese filename).
const SEG = "[\\p{L}\\p{N}_@.:-]";
export const EXTRA_PATTERNS: RegExp[] = [
  new RegExp(`^docs/(?:${SEG}+/)*${SEG}+\\.md$`, "u"),
  new RegExp(`^dreams/(?:${SEG}+/)*${SEG}+\\.md$`, "u"),
  new RegExp(`^workspace/self_improvement/${SEG}+/NOTES\\.md$`, "u"),
  new RegExp(`^workspace/custom-skills/${SEG}+/(SKILL\\.md|skill\\.yaml)$`, "u"),
  new RegExp(`^workspace/goals/${SEG}+/GOAL\\.md$`, "u"),
  /^workspace\/cron\.d\/minutely\/heartbeat[\w@.:-]*\.md$/,
  /^workspace\/cron\.d\/minutely\/memory-pending-push-check[\w@.:-]*\.md$/,
  /^workspace\/cron\.d\/daily\/memory-manager-[\w@.:-]*\.md$/,
  new RegExp(`^\\.hermes/pending/memory/${SEG}+\\.json$`, "u"),
];

function isManagedMd(rel: string): boolean {
  if (MANAGED_ROOT.includes(rel)) return true;
  if (/^memory\/topics\/[\p{L}\p{N}_.-]+\.md$/u.test(rel)) return true;
  if (/^memory\/people\/[\p{L}\p{N}_.-]+\.md$/u.test(rel)) return true;
  if (/^memory\/groups\/[\p{L}\p{N}_.-]+\.md$/u.test(rel)) return true;
  if (/^memory\/\d{4}-\d{2}-\d{2}\.md$/.test(rel)) return true;
  return false;
}

/**
 * Is this home-relative path inside the STATIC managed inventory?
 * Accepts the path with or without the "~/" prefix. Being routed
 * from MEMORY.md or present in a snapshot does NOT make a path
 * inventoried (see inventory contract at the top). Pure inventory
 * check — callers that accept external input should go through
 * normalizeManagedPath, which also rejects traversal /
 * non-normalized forms.
 */
export function isInventoried(input: string): boolean {
  const rel = input.startsWith("~/") ? input.slice(2) : input;
  if (!rel || rel.includes("..")) return false;
  if (isManagedMd(rel)) return true;
  if (SCRIPT_EXTRA.includes(rel) || EXTRA_EXACT.includes(rel)) return true;
  return EXTRA_PATTERNS.some((re) => re.test(rel));
}

/**
 * Execution-class script (read-only in the space): everything in
 * SCRIPT_EXTRA plus script extras elsewhere in the inventory (the
 * collector / backup-retention .py tools), i.e. any inventoried
 * .sh/.py. Ordinary memory text stays editable.
 */
export function isReadonlyScriptPath(input: string): boolean {
  const rel = input.startsWith("~/") ? input.slice(2) : input;
  if (SCRIPT_EXTRA.includes(rel)) return true;
  return /\.(sh|py)$/.test(rel) && isInventoried(rel);
}

/**
 * Validate + canonicalize an externally supplied managed path.
 * Returns the canonical "~/<rel>" form, or null when the input is not
 * an inventoried path in already-normalized form:
 * - a leading "~/" is stripped; absolute paths ("/…") are rejected;
 * - NUL / control characters and backslashes are rejected;
 * - any ".." (or "." / empty) segment is rejected — posix.normalize
 *   must reproduce the input exactly, so "a//b", "a/./b", "a/../b"
 *   and trailing slashes never pass;
 * - the result must be inside the inventory above. Being present in a
 *   stored snapshot is NOT sufficient on its own.
 */
export function normalizeManagedPath(input: string): string | null {
  if (typeof input !== "string") return null;
  if (input.length === 0 || input.length > 300) return null;
  // NUL / C0+C1 control characters (incl. tab/newline) never belong in
  // a managed path; surrounding whitespace is not trimmed away silently.
  if (/[\u0000-\u001f\u007f-\u009f]/.test(input)) return null;
  if (input !== input.trim()) return null;
  if (input.includes("\\")) return null;
  const rel = input.startsWith("~/") ? input.slice(2) : input;
  if (!rel || rel.startsWith("/") || rel.startsWith("~")) return null;
  const segments = rel.split("/");
  if (segments.some((s) => s === "" || s === "." || s === "..")) return null;
  if (posix.normalize(rel) !== rel) return null;
  if (!isInventoried(rel)) return null;
  return `~/${rel}`;
}

/* ---------------- 记忆备份命名 ----------------
   Backup names: <relative path, "/" encoded as "__">.<stamp>.<kind>.bak
   where <stamp> is YYYYMMDD-HHMMSS-ffffff (UTC, microsecond-ish suffix
   so two backups in the same second cannot overwrite each other) or a
   random suffix. Names may contain Unicode letters/digits (e.g. a
   Chinese topic filename), but never ".." or a path separator. */

export const BACKUP_NAME_RE = /^\.?[\p{L}\p{N}_][\p{L}\p{N}_.-]*$/u;

export function isAllowedBackupName(name: string): boolean {
  return (
    typeof name === "string" &&
    name.length > 0 &&
    name.length <= 255 &&
    BACKUP_NAME_RE.test(name) &&
    !name.includes("..")
  );
}

/**
 * A backup entry as carried in a snapshot: legal backup name, and a
 * sourcePath that is either "" (unrecognized origin) or a canonical
 * inventoried managed path.
 */
export function isAllowedSnapshotBackup(
  name: string,
  sourcePath: string,
): boolean {
  if (!isAllowedBackupName(name)) return false;
  if (!sourcePath) return true;
  return normalizeManagedPath(sourcePath) === sourcePath;
}

/**
 * Build a backup filename for a managed relative path. The stamp is
 * UTC YYYYMMDD-HHMMSS-ffffff; the 6-digit fraction is the millisecond
 * part plus an incrementing tail so same-second backups of the same
 * file do not collide/overwrite.
 */
let lastBackupStampMs = -1;
let backupStampCounter = 0;

export function makeBackupName(
  rel: string,
  kind = "pre-edit",
  now: Date = new Date(),
): string {
  const p = (n: number, w = 2) => String(n).padStart(w, "0");
  // Same-millisecond calls get an incrementing microsecond tail so
  // names stay unique within the process instead of relying on luck.
  if (now.getTime() === lastBackupStampMs) backupStampCounter += 1;
  else {
    lastBackupStampMs = now.getTime();
    backupStampCounter = Math.floor(Math.random() * 100);
  }
  const fraction =
    now.getUTCMilliseconds() * 1000 + (backupStampCounter % 1000);
  const stamp =
    `${now.getUTCFullYear()}${p(now.getUTCMonth() + 1)}${p(now.getUTCDate())}` +
    `-${p(now.getUTCHours())}${p(now.getUTCMinutes())}${p(now.getUTCSeconds())}` +
    `-${p(fraction, 6)}`;
  return `${rel.replaceAll("/", "__")}.${stamp}.${kind}.bak`;
}

/**
 * Original relative path guessed from a backup name, or "" when
 * unrecognized. Understands the current naming
 * (<enc>.<YYYYMMDD-HHMMSS-ffffff|random>.<kind>.bak), the previous
 * second-precision naming (<enc>.<YYYYMMDD-HHMMSS>.<kind>.bak) and the
 * older page-edit naming (<name>-YYYY-MM-DD[-HH-MM-SS]-page-edit.md).
 */
export function guessSourceName(name: string): string {
  const patterns: Array<[RegExp, (m: RegExpExecArray) => string]> = [
    // Current + previous: encoded rel path + stamp (+fraction/random) + kind.bak
    [
      /^(.+)\.\d{8}-\d{6}(?:-[\p{L}\p{N}]+)?\.[\p{L}\p{N}-]+\.bak$/u,
      (m) => (m[1] ?? "").replaceAll("__", "/"),
    ],
    // Encoded rel path + random suffix + kind.bak (no timestamp).
    [
      /^(.+)\.[\p{L}\p{N}]+\.[\p{L}\p{N}-]+\.bak$/u,
      (m) => (m[1] ?? "").replaceAll("__", "/"),
    ],
    [/^(.+)-\d{4}-\d{2}-\d{2}(?:-\d{2}-\d{2}-\d{2})?-page-edit\.md$/, (m) => `${m[1]}.md`],
    [/^(.+)-\d{4}-\d{2}-\d{2}-.+\.md$/, (m) => `${m[1]}.md`],
    [/^(.+)-\d{4}-\d{2}-\d{2}\.md$/, (m) => `${m[1]}.md`],
  ];
  for (const [re, build] of patterns) {
    const m = re.exec(name);
    if (m) return build(m);
  }
  return "";
}
