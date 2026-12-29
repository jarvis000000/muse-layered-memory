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
 * STATIC inventory below, plus the owner's custom additions from the
 * 盘点范围 panel (app_state inventory_scope, synced to
 * inventory-scope.json for the collector). Callers that validate
 * externally supplied paths pass the effective scope
 * (effectiveInventoryScope) in: a custom `added` .md file, or a .md
 * file under a custom `added` directory, is inventoried; anything
 * else outside the static lists is not. A path routed from MEMORY.md
 * but outside that union is NOT collected into snapshots, NOT
 * displayed, and NOT writable through the queue; routing alone never
 * expands the inventory. removedDefaults shrink COLLECTION on the
 * next run and WRITABILITY immediately (isRemovedDefaultPath: the
 * server refuses save/delete for a removed default exactly like
 * apply_write_queue.py does, MEMORY.md excepted), but they never
 * shrink snapshot-import validation, so a snapshot still carrying
 * a just-removed default file imports cleanly (the file simply
 * disappears from the next collection). Deleting a CUSTOM entry
 * likewise never invalidates a whole snapshot: the entry stays in
 * the VALIDATION scope for a grace window (retiredCustom in
 * actions.ts, import/read only) and import filters any remaining
 * out-of-scope entries instead of rejecting the snapshot — but
 * writability (save/delete/delete-lines) consults only the current
 * scope (static unremoved + state.added), never retiredCustom, so
 * deleting a custom entry revokes write permission immediately.
 * To manage a new
 * location permanently, add it to the static lists/patterns on all
 * three sides in the same change. (Chosen over "routed =
 * inventoried": a routing-table edit must not silently authorize
 * reading/writing arbitrary home paths.)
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

/** L0 standing files (root-owned in production; only the Muse file
    tools may write them, so write-queue receipts for these get the
    strengthened backup-note validation in actions.ts): the managed
    root files plus the system base-prompt snapshot. */
export const L0_REL_PATHS: readonly string[] = [
  ...MANAGED_ROOT,
  "workspace/system/system_prompt.md",
];

/** Is this path (with or without "~/") an L0 standing file? */
export function isL0Path(input: string): boolean {
  const rel = input.startsWith("~/") ? input.slice(2) : input;
  return L0_REL_PATHS.includes(rel);
}

/**
 * Does a write-queue receipt note name a timestamped backup of `rel`
 * (home-relative, no "~/")? Required shape, matching both
 * apply_write_queue.py and the file-tool fallback contract:
 *   backups/<rel with "/" encoded as "__">.<YYYYMMDD-HHMMSS[-fraction]>
 *     .(pre-edit|pre-delete|pre-delete-lines).bak
 * A bare backups/<anything>.bak (no timestamp, wrong source file, or
 * a non-backup suffix) does NOT satisfy this — that is the point:
 * an L0 fallback receipt must prove a real, freshly-named backup of
 * that exact file, not just mention some .bak name.
 */
export function hasTimestampedBackupNote(note: string, rel: string): boolean {
  if (!note || !rel) return false;
  const encoded = rel.replaceAll("/", "__").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(
    `backups/${encoded}\\.\\d{8}-\\d{6}(?:-[\\p{L}\\p{N}]+)?\\.` +
      `(?:pre-edit|pre-delete|pre-delete-lines)\\.bak`,
    "u",
  );
  return re.test(note);
}

/** Executable scripts + their guard files. Owner decision (1.3,方案 A):
    execution-class scripts are read-only in the space — listed and
    viewable, but saveFile refuses to save them. */
/** Memory-scheme hook scripts incl. platform "-2" registration copies
    (hooks.update may point script_path at <id>-2.sh): inventoried
    read-only like the canonical names, so a stale space snapshot can
    never queue-save/delete them back over the deployed scripts. */
export const HOOK_SCRIPT_PATTERN =
  /^hooks\/scripts\/(?:side-chat-memory-daily-cleanup|memory-architecture-audit|memory-pending-push-watch|memory-snapshot-daily|memory-repo-update-check)(?:-2)?\.sh$/;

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
  "workspace/memory-tools/evidence_log.py",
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
  "hooks/state/side-chat-memory-daily-cleanup-baseline-hashes.txt",
  "hooks/state/candidates.json",
  "hooks/state/side-chat-memory-daily-cleanup-last-scan-date", "hooks/state/memory-architecture-audit-last-scan-date",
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
  // Actual space slug (e.g. ji-yi-guan-li), not only canonical
  // memory-manager: the ts-spaces copy tools are inventoried
  // readonly under whatever slug the deployment carries.
  /^workspace\/ts-spaces\/[\w-]+\/tools\/(collect_memory_snapshot|backup_retention|apply_write_queue)\.py$/,
  /^workspace\/cron\.d\/daily\/memory-manager-[\w@.:-]*\.md$/,
  new RegExp(`^\\.hermes/pending/memory/${SEG}+\\.json$`, "u"),
];

/** Per-chat evidence log filename (memory/evidence-<id>.md). ONE
    charset everywhere — letters, numbers, combining marks (\p{M},
    e.g. decomposed accents in a chat id), "_" and "-" — shared by
    the inventory, the readonly guard, the privileged live listing
    and the restriction scan exclusion, so a name one side lists is
    never writable/scannable on another. */
export const EVIDENCE_LOG_NAME_RE = /^evidence-[\p{L}\p{N}\p{M}_-]+\.md$/u;

export function isEvidenceLogName(name: string): boolean {
  return EVIDENCE_LOG_NAME_RE.test(name);
}

/** Is this path (with or without "~/") a per-chat evidence log? */
export function isEvidenceLogPath(input: string): boolean {
  const rel = input.startsWith("~/") ? input.slice(2) : input;
  return rel.startsWith("memory/") && isEvidenceLogName(rel.slice("memory/".length));
}

function isManagedMd(rel: string): boolean {
  if (MANAGED_ROOT.includes(rel)) return true;
  if (/^memory\/topics\/[\p{L}\p{N}_.-]+\.md$/u.test(rel)) return true;
  if (/^memory\/people\/[\p{L}\p{N}_.-]+\.md$/u.test(rel)) return true;
  if (/^memory\/groups\/[\p{L}\p{N}_.-]+\.md$/u.test(rel)) return true;
  if (/^memory\/materials\/[\p{L}\p{N}_.-]+\.md$/u.test(rel)) return true;
  if (/^memory\/\d{4}-\d{2}-\d{2}\.md$/.test(rel)) return true;
  if (isEvidenceLogPath(rel)) return true;
  return false;
}

/** One entry of the effective inventory scope (see
    effectiveInventoryScope at the bottom): defaults minus
    removedDefaults, plus the owner's custom additions. Validation
    only ever consults the `source: "custom"` entries — a default
    entry missing from the list (removedDefaults) does NOT make its
    paths invalid. Treat the list as immutable: validated custom
    entries are cached per list identity. */
export interface EffectiveScopeEntry {
  path: string;
  kind: InventoryScopeKind;
  source: "default" | "custom";
  label: string;
  readonly: boolean;
}

const validatedCustomCache = new WeakMap<
  readonly EffectiveScopeEntry[],
  CustomScopeEntry[]
>();

/** Custom entries of an effective-scope list, re-validated as if the
    owner had just typed them: a tampered/stale app_state entry that
    points into a script/guard read-only zone, a secret/hidden path,
    or a default-covered location never widens validation. */
function validatedCustomEntries(
  scopeEntries: readonly EffectiveScopeEntry[],
): CustomScopeEntry[] {
  const cached = validatedCustomCache.get(scopeEntries);
  if (cached) return cached;
  const out: CustomScopeEntry[] = [];
  for (const e of scopeEntries) {
    if (e.source !== "custom" || e.readonly) continue;
    if (e.kind !== "file" && e.kind !== "dir") continue;
    const v = validateCustomScopeEntry(
      e.kind === "dir" ? `${e.path}/` : e.path,
    );
    if (v.ok && v.entry.path === e.path && v.entry.kind === e.kind) {
      out.push(v.entry);
    }
  }
  validatedCustomCache.set(scopeEntries, out);
  return out;
}

/** Is `rel` a .md file the owner's custom scope additions cover —
    the added file itself, or any .md under an added directory?
    Script/guard read-only files and secret segments are never
    covered, even under a custom directory (the collector prunes
    those too, so they can never legitimately appear). */
function isCustomScopeMd(
  rel: string,
  scopeEntries?: readonly EffectiveScopeEntry[],
): boolean {
  if (!scopeEntries || scopeEntries.length === 0) return false;
  if (!/\.md$/i.test(rel)) return false;
  if (SCRIPT_EXTRA.includes(rel)) return false;
  if (
    rel
      .split("/")
      .some(
        (seg) =>
          seg.startsWith(".") ||
          SECRET_SEGMENTS.has(seg) ||
          SECRET_NAME_RE.test(seg),
      )
  ) {
    return false;
  }
  for (const entry of validatedCustomEntries(scopeEntries)) {
    if (entry.kind === "file" && rel === entry.path) return true;
    if (entry.kind === "dir" && rel.startsWith(`${entry.path}/`)) return true;
  }
  return false;
}

/**
 * Is this home-relative path inside the managed inventory — the
 * STATIC inventory, or a custom-added .md file/dir from the
 * effective scope when one is passed?
 * Accepts the path with or without the "~/" prefix. Being routed
 * from MEMORY.md or present in a snapshot does NOT make a path
 * inventoried (see inventory contract at the top). Pure inventory
 * check — callers that accept external input should go through
 * normalizeManagedPath, which also rejects traversal /
 * non-normalized forms. removedDefaults never shrink this check:
 * static paths stay valid even when absent from `scopeEntries`.
 */
export function isInventoried(
  input: string,
  scopeEntries?: readonly EffectiveScopeEntry[],
): boolean {
  const rel = input.startsWith("~/") ? input.slice(2) : input;
  if (!rel || rel.includes("..")) return false;
  if (isManagedMd(rel)) return true;
  if (SCRIPT_EXTRA.includes(rel) || EXTRA_EXACT.includes(rel)) return true;
  if (HOOK_SCRIPT_PATTERN.test(rel)) return true;
  if (EXTRA_PATTERNS.some((re) => re.test(rel))) return true;
  return isCustomScopeMd(rel, scopeEntries);
}

/**
 * Execution-class script (read-only in the space): everything in
 * SCRIPT_EXTRA, ANY hooks/scripts/*.sh (the five scheme hooks, their
 * platform "-2" registration copies, and any other hook script a
 * stale queue/snapshot might name), ANY workspace/memory-tools/*.py
 * tool, .sh/.py under hooks/ or a tools/ directory (the ts-spaces
 * space-copy tools), the whole side-chat guard directory, and
 * per-chat evidence logs. This mirrors is_script_rel in
 * apply_write_queue.py and is deliberately BROADER than the display
 * inventory: being readonly here never makes a path inventoried
 * (normalizeManagedPath still rejects non-inventoried scripts), it
 * only ensures every write path — entry points, the enqueueWriteOp
 * central guard, flush filtering, receipts, snapshot overlay —
 * refuses to write these files back over the deployed copies.
 * Ordinary memory text stays editable. Custom scope additions are
 * .md-only and can never cover a script/guard path
 * (validateCustomScopeEntry + isCustomScopeMd), so no scope edit
 * makes a script writable.
 */
export function isReadonlyScriptPath(input: string): boolean {
  const rel = input.startsWith("~/") ? input.slice(2) : input;
  if (SCRIPT_EXTRA.includes(rel) || HOOK_SCRIPT_PATTERN.test(rel)) return true;
  // Per-chat evidence logs are script-written流水: display-only.
  if (isEvidenceLogPath(rel)) return true;
  // Guard directory: README + authorized hashes are in SCRIPT_EXTRA,
  // but no file in the guard zone is ever queue-writable.
  if (rel.startsWith("workspace/side-chat-memory-guard/")) return true;
  if (/^hooks\/scripts\/[^/]+\.sh$/.test(rel)) return true;
  if (
    /\.(sh|py)$/.test(rel) &&
    (rel.startsWith("workspace/memory-tools/") ||
      rel.startsWith("hooks/") ||
      rel.includes("/tools/") ||
      isInventoried(rel))
  ) {
    return true;
  }
  return false;
}

/** Write-queue kinds that name a file target and must never land on
    a readonly script/tool path. */
export const READONLY_WRITE_KINDS = new Set([
  "save-file",
  "delete-file",
  "delete-lines",
]);

/** Owner/agent-facing refusal for a readonly write target. The
    deploy direction is part of the message on purpose: whoever
    reads it (UI preview, receipt problem, dispatch summary) is told
    the only legitimate fix direction. */
export function readonlyWriteError(targets: string[]): string {
  return `执行类脚本/工具文件只读，不可通过写队列落盘：${targets.join("、")}（已拒绝/取消，不会重试；部署脚本只能从仓库源码同步到 ~/hooks/scripts 与 ~/workspace/memory-tools，禁止从空间快照、ts-spaces 空间副本或备份回写恢复，审计 drift 修复方向固定 repo→deployed）`;
}

/**
 * Readonly targets named by a save/delete/delete-lines payload
 * (stages/items/files shapes included), plus the dedupeKey fallback
 * (save-file:<path> / delete-file:<path>) so a missing or malformed
 * payload cannot hide its target. Empty for other kinds and for
 * ordinary memory files. Pure: shared by every server write stage
 * (enqueue guard, flush filter, batch hand-out, receipt validation,
 * snapshot overlay) so they can never disagree.
 */
export function readonlyWriteTargets(
  kind: string,
  payload: unknown,
  dedupeKey = "",
): string[] {
  if (!READONLY_WRITE_KINDS.has(kind)) return [];
  const paths: string[] = [];
  const add = (v: unknown) => {
    if (typeof v === "string" && v) paths.push(v);
  };
  if (payload && typeof payload === "object" && !Array.isArray(payload)) {
    const p = payload as Record<string, unknown>;
    add(p.path);
    for (const key of ["stages", "items", "files"] as const) {
      const list = p[key];
      if (!Array.isArray(list)) continue;
      for (const entry of list) {
        if (entry && typeof entry === "object") {
          add((entry as Record<string, unknown>).path);
          const items = (entry as Record<string, unknown>).items;
          if (Array.isArray(items)) {
            for (const it of items) {
              if (it && typeof it === "object")
                add((it as Record<string, unknown>).path);
            }
          }
        }
      }
    }
  }
  const prefix = `${kind}:`;
  if (dedupeKey.startsWith(prefix)) add(dedupeKey.slice(prefix.length));
  return [...new Set(paths.filter((p) => isReadonlyScriptPath(p)))];
}

/**
 * Validate + canonicalize an externally supplied managed path.
 * Returns the canonical "~/<rel>" form, or null when the input is not
 * an inventoried path in already-normalized form:
 * - a leading "~/" is stripped; absolute paths ("/…") are rejected;
 * - NUL / control characters and backslashes are rejected;
 * - any ".." (or "." / empty) segment is rejected, so "a//b",
 *   "a/./b", "a/../b" and trailing slashes never pass (segment checks
 *   imply normalized form; no node:path import — action code must not
 *   import host modules);
 * - the result must be inside the inventory above (static, plus
 *   custom-added .md paths when `scopeEntries` — the effective
 *   inventory scope — is passed). Being present in a stored snapshot
 *   is NOT sufficient on its own.
 */
export function normalizeManagedPath(
  input: string,
  scopeEntries?: readonly EffectiveScopeEntry[],
): string | null {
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
  if (!isInventoried(rel, scopeEntries)) return null;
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
 * inventoried managed path (custom-added .md sources included when
 * the effective scope is passed).
 */
export function isAllowedSnapshotBackup(
  name: string,
  sourcePath: string,
  scopeEntries?: readonly EffectiveScopeEntry[],
): boolean {
  if (!isAllowedBackupName(name)) return false;
  if (!sourcePath) return true;
  return normalizeManagedPath(sourcePath, scopeEntries) === sourcePath;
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

/* ---------------- 盘点范围（默认清单 + 自定义校验） ----------------
   The owner may widen/narrow what the collector inventories from the
   盘点范围 panel. DEFAULT_INVENTORY_SCOPE below is the display form of
   the STATIC inventory above (MANAGED_ROOT + managed-md patterns +
   SCRIPT_EXTRA + EXTRA_EXACT + EXTRA_PATTERNS) and must stay aligned
   with tools/collect_memory_snapshot.py (POLICY_* lists +
   EXTRA_CATEGORIES + collect_files core): every static entry appears
   exactly once, grouped by the collector's category labels. Custom
   entries are validated here (home-relative .md file or directory,
   never script/guard read-only zones, never secrets, never already
   covered by the default scope); removing a default entry requires
   an explicit confirmation flag. The effective scope syncs to
   ~/workspace/memory-tools/inventory-scope.json via the write queue
   and applies on the NEXT collection; it changes collection/display
   only, never audit routing or memory files. */

export type InventoryScopeKind = "file" | "dir" | "pattern";

export interface DefaultScopeEntry {
  /** Stable id (the path/pattern itself); removedDefaults refers to it. */
  id: string;
  /** Home-relative path or glob pattern, no "~/" prefix. */
  path: string;
  kind: InventoryScopeKind;
  /** Collector category label this entry belongs to. */
  label: string;
  /** Script/guard read-only zone: displayed, never editable scope. */
  readonly: boolean;
}

function scopeEntry(
  path: string,
  kind: InventoryScopeKind,
  label: string,
  readonly = false,
): DefaultScopeEntry {
  return { id: path, path, kind, label, readonly };
}

export const DEFAULT_INVENTORY_SCOPE: readonly DefaultScopeEntry[] = [
  // 路由索引 + L0 常驻 + 常驻偏好（MANAGED_ROOT + system_prompt）
  scopeEntry("MEMORY.md", "file", "路由索引"),
  scopeEntry("IDENTITY.md", "file", "常驻身份与守则（L0，自动注入）"),
  scopeEntry("USER.md", "file", "常驻身份与守则（L0，自动注入）"),
  scopeEntry("SOUL.md", "file", "常驻身份与守则（L0，自动注入）"),
  scopeEntry("AGENTS.md", "file", "常驻身份与守则（L0，自动注入）"),
  scopeEntry("TOOLS.md", "file", "常驻身份与守则（L0，自动注入）"),
  scopeEntry("workspace/system/system_prompt.md", "file", "常驻身份与守则（L0，自动注入）"),
  scopeEntry("HEARTBEAT.md", "file", "常驻偏好与心跳"),
  scopeEntry("PROACTIVE_PREFERENCES.md", "file", "常驻偏好与心跳"),
  // 记忆正文（isManagedMd patterns）
  scopeEntry("memory/topics/*.md", "pattern", "主题文件"),
  scopeEntry("memory/people/*.md", "pattern", "人物页"),
  scopeEntry("memory/groups/*.md", "pattern", "群组页"),
  scopeEntry("memory/materials/*.md", "pattern", "素材详情"),
  scopeEntry("memory/????-??-??.md", "pattern", "每日流水"),
  scopeEntry("memory/evidence-*.md", "pattern", "记忆证据流水", true),
  // 系统文档 / 对齐综合（EXTRA_PATTERNS docs + dreams, EXTRA_EXACT onboarding）
  scopeEntry("docs/**/*.md", "pattern", "系统文档"),
  scopeEntry("assets/onboarding_tour/memory_import.md", "file", "系统文档"),
  scopeEntry("dreams/**/*.md", "pattern", "对齐综合与证据"),
  // 自我改进 / 自定义技能 / 目标（EXTRA_PATTERNS）
  scopeEntry("workspace/self_improvement/*/NOTES.md", "pattern", "自我改进笔记"),
  scopeEntry("workspace/custom-skills/*/SKILL.md", "pattern", "自定义技能"),
  scopeEntry("workspace/custom-skills/*/skill.yaml", "pattern", "自定义技能"),
  scopeEntry("workspace/goals/*/GOAL.md", "pattern", "目标定义"),
  // 钩子定义与状态（EXTRA_EXACT）
  scopeEntry("hooks/definitions/side-chat-memory-daily-cleanup.json", "file", "钩子定义与状态"),
  scopeEntry("hooks/definitions/memory-architecture-audit.json", "file", "钩子定义与状态"),
  scopeEntry("hooks/definitions/memory-pending-push-watch.json", "file", "钩子定义与状态"),
  scopeEntry("hooks/definitions/memory-snapshot-daily.json", "file", "钩子定义与状态"),
  scopeEntry("hooks/definitions/memory-repo-update-check.json", "file", "钩子定义与状态"),
  scopeEntry("hooks/logs/side-chat-memory-daily-cleanup.jsonl", "file", "钩子定义与状态"),
  scopeEntry("hooks/logs/memory-architecture-audit.jsonl", "file", "钩子定义与状态"),
  scopeEntry("hooks/logs/memory-pending-push-watch.jsonl", "file", "钩子定义与状态"),
  scopeEntry("hooks/logs/memory-snapshot-daily.jsonl", "file", "钩子定义与状态"),
  scopeEntry("hooks/logs/memory-repo-update-check.jsonl", "file", "钩子定义与状态"),
  scopeEntry("hooks/state/side-chat-memory-daily-cleanup-baseline-hashes.txt", "file", "钩子定义与状态"),
  scopeEntry("hooks/state/candidates.json", "file", "钩子定义与状态"),
  scopeEntry("hooks/state/side-chat-memory-daily-cleanup-last-scan-date", "file", "钩子定义与状态"),
  scopeEntry("hooks/state/memory-architecture-audit-last-scan-date", "file", "钩子定义与状态"),
  scopeEntry("workspace/memory-tools/pending-push.json", "file", "钩子定义与状态"),
  // 定时任务定义（EXTRA_PATTERNS cron.d）
  scopeEntry("workspace/cron.d/minutely/heartbeat*.md", "pattern", "定时任务定义（记忆相关）"),
  scopeEntry("workspace/cron.d/minutely/memory-pending-push-check*.md", "pattern", "定时任务定义（记忆相关）"),
  scopeEntry("workspace/cron.d/daily/memory-manager-*.md", "pattern", "定时任务定义（记忆相关）"),
  // Hermes 记忆（EXTRA_EXACT + EXTRA_PATTERNS pending）
  scopeEntry(".hermes/memories/MEMORY.md", "file", "Hermes 记忆"),
  scopeEntry(".hermes/memories/USER.md", "file", "Hermes 记忆"),
  scopeEntry(".hermes/SOUL.md", "file", "Hermes 记忆"),
  scopeEntry(".hermes/pending/memory/*.json", "pattern", "Hermes 记忆"),
  // 配置与状态 / 遗留草稿 / 方案文档（EXTRA_EXACT rest）
  scopeEntry("config/skills.yaml", "file", "配置与状态"),
  scopeEntry("config/home.yaml", "file", "配置与状态"),
  scopeEntry("config/workspace-state.json", "file", "配置与状态"),
  scopeEntry("user/voice_lifecycle.json", "file", "配置与状态"),
  scopeEntry(".MEMORY.md.new", "file", "遗留草稿"),
  scopeEntry("workspace/your_files/memory-system-reuse-guide.md", "file", "记忆方案与采集工具"),
  // 脚本与守卫（SCRIPT_EXTRA + ts-spaces 工具副本，只读区）
  ...SCRIPT_EXTRA.map((p) => scopeEntry(p, "file", "脚本与守卫", true)),
  scopeEntry("workspace/ts-spaces/memory-manager/tools/collect_memory_snapshot.py", "file", "记忆方案与采集工具", true),
  scopeEntry("workspace/ts-spaces/memory-manager/tools/backup_retention.py", "file", "记忆方案与采集工具", true),
  scopeEntry("workspace/ts-spaces/memory-manager/tools/apply_write_queue.py", "file", "记忆方案与采集工具", true),
];

export interface CustomScopeEntry {
  /** Home-relative path, no "~/" prefix, no trailing slash. */
  path: string;
  kind: "file" | "dir";
}

const SECRET_SEGMENTS = new Set([".ssh", ".aws", ".gnupg", ".netrc"]);
// Keep identical to SECRET_NAME_RE in collect_memory_snapshot.py /
// apply_write_queue.py (contract test compares the pattern text):
// .env anywhere as a dot-segment (foo.env, .env.local), .envrc,
// credential/secret/token/password substrings, key/cert-store
// extensions even with a suffix (key.pem.bak), ssh private keys
// with any suffix (id_rsa_backup), .netrc, and a bounded key/keys
// word (api-key.md, private_key.md — but not monkey.md/keyboard.md).
const SECRET_NAME_RE =
  /(\.env($|\.)|^\.envrc($|\.)|credentials?|secret|token|password|passwd|\.(pem|key|p12|pfx|keystore|jks)($|\.)|^id_(rsa|ed25519|ecdsa|dsa)($|[._-])|^\.netrc($|\.)|(^|[-_.])keys?($|[-_.]))/i;

/** Script/guard read-only directory zones (mirrors
    SCOPE_FORBIDDEN_DIRS in collect_memory_snapshot.py /
    apply_write_queue.py): a custom entry inside one, equal to one,
    or a directory that would swallow one is rejected on all three
    sides — including the ts-spaces tools copy and its ancestors. */
export const SCOPE_FORBIDDEN_DIRS = [
  "hooks/scripts",
  "workspace/side-chat-memory-guard",
  "workspace/memory-tools",
  "workspace/ts-spaces/memory-manager/tools",
];

/** Directories whose .md files the default scope already fully covers. */
const DEFAULT_COVERED_DIRS = [
  "docs",
  "dreams",
  "memory/topics",
  "memory/people",
  "memory/groups",
  "memory/materials",
];

function isUnderOrEqual(path: string, dir: string): boolean {
  return path === dir || path.startsWith(`${dir}/`);
}

/**
 * Validate one custom inventory-scope entry as typed by the owner:
 * "~/notes/foo.md" or "notes/foo.md" (file, .md only) or
 * "~/notes/" / "notes/" (directory; its .md files are collected).
 * Rejects absolute/traversal/hidden/secret paths, script & guard
 * read-only zones (the entry itself, anything under one, and any
 * directory that would swallow one), and paths the default scope
 * already covers. Returns the canonical entry or an owner-facing
 * error — never silently rewrites beyond stripping "~/".
 */
export function validateCustomScopeEntry(
  input: string,
): { ok: true; entry: CustomScopeEntry } | { ok: false; error: string } {
  const fail = (error: string) => ({ ok: false as const, error });
  if (typeof input !== "string") return fail("路径必须是文本。");
  if (input.length === 0 || input.length > 300) return fail("路径为空或过长（上限 300 字）。");
  if (/[\u0000-\u001f\u007f-\u009f]/.test(input)) return fail("路径含控制字符。");
  if (input !== input.trim()) return fail("路径首尾不要带空格。");
  if (input.includes("\\")) return fail("路径请用 / 分隔，不要用反斜杠。");
  if (input.includes("*") || input.includes("?"))
    return fail("自定义范围不支持通配符：填具体 .md 文件，或以 / 结尾的目录。");
  let rel = input.startsWith("~/") ? input.slice(2) : input;
  if (!rel || rel.startsWith("/") || rel.startsWith("~"))
    return fail("必须是 home 内的相对路径（可带 ~/ 前缀），不能是绝对路径。");
  const isDir = rel.endsWith("/");
  if (isDir) rel = rel.slice(0, -1);
  if (!rel) return fail("不能把整个 home 加入盘点范围。");
  const segments = rel.split("/");
  if (segments.some((s) => s === "" || s === "." || s === ".."))
    return fail("路径含空段、. 或 ..，请填规范化的相对路径。");
  if (segments.some((s) => SECRET_SEGMENTS.has(s) || SECRET_NAME_RE.test(s)))
    return fail("密钥/凭据路径永不纳入盘点范围。");
  if (segments.some((s) => s.startsWith(".")))
    return fail("隐藏文件/目录（. 开头）不纳入自定义范围。");
  const kind: "file" | "dir" = isDir ? "dir" : "file";
  if (kind === "file" && !/\.md$/i.test(rel))
    return fail("文件条目只支持 .md；目录请以 / 结尾（如 ~/notes/）。");
  // Script/guard read-only zones (pathPolicy判定): the entry itself,
  // anything under a script/guard file's directory tree entry, and
  // any directory that contains one.
  if (isReadonlyScriptPath(rel) || SCRIPT_EXTRA.includes(rel))
    return fail("脚本/守卫只读区不能加入自定义范围（已在默认范围只读展示）。");
  for (const script of SCRIPT_EXTRA) {
    if (isUnderOrEqual(rel, script) || (kind === "dir" && isUnderOrEqual(script, rel)))
      return fail("脚本/守卫只读区不能加入自定义范围（已在默认范围只读展示）。");
  }
  for (const dir of SCOPE_FORBIDDEN_DIRS) {
    if (isUnderOrEqual(rel, dir) || isUnderOrEqual(dir, rel))
      return fail("脚本/守卫只读区不能加入自定义范围（已在默认范围只读展示）。");
  }
  // Any actual slug's ts-spaces tools copy (and its ancestors):
  if (/^workspace\/ts-spaces(\/[\w-]+(\/tools(\/.*)?)?)?$/.test(rel))
    return fail("脚本/守卫只读区不能加入自定义范围（已在默认范围只读展示）。");
  if (kind === "file" && isInventoried(rel))
    return fail("该文件已在默认盘点范围内，无需重复添加。");
  if (
    kind === "dir" &&
    DEFAULT_COVERED_DIRS.some((d) => isUnderOrEqual(rel, d))
  )
    return fail("该目录已在默认盘点范围内，无需重复添加。");
  return { ok: true, entry: { path: rel, kind } };
}

/**
 * Validate a whole scope edit: custom additions (each entry, no
 * duplicates, no dir/file overlap) plus default removals (ids must
 * exist; any removal needs confirmRemoveDefaults=true, reported as
 * needsConfirm so the UI can ask instead of failing silently).
 */
export function validateInventoryScopeEdit(
  addedRaw: string[],
  removedDefaultIds: string[],
  confirmRemoveDefaults: boolean,
):
  | { ok: true; added: CustomScopeEntry[]; removedDefaults: string[] }
  | { ok: false; error: string; needsConfirm: boolean } {
  const fail = (error: string, needsConfirm = false) => ({
    ok: false as const,
    error,
    needsConfirm,
  });
  if (addedRaw.length > 100) return fail("自定义条目上限 100 条。");
  const added: CustomScopeEntry[] = [];
  const seen = new Set<string>();
  for (const raw of addedRaw) {
    const v = validateCustomScopeEntry(raw);
    if (!v.ok) return fail(`「${raw}」：${v.error}`);
    const key = `${v.entry.kind}:${v.entry.path}`;
    if (seen.has(key)) return fail(`「${raw}」重复添加。`);
    seen.add(key);
    added.push(v.entry);
  }
  for (const a of added) {
    for (const b of added) {
      if (a === b) continue;
      if (a.kind === "dir" && isUnderOrEqual(b.path, a.path))
        return fail(
          `「${b.path}」已被目录条目「${a.path}/」覆盖，不要重复添加。`,
        );
    }
  }
  const defaultIds = new Set(DEFAULT_INVENTORY_SCOPE.map((e) => e.id));
  const removedDefaults = [...new Set(removedDefaultIds)];
  for (const id of removedDefaults) {
    if (!defaultIds.has(id)) return fail(`默认范围条目不存在：「${id}」。`);
  }
  // Added/removed overlap parity with the Python collector/audit
  // (_scope_matches both directions): added=["memory/"] with
  // removed=["memory/topics/*.md"] used to pass here, sync to
  // inventory-scope.json, and fail the collector closed (only
  // MEMORY.md collected). Reject at edit time instead.
  for (const entry of added) {
    for (const id of removedDefaults) {
      if (scopePathsOverlap(entry.path, id)) {
        return fail(
          `自定义条目「${entry.path}${entry.kind === "dir" ? "/" : ""}」与已删除的默认范围「${id}」重叠，采集器会拒绝整份盘点范围；请先恢复该默认条目或去掉自定义条目。`,
        );
      }
    }
  }
  if (removedDefaults.length > 0 && !confirmRemoveDefaults)
    return fail(
      `删除默认范围 ${removedDefaults.length} 条需确认：下次采集起这些文件不再盘点/显示（不删文件、不影响审计路由）。`,
      true,
    );
  return { ok: true, added, removedDefaults };
}

/** Effective scope entries (defaults minus removals, plus customs),
    the exact list synced to inventory-scope.json. */
export function effectiveInventoryScope(
  added: CustomScopeEntry[],
  removedDefaults: string[],
): EffectiveScopeEntry[] {
  const removed = new Set(removedDefaults);
  return [
    ...DEFAULT_INVENTORY_SCOPE.filter((e) => !removed.has(e.id)).map((e) => ({
      path: e.path,
      kind: e.kind,
      source: "default" as const,
      label: e.label,
      readonly: e.readonly,
    })),
    ...added.map((e) => ({
      path: e.path,
      kind: e.kind,
      source: "custom" as const,
      label: "自定义",
      readonly: false,
    })),
  ];
}

/** Glob (default-scope pattern) to RegExp: double-star crosses
    directories (double-star-slash also matches zero directories),
    single star and question mark stay within one segment.
    Mirrors _scope_glob_re in the Python sides. */
export function scopeGlobRegExp(pattern: string): RegExp {
  let out = "";
  let i = 0;
  while (i < pattern.length) {
    if (pattern.startsWith("**/", i)) {
      out += "(?:.*/)?";
      i += 3;
    } else if (pattern.startsWith("**", i)) {
      out += ".*";
      i += 2;
    } else if (pattern[i] === "*") {
      out += "[^/]*";
      i += 1;
    } else if (pattern[i] === "?") {
      out += "[^/]";
      i += 1;
    } else {
      out += pattern[i]!.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      i += 1;
    }
  }
  return new RegExp(`^${out}$`);
}

/** Is `rel` covered by a removed default-scope entry? Removed
    defaults stop being collected (collector) and stop being
    writable (apply script) — the server refuses writes for them
    too, so both sides agree. MEMORY.md is always excepted (the
    routing index is never actually dropped). Snapshot IMPORT is
    not affected: a just-removed file still imports, then
    disappears from the next collection. */
export function isRemovedDefaultPath(
  input: string,
  removedDefaultIds: readonly string[],
): boolean {
  const rel = input.startsWith("~/") ? input.slice(2) : input;
  if (!rel || rel === "MEMORY.md" || removedDefaultIds.length === 0)
    return false;
  const removed = new Set(removedDefaultIds);
  for (const entry of DEFAULT_INVENTORY_SCOPE) {
    if (!removed.has(entry.id)) continue;
    if (entry.kind === "pattern") {
      if (scopeGlobRegExp(entry.path).test(rel)) return true;
    } else if (rel === entry.path) {
      return true;
    }
  }
  return false;
}

/** Partition snapshot entries into in-inventory (kept) and
    out-of-inventory (dropped). Import uses this instead of
    rejecting the whole snapshot when one entry falls out of
    scope (e.g. its custom盘点 entry was just deleted and the
    grace window has passed): the rest of the snapshot still
    imports, and the dropped count is reported, never silent. */
export function partitionSnapshotEntries<
  F extends { path: string },
  B extends { name: string; sourcePath: string },
>(
  files: readonly F[],
  backups: readonly B[],
  scopeEntries?: readonly EffectiveScopeEntry[],
): { files: F[]; backups: B[]; droppedFiles: string[]; droppedBackups: string[] } {
  const keptFiles: F[] = [];
  const droppedFiles: string[] = [];
  for (const f of files) {
    if (normalizeManagedPath(f.path, scopeEntries) === f.path)
      keptFiles.push(f);
    else droppedFiles.push(f.path);
  }
  const keptBackups: B[] = [];
  const droppedBackups: string[] = [];
  for (const b of backups) {
    if (isAllowedSnapshotBackup(b.name, b.sourcePath, scopeEntries))
      keptBackups.push(b);
    else droppedBackups.push(b.name);
  }
  return { files: keptFiles, backups: keptBackups, droppedFiles, droppedBackups };
}

/** Python _scope_matches(rel, [entry]): exact, glob match, or a
 * .md path under a directory entry. */
function scopeEntryMatches(rel: string, entry: string): boolean {
  if (rel === entry) return true;
  if (entry.includes("*") || entry.includes("?")) {
    return scopeGlobRegExp(entry).test(rel);
  }
  return rel.startsWith(`${entry}/`) && rel.toLowerCase().endsWith(".md");
}

/**
 * Added/removed overlap exactly as the Python sides judge it:
 * either path matches the other as a scope entry. Covers
 * dir-ancestor vs removed pattern ("memory" vs
 * "memory/topics/*.md"), added file under a removed pattern,
 * and exact equality.
 */
export function scopePathsOverlap(a: string, b: string): boolean {
  return scopeEntryMatches(a, b) || scopeEntryMatches(b, a);
}

/* ---------------- inventory desired-state parsing ---------------- */

export interface ParsedInventoryScopeState {
  added: CustomScopeEntry[];
  removedDefaults: string[];
  retiredCustom: Array<{
    path: string;
    kind: "file" | "dir";
    removedAtMs: number;
  }>;
  settingId: string;
  updatedAt: string;
  /** Raw value exists but is not a well-formed desired state.
   * Callers surface an error and preserve the raw value; the
   * empty lists here are NOT authoritative and must never be
   * synced home or used to filter a snapshot. */
  corrupt: boolean;
}

const EMPTY_PARSED_INVENTORY: ParsedInventoryScopeState = {
  added: [],
  removedDefaults: [],
  retiredCustom: [],
  settingId: "",
  updatedAt: "",
  corrupt: false,
};

/**
 * Strict parse of the app_state inventory_scope desired state.
 * Absent = empty default. Present-but-malformed (bad JSON, wrong
 * field types, invalid entries) = corrupt: the old parser
 * silently filtered/coerced it to an empty scope, which then
 * read as authoritative (custom files dropped from import, and
 * a retry-sync would overwrite the real scope with empty).
 * Missing optional fields (legacy states predating
 * retiredCustom/settingId) still parse.
 */
export function parseInventoryScopeState(
  raw: string,
): ParsedInventoryScopeState {
  if (!raw) return { ...EMPTY_PARSED_INVENTORY };
  const corrupt = { ...EMPTY_PARSED_INVENTORY, corrupt: true };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return corrupt;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return corrupt;
  }
  const o = parsed as Record<string, unknown>;
  const isEntry = (e: unknown): e is CustomScopeEntry =>
    !!e &&
    typeof e === "object" &&
    typeof (e as Record<string, unknown>).path === "string" &&
    ((e as Record<string, unknown>).kind === "file" ||
      (e as Record<string, unknown>).kind === "dir");
  if (o.added !== undefined && (!Array.isArray(o.added) || !o.added.every(isEntry))) {
    return corrupt;
  }
  if (
    o.removedDefaults !== undefined &&
    (!Array.isArray(o.removedDefaults) ||
      !o.removedDefaults.every((x) => typeof x === "string"))
  ) {
    return corrupt;
  }
  const isRetired = (
    e: unknown,
  ): e is ParsedInventoryScopeState["retiredCustom"][number] =>
    isEntry(e) &&
    typeof (e as unknown as Record<string, unknown>).removedAtMs === "number" &&
    Number.isFinite((e as unknown as Record<string, unknown>).removedAtMs);
  if (
    o.retiredCustom !== undefined &&
    (!Array.isArray(o.retiredCustom) || !o.retiredCustom.every(isRetired))
  ) {
    return corrupt;
  }
  if (o.settingId !== undefined && typeof o.settingId !== "string") {
    return corrupt;
  }
  if (o.updatedAt !== undefined && typeof o.updatedAt !== "string") {
    return corrupt;
  }
  return {
    added: (o.added as CustomScopeEntry[] | undefined) ?? [],
    removedDefaults: (o.removedDefaults as string[] | undefined) ?? [],
    retiredCustom:
      (o.retiredCustom as ParsedInventoryScopeState["retiredCustom"] | undefined) ??
      [],
    settingId: (o.settingId as string | undefined) ?? "",
    updatedAt: (o.updatedAt as string | undefined) ?? "",
    corrupt: false,
  };
}
