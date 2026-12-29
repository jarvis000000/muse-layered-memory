/**
 * Pure server decision logic, extracted from actions.ts so it can be
 * behaviour-tested directly (actions.ts pulls in the space SDK and
 * cannot be imported by plain `bun test`). No DB, no SDK, no I/O:
 * actions.ts owns the effects, this module owns the verdicts.
 */

/** Char count in Unicode code points — the ONE `chars` unit across
 * the scheme. The Python collector counts len(decoded) (code
 * points); JS String.length counts UTF-16 units, so an astral
 * character (e.g. 🍷) made chars=1782 vs length=1783 and a
 * complete file was misjudged truncated/uneditable. Every chars
 * assignment and chars-vs-content comparison must use this. */
export function codePointLength(s: string): number {
  let n = 0;
  for (const _ch of s) n += 1;
  return n;
}

/** First `max` code points (never splits a surrogate pair). */
export function sliceCodePoints(s: string, max: number): string {
  if (s.length <= max) return s;
  let n = 0;
  let units = 0;
  for (const ch of s) {
    if (n === max) break;
    n += 1;
    units += ch.length;
  }
  return s.slice(0, units);
}

/** Last `max` code points (never splits a surrogate pair). */
export function sliceCodePointsTail(s: string, max: number): string {
  if (s.length <= max) return s;
  const all = [...s];
  return all.length <= max ? s : all.slice(-max).join("");
}

/* ---------------- keyed async serializer ------------------------ */

/**
 * In-process per-key mutex chain. Setting handlers persist a
 * desired state and then enqueue its sync op as two separate
 * effects; two concurrent toggles interleaving persist/enqueue
 * (persist A, persist B, enqueue B, enqueue A) would leave the
 * desired state and the queued op pointing at different
 * settingIds. Serializing get-migrate/set per setting key (and
 * hook toggles per hook) makes each handler's effect sequence
 * atomic with respect to the others in this process. A rejected
 * run never poisons the chain for the next caller.
 */
export function createKeyedSerializer(): {
  run<T>(key: string, fn: () => Promise<T>): Promise<T>;
} {
  const tails = new Map<string, Promise<unknown>>();
  return {
    run<T>(key: string, fn: () => Promise<T>): Promise<T> {
      const prev = tails.get(key) ?? Promise.resolve();
      const next = prev.then(fn, fn);
      // Store a settled-swallowing tail so one failure does not
      // reject every queued caller; clean up when we are last.
      const tail = next.then(
        () => undefined,
        () => undefined,
      );
      tails.set(key, tail);
      void tail.then(() => {
        if (tails.get(key) === tail) tails.delete(key);
      });
      return next;
    },
  };
}

/* ---------------- refreshMemory / fingerprint verdict ---------------- */

export interface CollectedImportVerdict {
  ok: boolean;
  unchanged: boolean;
  upToDate: boolean;
}

/**
 * What refreshMemory does with a collected-snapshot import attempt.
 *
 * force=true NEVER settles for the fingerprint upToDate verdict: the
 * collected snapshot is re-imported bypassing the fingerprint check
 * (refreshing the stored snapshot + audit_state mirror from the
 * newest collect), and Muse is still woken to truly re-collect from
 * disk — the collected file may itself be older than the disk.
 * Non-force: fingerprint-equal is upToDate (no wake); a real import
 * is done; anything else (missing/corrupt/unchanged-legacy) falls
 * through to the wake-recollect fallback.
 */
export function planRefreshMemory(
  force: boolean,
  imported: CollectedImportVerdict | null,
): "force-reimport-and-recollect" | "up-to-date" | "imported" | "wake-recollect" {
  if (force) return "force-reimport-and-recollect";
  if (imported?.upToDate) return "up-to-date";
  if (imported?.ok && !imported.unchanged) return "imported";
  return "wake-recollect";
}

/**
 * Fingerprint equality between the collected snapshot and the stored
 * one. A missing fingerprint on either side (legacy snapshot) never
 * counts as equal. force bypasses the verdict entirely.
 */
export function fingerprintUpToDate(
  collectedFingerprint: string,
  storedFingerprint: string | undefined,
  force: boolean,
): boolean {
  if (force) return false;
  return (
    !!collectedFingerprint &&
    !!storedFingerprint &&
    collectedFingerprint === storedFingerprint
  );
}

/* ---------------- delete-backups merge ---------------- */

export interface DeleteBackupsPayload {
  names: string[];
  all: boolean;
}

/**
 * Merge a new backup deletion into the already-queued delete-backups
 * op. Only a PENDING op's names union into the new payload (same
 * threshold as delete-lines stages): a FAILED op's names are NOT
 * merged — a name that already failed preflight (illegal / directory
 * / symlink) would poison every retry of the new deletion behind it,
 * so the new payload replaces the failed row alone and the failed
 * names stay on disk for a fresh explicit re-delete. `all` likewise
 * only carries over from a pending op. A corrupt queued payload
 * merges nothing.
 */
export function mergeDeleteBackupsPayload(
  existing: { status: string; payloadJson: string } | null,
  targets: string[],
  all: boolean,
): DeleteBackupsPayload {
  const fresh: DeleteBackupsPayload = { names: [...targets], all };
  if (!existing || existing.status !== "pending") return fresh;
  try {
    const prev = JSON.parse(existing.payloadJson) as {
      names?: unknown;
      all?: unknown;
    };
    const prevNames = Array.isArray(prev.names)
      ? prev.names.filter((n): n is string => typeof n === "string")
      : [];
    return {
      names: [...new Set([...prevNames, ...targets])],
      all: all || prev.all === true,
    };
  } catch {
    return fresh;
  }
}

/* ---------------- update-check claim ---------------- */

/**
 * Deterministic claim holder for concurrent update checks: the
 * smallest running run id wins, fixed for every contender. The old
 * "cancel self if any other running check exists" rule let two
 * concurrent starters each see the other and BOTH cancel, leaving no
 * check running at all. With the fixed minimum, exactly the holder
 * proceeds (or is reused); every later contender cancels only itself
 * and reuses the holder. (D1 rejects SQL transactions, so the claim
 * is this deterministic rule over the inserted row ids instead.)
 */
export function updateCheckClaimHolder(runningIds: number[]): number | null {
  const ids = runningIds.filter((id) => Number.isFinite(id) && id > 0);
  return ids.length === 0 ? null : Math.min(...ids);
}

/**
 * After inserting our own running row: proceed only if we are the
 * claim holder; otherwise reuse the holder and cancel ourselves.
 */
export function decideUpdateCheckClaim(
  runningIds: number[],
  ownId: number,
): { proceed: true } | { proceed: false; reuseId: number } {
  const holder = updateCheckClaimHolder(runningIds);
  if (holder === null || holder === ownId) return { proceed: true };
  return { proceed: false, reuseId: holder };
}

/* ---------------- write-queue summary lastError ---------------- */

/**
 * The queue summary's lastError: the newest FAILED op's error wins;
 * a cancelled (readonly-refused) op's reason only shows when nothing
 * failed. A newer cancelled row must never mask an earlier failed
 * op's error — the failed op is the one retained for retry and the
 * one the owner needs to see.
 */
export function pickWriteQueueLastError(
  rows: Array<{ id: number; status: string; error: string }>,
): string {
  let failed: { id: number; error: string } | null = null;
  let cancelled: { id: number; error: string } | null = null;
  for (const r of rows) {
    if (!r.error) continue;
    // A superseded praise row is not a failure and must never
    // surface as lastError (literal mirrors
    // praiseMemorySetting.PRAISE_SUPERSEDED_ERROR). Same for a
    // flushing op cancelled because a newer payload is already
    // queued behind it (WRITE_OP_SUPERSEDED_BY_QUEUED_ERROR).
    if (
      r.error === "superseded by newer praise setting" ||
      r.error === SETTING_SUPERSEDED_ERROR
    )
      continue;
    if (r.error.startsWith(WRITE_OP_SUPERSEDED_BY_QUEUED_ERROR)) continue;
    if (r.status === "failed" && (!failed || r.id > failed.id)) {
      failed = { id: r.id, error: r.error };
    } else if (
      r.status === "cancelled" &&
      (!cancelled || r.id > cancelled.id)
    ) {
      cancelled = { id: r.id, error: r.error };
    }
  }
  return failed?.error ?? cancelled?.error ?? "";
}

/* ---------------- audit_state mirror ---------------- */

export interface AuditStateMirror {
  auditOk: boolean | null;
  auditWarnings: string[];
  auditDegradedReasons: string[];
  capturedAt: string;
}

/**
 * Parse the app_state audit_state mirror. Returns null for missing,
 * unparseable, or wrongly-shaped JSON — callers backfill from the
 * stored snapshot in all three cases (a corrupt mirror must not
 * blank the audit badge while the snapshot still carries it).
 */
export function parseAuditStateMirror(
  raw: string | null | undefined,
): AuditStateMirror | null {
  if (!raw) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return null;
  }
  const p = parsed as Record<string, unknown>;
  // All four fields must be present AND correctly typed. A partial
  // mirror ({}, {"foo":1}, or a legacy mirror predating
  // auditDegradedReasons) is corrupt, not a legitimate empty state:
  // defaulting the missing fields would blank the badge to 审计未知 /
  // 告警 0 while the stored snapshot still carries the real slice,
  // so callers backfill (and rewrite the mirror) instead.
  if (
    !("auditOk" in p) ||
    !("auditWarnings" in p) ||
    !("auditDegradedReasons" in p) ||
    !("capturedAt" in p)
  ) {
    return null;
  }
  if (p.auditOk !== null && typeof p.auditOk !== "boolean") {
    return null;
  }
  if (
    !Array.isArray(p.auditWarnings) ||
    !p.auditWarnings.every((w) => typeof w === "string")
  ) {
    return null;
  }
  if (
    !Array.isArray(p.auditDegradedReasons) ||
    !p.auditDegradedReasons.every((w) => typeof w === "string")
  ) {
    return null;
  }
  // A capturedAt that is empty, over the schema cap, or unparseable
  // is corrupt too: it can never be ordered against a newer collect
  // (NaN comparisons), so treating it as a valid mirror would pin
  // the badge to a garbage instant until the next store. Backfill
  // from the stored snapshot instead (isValidCapturedAt below).
  if (typeof p.capturedAt !== "string" || !isValidCapturedAt(p.capturedAt)) {
    return null;
  }
  return {
    auditOk: p.auditOk as boolean | null,
    auditWarnings: p.auditWarnings as string[],
    auditDegradedReasons: p.auditDegradedReasons as string[],
    capturedAt: p.capturedAt,
  };
}

/**
 * Resolve the audit slice getRuns reports: a valid mirror wins;
 * a missing/corrupt mirror backfills from the stored snapshot (and
 * the caller rewrites the mirror so the corruption self-heals).
 */
export function resolveAuditState(
  raw: string | null | undefined,
  snapshot: AuditStateMirror | null,
): { state: AuditStateMirror; backfill: boolean } {
  const mirrored = parseAuditStateMirror(raw);
  if (mirrored) return { state: mirrored, backfill: false };
  if (snapshot) return { state: snapshot, backfill: true };
  return {
    state: { auditOk: null, auditWarnings: [], auditDegradedReasons: [], capturedAt: "" },
    backfill: false,
  };
}

/* ---------------- audit run verdict (collector parity) ---------------- */

export interface AuditRunVerdict {
  ok: boolean;
  warnings: string[];
  degradedReasons: string[];
}

/**
 * Verdict for one memory_audit.py run, identical to the collector's
 * run_audit (tools/collect_memory_snapshot.py) so the live privileged
 * read and the script-collected snapshot can never disagree on the
 * badge. Exit code alone is NOT the verdict:
 * - exit 0 with "- " warning lines: inconsistent, not a pass;
 * - exit 0 with WARNING:/DEGRADED: lines (legacy audit predating the
 *   degraded exit code) or exit 2 with degraded lines and no
 *   warnings: verification incomplete — ok=false, warnings stay
 *   empty (告警 0), reasons ride in degradedReasons;
 * - exit 0 with no "OK:" conclusion line (empty/truncated/wrong
 *   script deployed): not a pass;
 * - any other exit (incl. exit 1 without warnings, exit 2 with
 *   warnings, or a spawn/timeout failure with output): failed.
 * Only exit 0 + OK conclusion + no warning/degraded lines is ok, and
 * exit 1 with warnings reports those warnings as-is.
 * `exitCode` is null when the process produced output but no numeric
 * exit status (killed / spawn error); callers keep their own
 * ok=null handling for "script missing / no output at all".
 */
export function auditVerdictFromRun(
  exitCode: number | null,
  output: string,
): AuditRunVerdict {
  const lines = output.split("\n").map((l) => l.trim());
  const warnings = lines
    .filter((l) => l.startsWith("- "))
    .map((l) => l.slice(2));
  const degradedReasons = lines.filter(
    (l) => l.startsWith("WARNING:") || l.startsWith("DEGRADED:"),
  );
  if (exitCode === 0 && warnings.length > 0) {
    return {
      ok: false,
      warnings: [
        ...warnings,
        "错误：审计 exit 0 但输出含告警行，结论不一致，未报通过",
      ],
      degradedReasons,
    };
  }
  if (exitCode === 2 && degradedReasons.length > 0 && warnings.length === 0) {
    return { ok: false, warnings: [], degradedReasons };
  }
  if (exitCode === 0 && degradedReasons.length > 0) {
    return { ok: false, warnings: [], degradedReasons };
  }
  if (exitCode === 0 && !`\n${output}`.includes("\nOK:")) {
    const tail = output ? output.split("\n").at(-1)!.slice(0, 300) : "无输出";
    return {
      ok: false,
      warnings: [
        ...warnings,
        `错误：审计 exit 0 但无 OK 结论（${tail}），未报通过`,
      ],
      degradedReasons,
    };
  }
  if (
    (exitCode !== 0 && exitCode !== 1) ||
    (exitCode === 1 && warnings.length === 0)
  ) {
    const tail = output
      ? output.split("\n").at(-1)!.slice(0, 300)
      : `exit ${exitCode}`;
    return {
      ok: false,
      warnings: [
        ...warnings,
        `错误：审计执行失败（exit ${exitCode ?? "未知"}）：${tail}`,
      ],
      degradedReasons,
    };
  }
  return { ok: exitCode === 0, warnings, degradedReasons };
}

/* ---------------- audit mirror refresh planning ---------------- */

/** Parse a capturedAt instant: UTC ISO8601 with Z (current storage /
    transport format), or the legacy "YYYY/MM/DD HH:mm:ss"
    Asia/Shanghai wall time from older snapshots. NaN if neither. */
export function parseCapturedAtMs(capturedAt: string): number {
  if (!capturedAt) return Number.NaN;
  if (capturedAt.includes("T")) return Date.parse(capturedAt);
  const m = /^(\d{4})\/(\d{2})\/(\d{2}) (\d{2}):(\d{2}):(\d{2})$/.exec(capturedAt);
  if (!m) return Number.NaN;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const hour = Number(m[4]);
  const minute = Number(m[5]);
  const second = Number(m[6]);
  const utc = Date.UTC(year, month - 1, day, hour, minute, second);
  // Date.UTC rolls overflow components over (month 13, day 40,
  // hour 99) into a different instant; a wall time that does not
  // exist is unparseable, not a future capture.
  const d = new Date(utc);
  if (
    d.getUTCFullYear() !== year || d.getUTCMonth() !== month - 1 ||
    d.getUTCDate() !== day || d.getUTCHours() !== hour ||
    d.getUTCMinutes() !== minute || d.getUTCSeconds() !== second
  ) {
    return Number.NaN;
  }
  return utc - 8 * 3600_000;
}

/**
 * Snapshot-schema caps for the audit slice + hooks (actions.ts
 * makeSnapshotSchema reads these same numbers). The collected slice
 * crossing the privileged channel is unbounded, so a refresh must
 * truncate to these caps before anything is mirrored or merged into
 * the stored snapshot — never persist a snapshot its own schema
 * would reject on the next load.
 */
export const AUDIT_SLICE_CAPS = {
  auditOutputChars: 20_000,
  auditWarnings: 100,
  auditWarningChars: 500,
  auditDegradedReasons: 20,
  auditDegradedReasonChars: 500,
  capturedAtChars: 40,
  hooks: 10,
} as const;

/**
 * A capturedAt that may be stored / mirrored / ordered against:
 * non-empty, within the snapshot-schema cap, and parseable as an
 * instant. Every entry path enforces this (privileged collected
 * import, validateSnapshotData for agent pushes and merged
 * candidates, writeAuditMirrorCas, parseAuditStateMirror): an
 * unparseable value that lands in storage poisons every later
 * notOlder comparison (NaN, or a lexicographic fallback that can
 * judge legal ISO collects older forever).
 */
/** Clock-skew allowance for a collect stamped slightly ahead of
 * the space server. Beyond this a capturedAt is poison, not a
 * collect: stored, it would judge every real collect older
 * (rollback guard / mirror notOlder) until wall-clock catches
 * up — a year-9999 stamp bricks sync permanently. */
export const CAPTURED_AT_MAX_FUTURE_MS = 15 * 60_000;

export function isValidCapturedAt(
  capturedAt: string,
  nowMs: number = Date.now(),
): boolean {
  if (
    capturedAt.length === 0 ||
    capturedAt.length > AUDIT_SLICE_CAPS.capturedAtChars
  ) {
    return false;
  }
  const ms = parseCapturedAtMs(capturedAt);
  return Number.isFinite(ms) && ms <= nowMs + CAPTURED_AT_MAX_FUTURE_MS;
}

/**
 * Strictly-older verdict for the storeSnapshot rollback guard:
 * true only when both instants parse and `incoming` is earlier
 * than `existing` (equal still stores — force re-import / re-push
 * of the same collect refreshes the audit slice). An unparseable
 * EXISTING value heals (false: any valid incoming replaces it);
 * an unparseable incoming is the caller's validation error, never
 * silently judged here.
 */
export function isOlderCapturedAt(
  incoming: string,
  existing: string,
): boolean {
  const incomingMs = parseCapturedAtMs(incoming);
  const existingMs = parseCapturedAtMs(existing);
  return (
    Number.isFinite(incomingMs) &&
    Number.isFinite(existingMs) &&
    incomingMs < existingMs
  );
}

/** The audit slice + hook records of one script collect. */
export interface CollectedAuditSlice {
  auditOk: boolean | null;
  auditWarnings: string[];
  auditDegradedReasons: string[];
  auditOutput: string;
  capturedAt: string;
  hooks: unknown[];
}

export type AuditMirrorRefreshPlan<TSnapshot> =
  | { action: "skip-older" | "reject"; reason: string }
  | { action: "apply"; mirror: AuditStateMirror; merged: TSnapshot | null };

/**
 * Plan one audit-mirror refresh against the LATEST stored snapshot
 * (parsed from the same row the caller CAS-writes against, so the
 * CAS baseline and the merged content can never diverge: merging
 * onto a snapshot read before the privileged collect would clobber
 * any concurrent store/edit that landed in between).
 *
 * - notOlder is judged against the latest snapshot, never the one
 *   read at import start: a collect older than the newest stored
 *   snapshot must not regress the mirror or the snapshot.
 * - Text/list fields over the schema caps are truncated; a
 *   capturedAt that is empty, over the cap, or unparseable cannot
 *   be truncated without corrupting the instant, so the whole
 *   refresh is rejected (mirror and snapshot stay at the latest).
 * - `merged` is the latest snapshot with hooks + audit slice +
 *   capturedAt replaced, present only when the collected hooks
 *   actually differ (empty collected hooks never overwrite); the
 *   caller still runs it through validateSnapshotData and writes
 *   the validated result, so nothing schema-illegal is persisted.
 *   Mirror-only applies (hooks unchanged) keep the stored snapshot
 *   untouched, as before.
 */
export function planAuditMirrorRefresh<
  TSnapshot extends { capturedAt: string; auditOutput: string; hooks: unknown[] },
>(
  latest: TSnapshot,
  collected: CollectedAuditSlice,
  nowMs: number = Date.now(),
): AuditMirrorRefreshPlan<TSnapshot> {
  if (
    !collected.capturedAt ||
    collected.capturedAt.length > AUDIT_SLICE_CAPS.capturedAtChars
  ) {
    return {
      action: "reject",
      reason: `采集 capturedAt 为空或超过 ${AUDIT_SLICE_CAPS.capturedAtChars} 字上限`,
    };
  }
  const capturedMs = parseCapturedAtMs(collected.capturedAt);
  if (
    Number.isFinite(capturedMs) &&
    capturedMs > nowMs + CAPTURED_AT_MAX_FUTURE_MS
  ) {
    return {
      action: "reject",
      reason: `采集 capturedAt 在未来（${collected.capturedAt}），已拒绝以免毒化新旧判定`,
    };
  }
  if (!Number.isFinite(capturedMs)) {
    // An unparseable capturedAt must never be mirrored/merged: once
    // stored, lexicographic fallback could judge every later legal
    // ISO collect older forever (permanent skip-older).
    return {
      action: "reject",
      reason: `采集 capturedAt 不可解析（${collected.capturedAt}）`,
    };
  }
  const latestMs = parseCapturedAtMs(latest.capturedAt);
  // A legacy stored snapshot with an unparseable capturedAt heals:
  // any parseable collect is notOlder than it.
  const notOlder = !Number.isFinite(latestMs) || capturedMs >= latestMs;
  if (!notOlder) {
    return {
      action: "skip-older",
      reason: `采集 ${collected.capturedAt} 旧于已存快照 ${latest.capturedAt}`,
    };
  }
  const auditWarnings = collected.auditWarnings
    .slice(0, AUDIT_SLICE_CAPS.auditWarnings)
    .map((w) => w.slice(0, AUDIT_SLICE_CAPS.auditWarningChars));
  const auditDegradedReasons = collected.auditDegradedReasons
    .slice(0, AUDIT_SLICE_CAPS.auditDegradedReasons)
    .map((w) => w.slice(0, AUDIT_SLICE_CAPS.auditDegradedReasonChars));
  const mirror: AuditStateMirror = {
    auditOk: collected.auditOk,
    auditWarnings,
    auditDegradedReasons,
    capturedAt: collected.capturedAt,
  };
  const hooks = collected.hooks.slice(0, AUDIT_SLICE_CAPS.hooks);
  const hooksDiffer =
    hooks.length > 0 &&
    JSON.stringify(hooks) !== JSON.stringify(latest.hooks);
  if (!hooksDiffer) return { action: "apply", mirror, merged: null };
  const merged = {
    ...latest,
    hooks,
    auditOk: collected.auditOk,
    auditWarnings,
    auditDegradedReasons,
    auditOutput: collected.auditOutput
      ? collected.auditOutput.slice(0, AUDIT_SLICE_CAPS.auditOutputChars)
      : latest.auditOutput,
    capturedAt: collected.capturedAt,
  } as TSnapshot;
  return { action: "apply", mirror, merged };
}

/**
 * Canonical repoDir resolution, identical in TS and Python
 * (collector / apply / memory_audit / self-heal hook): only "~"
 * and "~/" expand, against the resolved deployment home — never
 * the process $HOME, and "~user/..." is NOT expanded (it is a
 * plain relative path under home, so a stamp cannot redirect the
 * audit at another user's home). Absolute paths pass through;
 * other relative paths resolve under home. A missing/empty/
 * non-string repoDir falls back to the default clone path.
 * Stamp-file acceptance is likewise unified: regular file only,
 * no symlink, <= 64 KiB, JSON object — anything else is treated
 * as no stamp (fallback), never followed.
 */
export function resolveRepoDir(home: string, repoDir: unknown): string {
  const base = home.length > 1 ? home.replace(/\/+$/, "") : home;
  const join = (rest: string) =>
    base === "/" ? `/${rest}` : `${base}/${rest}`;
  const fallback = join("workspace/muse-layered-memory");
  if (typeof repoDir !== "string" || !repoDir) return fallback;
  if (repoDir === "~") return base;
  if (repoDir.startsWith("~/")) return join(repoDir.slice(2));
  return repoDir.startsWith("/") ? repoDir : join(repoDir);
}

/**
 * Lexical containment for a resolved stamp repoDir: normalize
 * "." / ".." segments (no filesystem access; symlink escape is
 * the caller's realpath check) and require the result to be
 * home itself or under it. A stamp repoDir escaping home is
 * deployment data pointing at an attacker-chosen "repo", so
 * every channel ignores it and falls back to the default clone
 * path — with stampRepoDirEscapeWarning surfaced once per run,
 * never silently (a legitimate outside-home repo must be
 * declared via MEMORY_REPO_DIR, not the stamp).
 */
export function repoDirWithinHome(home: string, candidate: string): boolean {
  const normalize = (path: string): string => {
    const out: string[] = [];
    for (const seg of path.split("/")) {
      if (!seg || seg === ".") continue;
      if (seg === "..") out.pop();
      else out.push(seg);
    }
    return `/${out.join("/")}`;
  };
  const homeNorm = normalize(home);
  const candNorm = normalize(candidate);
  if (homeNorm === "/") return candNorm.startsWith("/");
  return candNorm === homeNorm || candNorm.startsWith(`${homeNorm}/`);
}

/** One warning per run when a stamp repoDir escapes home. */
export function stampRepoDirEscapeWarning(repoDir: unknown): string {
  return (
    `WARNING: stamp repoDir escapes home (${JSON.stringify(String(repoDir))}); ` +
    "ignored, using default repo path (degraded); a repo outside " +
    "home must be declared explicitly via MEMORY_REPO_DIR " +
    "(operator setting), not via stamp repoDir"
  );
}

export type AuditMirrorCasPlan =
  | "drop-invalid"
  | "already-stored"
  | "drop-newer-exists"
  | "write";

/**
 * Decision half of writeAuditMirrorCas (actions.ts runs the CAS
 * loop): an unorderable candidate never lands, an identical value
 * is a no-op, a strictly newer existing mirror wins, anything
 * else (absent/corrupt/older existing) writes.
 */
export function planAuditMirrorCasWrite(
  prevRaw: string,
  mirror: { capturedAt: string },
): AuditMirrorCasPlan {
  if (!isValidCapturedAt(mirror.capturedAt)) return "drop-invalid";
  if (prevRaw === JSON.stringify(mirror)) return "already-stored";
  const existing = parseAuditStateMirror(prevRaw);
  if (existing) {
    const existingMs = parseCapturedAtMs(existing.capturedAt);
    const newMs = parseCapturedAtMs(mirror.capturedAt);
    if (
      Number.isFinite(existingMs) &&
      Number.isFinite(newMs) &&
      existingMs > newMs
    ) {
      return "drop-newer-exists";
    }
  }
  return "write";
}

/**
 * Response fields when storeSnapshot refuses a rollback: report
 * the snapshot that actually stands (its capturedAt and file
 * count), never the refused collect's. A null existing (refusal
 * raced a delete) reports empty/0 rather than inventing values
 * from the refused candidate.
 */
export function snapshotRefusalReport(
  existing: { capturedAt: string; files: unknown[] } | null,
): { capturedAt: string; totalFiles: number } {
  return existing
    ? { capturedAt: existing.capturedAt, totalFiles: existing.files.length }
    : { capturedAt: "", totalFiles: 0 };
}

/* ---------------- boolean owner settings (evidence-card / praise) ---- */

/**
 * Receipt contract for boolean setting ops (evidence-card-setting /
 * praise-memory-setting): the ok=true note must prove the target
 * file and the exact state landed ("<file>" + "enabled=true|false"
 * matching the payload); a bare ok, a dry-run note, a corrupt
 * payload, or a non-boolean payload enabled never lands the op.
 */
export function boolSettingReceiptNoteOk(
  payloadJson: string,
  note: string,
  fileName: string,
): boolean {
  if (!note.trim() || /dry-?run/i.test(note)) return false;
  let enabled: unknown;
  try {
    enabled = (JSON.parse(payloadJson) as { enabled?: unknown }).enabled;
  } catch {
    return false;
  }
  if (typeof enabled !== "boolean") return false;
  return note.includes(fileName) && note.includes(`enabled=${enabled}`);
}

/* ---------------- owner viewer verdict ---------------- */

export interface ViewerLike {
  isOwner?: unknown;
  source?: unknown;
  userId?: unknown;
  ownerUserId?: unknown;
}

/**
 * Owner verdict from the platform viewer. An EXPLICIT boolean
 * isOwner is authoritative in both directions: isOwner=false must
 * never fall back to the local userId==ownerUserId heuristic — a
 * delegate acting on behalf of a connection arrives with the
 * owner's userId but isOwner=false, and the fallback would hand
 * that connection full owner access. The heuristic only covers a
 * legacy runtime that omits the flag entirely.
 */
export function isOwnerViewer(viewer: ViewerLike | null | undefined): boolean {
  if (!viewer) return false;
  if (typeof viewer.isOwner === "boolean") return viewer.isOwner;
  return (
    viewer.source === "local" &&
    typeof viewer.userId === "string" &&
    viewer.userId !== "" &&
    viewer.userId === viewer.ownerUserId
  );
}

/* ---------------- whitelist stale-prune guard ---------------- */

export type WhitelistPruneVerdict =
  | "keep-valid"
  | "keep-unproven"
  | "prune-stale";

/**
 * Whether one whitelist record may be auto-pruned. Pruning is
 * destructive (the hook JSON export follows), so it requires
 * PROOF the confirmed line is gone from the real file:
 * - line still present (full or legacy hash): keep-valid;
 * - an unlanded write op (pending/flushing/failed save/delete/
 *   delete-lines) touches the file: the snapshot already shows
 *   the optimistic edit, but the real file still holds the line
 *   until the op lands — if it conflicts/fails, the line is back,
 *   so pruning now would delete a live confirmation: keep;
 * - file missing from the snapshot: absence is not proof (scope
 *   removal, collector omission, dropped entry) unless a landed
 *   (done) delete-file op for the path proves the owner deleted
 *   it through the space: keep-unproven otherwise;
 * - file content incomplete (truncated flag, chars beyond the
 *   carried content, or contentHash mismatch): the line may sit
 *   in the part not carried in: keep-unproven;
 * - file present with complete content and the line is gone:
 *   prune-stale.
 */
export function whitelistPruneVerdict(input: {
  linePresent: boolean;
  filePresent: boolean;
  contentComplete: boolean;
  hasUnlandedWrite: boolean;
  hasLandedDelete: boolean;
}): WhitelistPruneVerdict {
  if (input.linePresent) return "keep-valid";
  if (input.hasUnlandedWrite) return "keep-unproven";
  if (!input.filePresent) {
    return input.hasLandedDelete ? "prune-stale" : "keep-unproven";
  }
  if (!input.contentComplete) return "keep-unproven";
  return "prune-stale";
}

/** Snapshot content completeness for prune/scan proof: not flagged
 * truncated, carried content covers the declared char count, and
 * a declared sha256 contentHash (when the caller computed the
 * carried content's hash) actually matches. */
export function snapshotContentComplete(file: {
  truncated: boolean;
  chars: number;
  content: string;
  contentHash: string;
  carriedHash?: string;
}): boolean {
  if (file.truncated) return false;
  if (file.chars > codePointLength(file.content)) return false;
  if (
    /^[0-9a-f]{64}$/.test(file.contentHash) &&
    file.carriedHash !== undefined &&
    file.carriedHash !== file.contentHash
  ) {
    return false;
  }
  return true;
}

/* ---------------- done-row retention (proof preservation) -------- */

/** Setting/sync kinds whose LATEST done row is reconciliation
 * proof (praise/evidence/inventory desired-state landing,
 * whitelist already-landed dedupe, mirror/hook state). The
 * keep-latest-100 done prune must never delete that proof just
 * because 100 unrelated ops landed after it. */
export const DONE_PROOF_KINDS = new Set([
  "praise-memory-setting",
  "evidence-card-setting",
  "inventory-scope-setting",
  "whitelist-sync",
  "pending-mirror",
  "hook-toggle",
]);

/**
 * Ids of done rows to prune: everything past the newest `keep`
 * done rows, EXCEPT the newest done row per dedupeKey for
 * DONE_PROOF_KINDS (rows newest-first, as queried).
 */
export function selectDoneRowsToPrune(
  rowsNewestFirst: ReadonlyArray<{
    id: number;
    kind: string;
    dedupeKey: string;
  }>,
  keep = 100,
): number[] {
  const protectedIds = new Set<number>();
  const seenProofKey = new Set<string>();
  for (const r of rowsNewestFirst) {
    if (!DONE_PROOF_KINDS.has(r.kind)) continue;
    if (seenProofKey.has(r.dedupeKey)) continue;
    seenProofKey.add(r.dedupeKey);
    protectedIds.add(r.id);
  }
  return rowsNewestFirst
    .slice(keep)
    .filter((r) => !protectedIds.has(r.id))
    .map((r) => r.id);
}

/* ---------------- generic setting reconciliation ----------------- */

export type SettingPendingStatus =
  | ""
  | "pending"
  | "flushing"
  | "failed"
  | "enqueue-failed"
  | "unconfirmed";

export interface SettingQueueRow {
  status: string;
  payloadJson: string;
}

function settingRowPayload(
  row: SettingQueueRow,
): { settingId: string; enabled?: boolean } | null {
  try {
    const v: unknown = JSON.parse(row.payloadJson);
    if (v && typeof v === "object" && !Array.isArray(v)) {
      const o = v as Record<string, unknown>;
      if (typeof o.settingId === "string" && o.settingId) {
        return {
          settingId: o.settingId,
          enabled: typeof o.enabled === "boolean" ? o.enabled : undefined,
        };
      }
    }
  } catch {
    // corrupt payload proves nothing
  }
  return null;
}

/** Error recorded on setting rows cancelled because a newer
 * desired settingId superseded them (evidence-card / inventory;
 * praise keeps its historical literal). NOT a failure. */
export const SETTING_SUPERSEDED_ERROR = "superseded by newer setting";

/**
 * Ids of pending/failed setting rows superseded by the persisted
 * desired settingId: any such row carrying a different (or
 * unparseable) settingId must be cancelled before a flush can
 * retry it and write the OLD value back over the newer desired
 * state — the same side effect praise reconciliation has always
 * had, now shared by every setting kind. Flushing rows are
 * excluded (already claimed; the newer op queued behind them
 * lands after, and apply-side setAt fencing covers a late old
 * batch). No desired settingId = nothing proven newer.
 */
export function supersededSettingRowIds(
  desiredSettingId: string | null,
  rows: ReadonlyArray<SettingQueueRow & { id: number }>,
): number[] {
  if (!desiredSettingId) return [];
  return rows
    .filter((r) => r.status === "pending" || r.status === "failed")
    .filter((r) => settingRowPayload(r)?.settingId !== desiredSettingId)
    .map((r) => r.id);
}

/**
 * Desired-state vs write-queue reconciliation shared by the
 * evidence-card and inventory-scope settings (praise has its own
 * richer variant). Landed ("") requires proof: a done op carrying
 * the desired settingId (and matching enabled when the desired
 * state is boolean), or a never-set desired state (absent =
 * default, absent file = default). An active op for the desired
 * settingId reports its state; an active op for another state, a
 * legacy desired state without settingId, or a missing done proof
 * is unconfirmed / enqueue-failed — never silently "effective".
 */
export function settingReconciliation(
  desired: {
    settingId: string | null;
    present: boolean;
    enabled?: boolean;
  },
  rows: ReadonlyArray<SettingQueueRow>,
  enqueueFailedMarker: boolean,
): SettingPendingStatus {
  const isActive = (r: SettingQueueRow) =>
    r.status === "pending" || r.status === "flushing" || r.status === "failed";
  const matchesDesired = (r: SettingQueueRow) => {
    const payload = settingRowPayload(r);
    return !!(
      desired.settingId &&
      payload &&
      payload.settingId === desired.settingId &&
      (desired.enabled === undefined || payload.enabled === desired.enabled)
    );
  };
  const activeDesired = rows.find((r) => isActive(r) && matchesDesired(r));
  if (activeDesired) return activeDesired.status as SettingPendingStatus;
  const doneProof = rows.some((r) => r.status === "done" && matchesDesired(r));
  if (doneProof) return "";
  if (!desired.present) {
    // Never set: default governs on both sides. A done op saying
    // the opposite boolean contradicts that (lost desired state).
    if (desired.enabled !== undefined) {
      const latestDone = rows.find((r) => r.status === "done");
      const payload = latestDone ? settingRowPayload(latestDone) : null;
      if (payload && payload.enabled !== undefined && payload.enabled !== desired.enabled) {
        return "unconfirmed";
      }
    }
    return enqueueFailedMarker ? "enqueue-failed" : "";
  }
  if (!desired.settingId) {
    return enqueueFailedMarker ? "enqueue-failed" : "unconfirmed";
  }
  return enqueueFailedMarker ? "enqueue-failed" : "unconfirmed";
}

/* ---------------- pending-push claim ----------------------------- */

/** A claimed push whose claimer never receipts becomes claimable
 * again after this window (claimer died mid-push). */
export const PUSH_CLAIM_TTL_MS = 10 * 60_000;

export function pushClaimable(
  row: { status: string; kind: string; updatedAtMs: number },
  nowMs: number,
): boolean {
  if (row.kind === "update-main-chat") return false;
  if (row.status === "pending" || row.status === "failed") return true;
  if (row.status === "claimed") {
    return nowMs - row.updatedAtMs >= PUSH_CLAIM_TTL_MS;
  }
  return false;
}

/* ---------------- hookDesired clear guard ------------------------ */

/**
 * A landed hook-toggle receipt may clear the recorded desired
 * state only when that desired state is still the one that just
 * landed: if the owner toggled again while the batch was flushing
 * (newer desired + a queued op behind it), clearing would erase
 * the newer 待生效 state. `activeToggleOps` counts other
 * pending/flushing/failed hook-toggle ops for the same hook.
 */
export function shouldClearHookDesired(input: {
  desiredEnabled: boolean | null;
  landedEnabled: boolean;
  activeToggleOps: number;
}): boolean {
  if (input.desiredEnabled === null) return false;
  if (input.desiredEnabled !== input.landedEnabled) return false;
  return input.activeToggleOps === 0;
}

/* ---------------- update-check state overwrite guard ------------- */

/**
 * Whether a saveUpdateCheckResult for `runId` may overwrite the
 * persisted repo-update state: never over a state a NEWER check
 * (higher runId) already claimed/resulted, so a slow stale check
 * cannot clobber the fresh verdict.
 */
export function updateResultMayOverwrite(
  stateCheckRunId: number | undefined,
  runId: number,
): boolean {
  return stateCheckRunId === undefined || stateCheckRunId <= runId;
}

/**
 * Whether startUpdateCheckWake may stamp status=checking for its
 * run: not when this run's result already landed (fast check
 * receipted before the starter persisted "checking"), and not
 * over a newer check's state.
 */
export function updateCheckingMayOverwrite(
  state: { checkRunId?: number; status: string },
  runId: number,
): boolean {
  if (state.checkRunId !== undefined && state.checkRunId > runId) return false;
  if (state.checkRunId === runId && state.status !== "checking") return false;
  return true;
}

/* ---------------- limit truncation verdict ----------------------- */

/** Capped-list verdict for limit(N+1)-style fetches: callers fetch
 * one extra row so truncation is reported, never silent. */
export function cappedList<T>(
  rows: ReadonlyArray<T>,
  limit: number,
): { items: T[]; capped: boolean } {
  return { items: rows.slice(0, limit), capped: rows.length > limit };
}

/* ---------------- write-queue flushing failure transition -------- */

/** Error recorded on a flushing op cancelled (not failed) because
 * a newer payload for the same dedupeKey is already queued behind
 * it. NOT a failure: the queued newer payload is the state that
 * lands, so the old payload must never retry over it. */
export const WRITE_OP_SUPERSEDED_BY_QUEUED_ERROR =
  "已有更新排队，旧载荷不再重试";

/**
 * EXISTS probe for a queued (pending/failed) sibling of the row an
 * UPDATE is transitioning, as a literal SQL fragment over the
 * write_queue table. actions.ts embeds it in the single-statement
 * CASE transition (failFlushingWriteOps) so the verdict and the
 * write are atomic: the partial unique index allows only ONE
 * pending/failed row per dedupeKey, so a flushing row that fails
 * while a newer payload is queued behind it CANNOT become failed
 * (unique-index conflict — the whole summary/flush/receipt path
 * used to throw) and must become cancelled instead. Exported as a
 * literal so tests execute the exact fragment against SQLite.
 */
export const QUEUED_SIBLING_EXISTS_SQL =
  "exists (select 1 from write_queue as sibling " +
  "where sibling.dedupe_key = write_queue.dedupe_key " +
  "and sibling.id <> write_queue.id " +
  "and sibling.status in ('pending', 'failed'))";

/**
 * Guard fragment for the flushing-failure UPDATE of a chained
 * kind: the sibling state the repair decision was made against
 * must still be the queued state when this op is cancelled as
 * superseded-by-queued. Repair and cancellation are two
 * statements, so without this guard a sibling replaced (newer
 * save chained on the repaired payload) or newly queued between
 * them would be cancelled-over without ever being repaired, and
 * would wedge on a base the disk never reached. A guard miss
 * makes the UPDATE match no row; the caller re-reads, re-repairs
 * the current sibling and retries. `null` = no sibling was seen,
 * so the guard requires that none has appeared since.
 */
export function queuedSiblingGuardSql(
  sibling: { id: number; payloadHash: string } | null,
  siblingDedupeKey?: string,
): string {
  const keySql =
    siblingDedupeKey === undefined
      ? "write_queue.dedupe_key"
      : `'${siblingDedupeKey.replace(/\0/g, "").replace(/'/g, "''")}'`;
  const base =
    "exists (select 1 from write_queue as sibling " +
    `where sibling.dedupe_key = ${keySql} ` +
    "and sibling.id <> write_queue.id " +
    "and sibling.status in ('pending', 'failed')";
  if (sibling === null) return `not ${base})`;
  if (
    !Number.isInteger(sibling.id) ||
    sibling.id <= 0 ||
    !/^[0-9a-f]{64}$/.test(sibling.payloadHash)
  ) {
    return "1 = 0";
  }
  return `${base} and sibling.id = ${sibling.id} and sibling.payload_hash = '${sibling.payloadHash}')`;
}

export interface FlushingFailureTransition {
  status: "failed" | "cancelled";
  /** Cancelled because a newer payload is queued behind it. */
  supersededByQueued: boolean;
}

/**
 * Decision half of failFlushingWriteOps: a readonly-target op is
 * cancelled terminally (never failed-retained for a retry that
 * must not happen); a flushing op with a queued sibling is
 * cancelled as superseded-by-queued (the unique index forbids a
 * second pending/failed row for the key, and the newer payload
 * wins anyway); anything else becomes failed, retained for retry.
 */
export function flushingFailureTransition(input: {
  readonly: boolean;
  hasQueuedSibling: boolean;
}): FlushingFailureTransition {
  if (input.readonly) return { status: "cancelled", supersededByQueued: false };
  if (input.hasQueuedSibling) {
    return { status: "cancelled", supersededByQueued: true };
  }
  return { status: "failed", supersededByQueued: false };
}

/** Full error recorded on the superseded-by-queued cancellation,
 * carrying the original failure reason for the preview. */
export function supersededByQueuedError(error: string): string {
  return `${WRITE_OP_SUPERSEDED_BY_QUEUED_ERROR}（原失败原因：${error}）`;
}

/** Error the stale-expire sweep records on a flushing op whose
 * agent never receipted within the flush window. */
export const WRITE_OP_FLUSH_TIMEOUT_ERROR =
  "落盘超时：唤醒的 Muse 超过 12 分钟未回执，已保留在队列，下次离开空间或点「立即落盘」自动重试。";

function sqlStringLiteral(value: string): string {
  // SQLite string literal: single quotes double; NUL cannot ride
  // in a literal (it would truncate the statement), drop it.
  return `'${value.replace(/\0/g, "").replace(/'/g, "''")}'`;
}

/**
 * The production CASE fragments failFlushingWriteOps embeds in its
 * single UPDATE (status + error), built HERE from
 * flushingFailureTransition so the decision function and the SQL
 * can never drift apart: the three branch statuses are read off
 * the decision function, only the error text differs per branch.
 * actions.ts embeds both fragments verbatim via sql.raw; tests
 * execute these exact fragments against SQLite with the real
 * partial unique index and the real production error strings.
 */
export function flushingFailureCaseSql(input: {
  readonly: boolean;
  readonlyError: string;
  error: string;
}): { statusSql: string; errorSql: string } {
  const readonlyStatus = flushingFailureTransition({
    readonly: true,
    hasQueuedSibling: false,
  }).status;
  const siblingStatus = flushingFailureTransition({
    readonly: false,
    hasQueuedSibling: true,
  }).status;
  const plainStatus = flushingFailureTransition({
    readonly: false,
    hasQueuedSibling: false,
  }).status;
  const readonlyFlag = input.readonly ? 1 : 0;
  return {
    statusSql:
      `case when ${readonlyFlag} = 1 then '${readonlyStatus}' ` +
      `when ${QUEUED_SIBLING_EXISTS_SQL} then '${siblingStatus}' ` +
      `else '${plainStatus}' end`,
    errorSql:
      `case when ${readonlyFlag} = 1 then ${sqlStringLiteral(input.readonlyError)} ` +
      `when ${QUEUED_SIBLING_EXISTS_SQL} then ${sqlStringLiteral(supersededByQueuedError(input.error))} ` +
      `else ${sqlStringLiteral(input.error)} end`,
  };
}

/**
 * Sibling payload repair for the superseded-by-queued branch,
 * per kind. Cancelling the flushing op is only correct when the
 * queued sibling is a self-contained latest state — true for the
 * setting/mirror/whitelist kinds, false for the chained file
 * kinds (same-kind save/delete-lines and cross-kind
 * save<->delete-file, delete-lines->save/delete-file,
 * save->delete-lines on the same target file):
 * - save-file: the sibling was saved against the snapshot AFTER
 *   the flushing save, so its baseHash is the flushing op's
 *   RESULT hash. The failure verdict does not prove the flushing
 *   op never landed (receipt lost after the write, stale-expire
 *   racing a slow apply): the disk may hold EITHER the flushing
 *   base (not landed) or its result (landed). Rewrite the
 *   sibling's baseHash back to the flushing op's baseHash AND
 *   carry the result hash in altBaseHashes, so the apply script
 *   accepts exactly those two on-disk states and still conflicts
 *   on any third state. Rewriting the base alone wedged the
 *   already-landed case as a permanent conflict. An empty
 *   flushing base (recreate-after-delete) also re-arms the
 *   sibling's baseMissing/createIfMissing markers. A sibling
 *   whose base is neither the flushing base nor its declared
 *   result was not chained on this op (snapshot refreshed from
 *   an external edit): no repair, so its content is never
 *   blindly re-based onto a version it was not written against.
 * - delete-lines: the sibling's stages chain onto the flushing
 *   op's stages (selected against the optimistic content after
 *   them). Dropping the flushing stages would both lose those
 *   deletions and wedge the sibling on a baseHash the disk never
 *   reached, so the flushing stages are PREPENDED to the
 *   sibling's (items rebuilt, summary recounted). The apply
 *   script's chain idempotency (current hash == a stage's
 *   afterHash = that stage and earlier ones already landed)
 *   keeps this correct even when the flushing op did land but
 *   its receipt was lost.
 * Returns the repaired payloadJson (and summary when it must be
 * recounted), or null when no repair applies / is needed
 * (other kinds, malformed payloads, already-repaired sibling).
 */
export function mergeFlushingFailureSiblingPayload(input: {
  kind: string;
  flushingKind?: string;
  siblingKind?: string;
  flushingPayloadJson: string;
  siblingPayloadJson: string;
}): { payloadJson: string; summary?: string } | null {
  const flushingKind = input.flushingKind ?? input.kind;
  const siblingKind = input.siblingKind ?? input.kind;
  const parseObject = (json: string): Record<string, unknown> | null => {
    try {
      const parsed = JSON.parse(json) as unknown;
      return parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : null;
    } catch {
      return null;
    }
  };
  const flushing = parseObject(input.flushingPayloadJson);
  const sibling = parseObject(input.siblingPayloadJson);
  if (!flushing || !sibling) return null;
  const sha256Re = /^[0-9a-f]{64}$/;
  const altOf = (o: Record<string, unknown>): string[] =>
    Array.isArray(o.altBaseHashes)
      ? o.altBaseHashes.filter(
          (h): h is string => typeof h === "string" && sha256Re.test(h),
        )
      : [];
  // Cap is 4 on the apply side. Truncation must keep the MOST
  // RECENT proven states (the flushing result first): keeping
  // the oldest four dropped exactly the state the disk most
  // likely holds after a long chain of failures.
  const capAlt = (priority: string[], base: string): string[] =>
    [...new Set(priority)].filter((h) => sha256Re.test(h) && h !== base).slice(0, 4);
  // Two-level chains: the flushing op may itself be a repaired
  // sibling carrying altBaseHashes (proven on-disk states from
  // the PREVIOUS link, e.g. A landed but B did not). Every
  // repair branch must union altOf(flushing) into the sibling's
  // alternates — taking only the sibling's own alt + the
  // flushing result dropped exactly the state the disk holds
  // when the first link landed and the second did not, wedging
  // the third op as a permanent conflict. Stored alt lists are
  // MOST-RECENT first (capAlt's priority slice produces them
  // that way and the apply script caps raw[:4] on that basis),
  // so they feed the cap as-is: reversing them kept the oldest
  // four and dropped the newest landed state on long chains.
  const flushingAlt = altOf(flushing);
  const unionAlt = (priority: string[], base: string): string[] =>
    capAlt(
      [
        ...priority,
        // Flushing alternates outrank the sibling's own: they
        // are the states the disk provably may hold if this
        // flushing op did not land.
        ...flushingAlt,
        ...altOf(sibling),
      ],
      base,
    );
  // "Already repaired" must be judged against the capped list
  // a repair would actually produce, never the uncapped want
  // set: once the proven states exceed the cap, no stored list
  // can cover them all, so an uncapped check stayed false
  // forever and every failure re-repaired the sibling
  // (resetting its attempts) without changing it.
  const altCovers = (have: string[], wantCapped: string[]): boolean =>
    wantCapped.every((h) => have.includes(h));
  const validStages = (value: unknown): Array<Record<string, unknown>> | null => {
    if (!Array.isArray(value) || value.length === 0) return null;
    for (const stage of value) {
      if (!stage || typeof stage !== "object" || Array.isArray(stage)) return null;
      const st = stage as Record<string, unknown>;
      if (
        typeof st.path !== "string" ||
        typeof st.baseHash !== "string" ||
        typeof st.afterHash !== "string" ||
        !Array.isArray(st.items) ||
        st.items.length === 0 ||
        !st.items.every(
          (i) => !!i && typeof i === "object" &&
            typeof (i as Record<string, unknown>).contextHash === "string",
        )
      ) return null;
    }
    return value as Array<Record<string, unknown>>;
  };

  if (flushingKind === "save-file" && siblingKind === "save-file") {
    if (typeof flushing.baseHash !== "string") return null;
    if (typeof sibling.content !== "string") return null;
    if (flushing.path !== sibling.path) return null;
    const siblingBase = typeof sibling.baseHash === "string" ? sibling.baseHash : "";
    const existingAlt = altOf(sibling);
    const flushingResult =
      typeof flushing.newHash === "string" && sha256Re.test(flushing.newHash)
        ? flushing.newHash : null;
    if (
      siblingBase === flushing.baseHash &&
      (siblingBase !== "" ||
        (sibling.baseMissing === true && sibling.createIfMissing === true))
    ) {
      // Already re-based. Repair again only when a previous
      // (pre-union) repair carried the flushing result but
      // dropped the flushing op's own alternates; an alt-less
      // sibling based on the same base was authored against the
      // pre-flushing content and is not blindly re-based.
      const repairedBefore =
        flushingResult !== null && existingAlt.includes(flushingResult);
      if (
        !repairedBefore ||
        altCovers(
          existingAlt,
          unionAlt(
            [siblingBase, ...(flushingResult ? [flushingResult] : [])],
            flushing.baseHash,
          ),
        )
      ) return null;
    } else if (
      flushingResult !== null &&
      siblingBase !== flushingResult &&
      !existingAlt.includes(siblingBase)
    ) return null;
    const altBaseHashes = unionAlt(
      [siblingBase, ...(flushingResult ? [flushingResult] : [])],
      flushing.baseHash,
    );
    const repaired: Record<string, unknown> = {
      ...sibling,
      baseHash: flushing.baseHash,
      ...(altBaseHashes.length > 0 ? { altBaseHashes } : {}),
    };
    if (flushing.baseHash === "") {
      repaired.baseMissing = true;
      repaired.createIfMissing = true;
    }
    return { payloadJson: JSON.stringify(repaired) };
  }

  if (flushingKind === "delete-lines" && siblingKind === "delete-lines") {
    const flushingStages = validStages(flushing.stages);
    const siblingStages = validStages(sibling.stages);
    if (!flushingStages || !siblingStages) return null;
    const alreadyPrepended = flushingStages.every(
      (stage, i) => JSON.stringify(stage) === JSON.stringify(siblingStages[i]),
    );
    if (alreadyPrepended) return null;
    const stages = [...flushingStages, ...siblingStages];
    const items = stages.flatMap((st) => st.items as unknown[]);
    return {
      payloadJson: JSON.stringify({ ...sibling, version: 2, items, stages }),
      summary: `删除限制文案 ${items.length} 条（涉及 ${new Set(stages.map((st) => st.path)).size} 个文件，baseHash+上下文哈希校验，落盘前逐文件备份）`,
    };
  }

  // ---- cross-kind chains (same target file, different dedupeKey) ----
  // The queued sibling was authored against the optimistic state
  // AFTER the flushing op, so its base is the flushing op's
  // result. If the flushing op is cancelled/failed, the disk may
  // hold its base (not landed) or its result (landed, receipt
  // lost): re-base the sibling onto the flushing base and carry
  // the result in altBaseHashes, exactly like save->save.
  if (flushingKind === "save-file" && siblingKind === "delete-file") {
    if (flushing.path !== sibling.path) return null;
    if (typeof flushing.baseHash !== "string" || !sha256Re.test(flushing.baseHash)) return null;
    const siblingBase = typeof sibling.baseHash === "string" ? sibling.baseHash : "";
    const result = typeof flushing.newHash === "string" ? flushing.newHash : "";
    if (
      siblingBase === flushing.baseHash &&
      altOf(sibling).includes(result) &&
      altCovers(altOf(sibling), unionAlt([result], flushing.baseHash))
    ) return null;
    if (siblingBase !== result && siblingBase !== flushing.baseHash) return null;
    return {
      payloadJson: JSON.stringify({
        ...sibling,
        baseHash: flushing.baseHash,
        altBaseHashes: unionAlt([result], flushing.baseHash),
      }),
    };
  }
  if (flushingKind === "delete-file" && siblingKind === "save-file") {
    // Recreate-after-delete queued behind a flushing delete: if
    // the delete landed the file is missing (createIfMissing);
    // if it did not, the file still holds the delete's base and
    // the save must accept exactly that version.
    if (flushing.path !== sibling.path) return null;
    if (typeof sibling.content !== "string") return null;
    const deleteBase = typeof flushing.baseHash === "string" ? flushing.baseHash : "";
    if (!sha256Re.test(deleteBase)) return null;
    const siblingBase = typeof sibling.baseHash === "string" ? sibling.baseHash : "";
    if (
      siblingBase === deleteBase &&
      sibling.createIfMissing === true &&
      altCovers(altOf(sibling), unionAlt([], deleteBase))
    ) return null;
    if (siblingBase !== "" && siblingBase !== deleteBase) return null;
    // If the delete did not land, the disk holds its base OR
    // one of its alternates (the delete itself was a repaired
    // sibling): the recreate save must accept all of them, not
    // just the base, or the earlier proven state conflicts.
    const altBaseHashes = unionAlt([], deleteBase);
    const repaired: Record<string, unknown> = {
      ...sibling,
      baseHash: deleteBase,
      createIfMissing: true,
      ...(altBaseHashes.length > 0 ? { altBaseHashes } : {}),
    };
    if (altBaseHashes.length === 0) delete repaired.altBaseHashes;
    delete repaired.baseMissing;
    return { payloadJson: JSON.stringify(repaired) };
  }
  if (
    flushingKind === "delete-lines" &&
    (siblingKind === "save-file" || siblingKind === "delete-file")
  ) {
    const stages = validStages(flushing.stages);
    if (!stages) return null;
    const path = sibling.path;
    if (typeof path !== "string") return null;
    const fileStages = stages.filter((st) => st.path === path);
    if (fileStages.length === 0) return null;
    const firstBase = fileStages[0]!.baseHash as string;
    const lastAfter = fileStages[fileStages.length - 1]!.afterHash as string;
    if (!sha256Re.test(firstBase) || !sha256Re.test(lastAfter)) return null;
    const siblingBase = typeof sibling.baseHash === "string" ? sibling.baseHash : "";
    // Proven states for this file: every stage's afterHash (a
    // partially-landed chain leaves an intermediate one on
    // disk) plus the first stage's own alternates (the
    // delete-lines op was itself repaired onto an earlier
    // save). All must survive into the sibling's alternates.
    const stageAlt = altOf(fileStages[0]!);
    // Stages are chronological, so their afterHashes reversed
    // are most-recent first; stored alt lists already are.
    const proven = [
      ...fileStages.map((st) => st.afterHash as string).reverse(),
      ...stageAlt,
    ];
    const candidateAlt = capAlt([...proven, ...altOf(sibling)], firstBase);
    if (
      siblingBase === firstBase &&
      altCovers(altOf(sibling), candidateAlt)
    ) return null;
    if (siblingBase !== lastAfter && siblingBase !== firstBase) return null;
    if (siblingKind === "save-file" && typeof sibling.content !== "string") return null;
    return {
      payloadJson: JSON.stringify({
        ...sibling,
        baseHash: firstBase,
        altBaseHashes: candidateAlt,
      }),
    };
  }
  if (flushingKind === "save-file" && siblingKind === "delete-lines") {
    // Stages selected against the flushing save's content. Re-base
    // those stages onto the flushing base and carry its result
    // as an alternate; stages for other files are untouched. If
    // the save never landed, item/context verification on the
    // apply side still arbitrates (a line only present in the
    // saved content conflicts honestly instead of blind-deleting).
    if (typeof flushing.baseHash !== "string" || !sha256Re.test(flushing.baseHash)) return null;
    const result = typeof flushing.newHash === "string" ? flushing.newHash : "";
    const stages = validStages(sibling.stages);
    if (!stages) return null;
    let changed = false;
    const repairedStages = stages.map((st) => {
      if (st.path !== flushing.path) return st;
      const stageAlt = altOf(st);
      // Fresh stage chained on the flushing result, or a stage
      // a previous repair already re-based but without the
      // flushing op's own alternates (two-level chain).
      const chained = st.baseHash === result;
      const repairedBefore =
        st.baseHash === flushing.baseHash && stageAlt.includes(result);
      if (!chained && !repairedBefore) return st;
      const altBaseHashes = capAlt(
        [result, ...flushingAlt, ...stageAlt],
        flushing.baseHash as string,
      );
      if (
        repairedBefore &&
        altCovers(stageAlt, altBaseHashes)
      ) return st;
      changed = true;
      return {
        ...st,
        baseHash: flushing.baseHash,
        altBaseHashes,
      };
    });
    if (!changed) return null;
    const items = repairedStages.flatMap((st) => st.items as unknown[]);
    return {
      payloadJson: JSON.stringify({ ...sibling, version: 2, items, stages: repairedStages }),
    };
  }
  return null;
}

/**
 * Whether a cross-kind save/delete sibling already carries the
 * repaired base for this flushing op (merge returned null
 * because there was nothing left to repair, not because the
 * sibling is unrelated). The flushing-failure transition uses
 * this to decide the flushing op is superseded by the sibling's
 * final state. Delete-lines flushing ops have no payload-level
 * baseHash — the sibling must sit on the first stage base for
 * its file with the last stage result in its alternates; the
 * old check compared against the absent payload baseHash and
 * never matched, so an already-repaired sibling left the
 * flushing delete-lines to retry over the final state.
 */
export function crossSiblingAlreadyRepaired(input: {
  flushingKind: string;
  flushingPayloadJson: string;
  siblingPayloadJson: string;
}): boolean {
  const parse = (json: string): Record<string, unknown> | null => {
    try {
      const v = JSON.parse(json) as unknown;
      return v && typeof v === "object" && !Array.isArray(v)
        ? (v as Record<string, unknown>)
        : null;
    } catch {
      return null;
    }
  };
  const flushing = parse(input.flushingPayloadJson);
  const sibling = parse(input.siblingPayloadJson);
  if (!flushing || !sibling) return false;
  const siblingBase =
    typeof sibling.baseHash === "string" ? sibling.baseHash : "";
  if (!siblingBase) return false;
  const siblingAlt = Array.isArray(sibling.altBaseHashes)
    ? sibling.altBaseHashes.filter(
        (h): h is string => typeof h === "string",
      )
    : [];
  if (input.flushingKind === "delete-lines") {
    if (!Array.isArray(flushing.stages)) return false;
    const fileStages = flushing.stages.filter(
      (st): st is Record<string, unknown> =>
        !!st &&
        typeof st === "object" &&
        !Array.isArray(st) &&
        (st as Record<string, unknown>).path === sibling.path,
    );
    if (fileStages.length === 0) return false;
    const firstBase = fileStages[0]!.baseHash;
    const lastAfter = fileStages[fileStages.length - 1]!.afterHash;
    return (
      siblingBase === firstBase &&
      typeof lastAfter === "string" &&
      siblingAlt.includes(lastAfter)
    );
  }
  return (
    typeof flushing.baseHash === "string" &&
    flushing.baseHash !== "" &&
    siblingBase === flushing.baseHash
  );
}

/**
 * Residual payload for a multi-file flushing delete-lines op
 * whose SOME files are superseded by cross-kind save/delete
 * siblings: cancelling the whole op (the old crossCancel)
 * silently dropped the other files' stages. The covered
 * files' stages are stripped and the op stays failed/retained
 * with only the uncovered stages; returns null when every
 * stage is covered (whole-op cancellation is then correct) or
 * the payload carries no valid stages.
 */
export function flushingDeleteLinesResidual(
  flushingPayloadJson: string,
  coveredPaths: ReadonlyArray<string>,
): { payloadJson: string; summary: string } | null {
  let flushing: Record<string, unknown>;
  try {
    const v = JSON.parse(flushingPayloadJson) as unknown;
    if (!v || typeof v !== "object" || Array.isArray(v)) return null;
    flushing = v as Record<string, unknown>;
  } catch {
    return null;
  }
  if (!Array.isArray(flushing.stages) || flushing.stages.length === 0) {
    return null;
  }
  const covered = new Set(coveredPaths);
  const stages = flushing.stages.filter(
    (st): st is Record<string, unknown> =>
      !!st &&
      typeof st === "object" &&
      !Array.isArray(st) &&
      typeof (st as Record<string, unknown>).path === "string" &&
      Array.isArray((st as Record<string, unknown>).items),
  );
  if (stages.length !== flushing.stages.length) return null;
  const residual = stages.filter((st) => !covered.has(st.path as string));
  if (residual.length === 0 || residual.length === stages.length) {
    return null;
  }
  const items = residual.flatMap((st) => st.items as unknown[]);
  return {
    payloadJson: JSON.stringify({
      ...flushing,
      version: 2,
      items,
      stages: residual,
    }),
    summary: `删除限制文案 ${items.length} 条（涉及 ${new Set(residual.map((st) => st.path)).size} 个文件，baseHash+上下文哈希校验，落盘前逐文件备份）`,
  };
}

/**
 * Version proof for a delete-file enqueued over a still-queued
 * save of the same file. The save is cancelled, so the disk
 * holds one of its proven states: its baseHash, one of its
 * altBaseHashes (two-level chain), or its newHash when the
 * save landed but the receipt was lost. Inheriting only the
 * baseHash (the old deleteFile) wedged the delete as a
 * conflict on exactly the alt/landed states. With no queued
 * save (or an unparseable one) the snapshot fallback stands
 * alone. A recreate save (baseHash "") falls back to the
 * snapshot hash for the base and still carries its alternates.
 */
export function deleteFileBaseFromPendingSave(
  pendingSavePayloadJson: string | null,
  fallbackBaseHash: string,
): { baseHash: string; altBaseHashes: string[] } {
  const sha256Re = /^[0-9a-f]{64}$/;
  const fallback = sha256Re.test(fallbackBaseHash) ? fallbackBaseHash : "";
  if (!pendingSavePayloadJson) {
    return { baseHash: fallback, altBaseHashes: [] };
  }
  let prev: Record<string, unknown>;
  try {
    const v = JSON.parse(pendingSavePayloadJson) as unknown;
    if (!v || typeof v !== "object" || Array.isArray(v)) {
      return { baseHash: fallback, altBaseHashes: [] };
    }
    prev = v as Record<string, unknown>;
  } catch {
    return { baseHash: fallback, altBaseHashes: [] };
  }
  const prevBase =
    typeof prev.baseHash === "string" && sha256Re.test(prev.baseHash)
      ? prev.baseHash
      : "";
  const baseHash = prevBase || fallback;
  const prevAlt = Array.isArray(prev.altBaseHashes)
    ? prev.altBaseHashes.filter(
        (h): h is string => typeof h === "string" && sha256Re.test(h),
      )
    : [];
  const newHash =
    typeof prev.newHash === "string" && sha256Re.test(prev.newHash)
      ? prev.newHash
      : "";
  // prevAlt is stored most-recent first; the landed result
  // outranks it, the cap then keeps the newest four.
  const altBaseHashes = [...new Set([newHash, ...prevAlt])]
    .filter((h) => sha256Re.test(h) && h !== baseHash)
    .slice(0, 4);
  return { baseHash, altBaseHashes };
}

/**
 * The delete-file write op for a file whose queued save (if
 * any) is being cancelled: payload carries the save's full
 * proven-state set (deleteFileBaseFromPendingSave), the alt
 * key is omitted entirely when there are no alternates.
 * Extracted so the enqueue conversion is behaviour-tested
 * instead of pinned by actions.ts source text.
 */
export function buildDeleteFileOp(
  path: string,
  pendingSavePayloadJson: string | null,
  fallbackBaseHash: string,
): {
  kind: "delete-file";
  dedupeKey: string;
  payload: { path: string; baseHash: string; altBaseHashes?: string[] };
  summary: string;
} {
  const { baseHash, altBaseHashes } = deleteFileBaseFromPendingSave(
    pendingSavePayloadJson,
    fallbackBaseHash,
  );
  return {
    kind: "delete-file",
    dedupeKey: `delete-file:${path}`,
    payload: {
      path,
      baseHash,
      ...(altBaseHashes.length > 0 ? { altBaseHashes } : {}),
    },
    summary: `删除文件 ${path}（落盘前先备份）`,
  };
}

/**
 * Flushing-failure verdict when cross-kind siblings cover the
 * flushing op: a multi-file delete-lines covered for only SOME
 * files keeps a residual op (covered stages stripped, status
 * failed/retained, error noting the takeover) instead of
 * whole-op cancellation dropping the other files' deletions;
 * full coverage (or a same-key sibling already carrying every
 * stage, where becoming failed would also hit the unique
 * index) cancels as superseded. No cross coverage = the plain
 * CASE verdict decides. Extracted from failFlushingWriteOps so
 * the persisted transition is behaviour-tested, not pinned.
 */
export function flushingFailureCrossVerdict(input: {
  crossCancel: boolean;
  hasSameKeySibling: boolean;
  flushingKind: string;
  flushingPayloadJson: string;
  crossCoveredPaths: ReadonlyArray<string>;
  error: string;
}):
  | { mode: "case" }
  | { mode: "cancelled"; error: string }
  | {
      mode: "residual";
      status: "failed";
      error: string;
      payloadJson: string;
      summary: string;
    } {
  if (!input.crossCancel) return { mode: "case" };
  const residual =
    !input.hasSameKeySibling && input.flushingKind === "delete-lines"
      ? flushingDeleteLinesResidual(
          input.flushingPayloadJson,
          input.crossCoveredPaths,
        )
      : null;
  if (!residual) {
    return { mode: "cancelled", error: supersededByQueuedError(input.error) };
  }
  return {
    mode: "residual",
    status: "failed",
    error: `${input.error}（其中 ${input.crossCoveredPaths.length} 个文件已有更新排队接管，本项保留其余文件 stage 重试）`,
    payloadJson: residual.payloadJson,
    summary: residual.summary,
  };
}

/**
 * Legacy-sweep candidate predicate: summary non-blank under
 * the same whitespace definition JS String.trim uses (the
 * push composer trims with JS). SQLite trim(x) strips spaces
 * only, so a summary of "\n\t" passed the old predicate,
 * occupied one of the sweep's limit(5) slots, and then
 * composed to nothing. char(...) lists every code point JS
 * trim removes.
 */
export const NON_BLANK_SUMMARY_SQL =
  "length(trim(summary, char(9, 10, 11, 12, 13, 32, 160, 5760, " +
  "8192, 8193, 8194, 8195, 8196, 8197, 8198, 8199, 8200, 8201, " +
  "8202, 8232, 8233, 8239, 8287, 12288, 65279))) > 0";

/**
 * Deploy-stamp normalization, mirroring tools/check_update.py
 * normalize_stamp exactly (the About page read this through
 * the privileged handler while update checks read it through
 * the script; the two verdicts must not drift): canonical
 * {version:1, commit, deployedAt, source}; legacy shapes
 * (commitSha / SHA-in-version, source from mode) read
 * compatibly. Legacy writers stamped naive local ISO8601
 * deployedAt, so a timezone is required only on canonical
 * stamps — the naive value is preserved verbatim, exactly as
 * the script preserves it (the next deploy rewrites
 * canonical). Any field needing normalization (commit OR
 * source) makes the stamp legacy.
 */
export function normalizeSchemeStamp(
  stamp: Record<string, unknown>,
):
  | {
      ok: true;
      version: 1;
      commit: string;
      deployedAt: string;
      source: string;
      repoDir: string;
    }
  | { ok: false; error: string } {
  const fail = (error: string) => ({ ok: false as const, error });
  const shaRe = /^[0-9a-fA-F]{7,64}$/;
  const rawVersion = stamp.version;
  if (
    typeof rawVersion === "boolean" ||
    (typeof rawVersion === "number" && rawVersion !== 1)
  ) {
    return fail("版本戳 version 不是 1。");
  }
  let legacy = false;
  let commit = typeof stamp.commit === "string" ? stamp.commit : "";
  if (!shaRe.test(commit)) {
    legacy = true;
    commit = typeof stamp.commitSha === "string" ? stamp.commitSha : "";
    if (!shaRe.test(commit)) {
      commit = typeof rawVersion === "string" ? rawVersion : "";
    }
    if (!shaRe.test(commit)) return fail("版本戳 commit 不是合法 SHA。");
  } else if (rawVersion !== 1) {
    return fail("版本戳 version 不是 1。");
  }
  let source = typeof stamp.source === "string" ? stamp.source : "";
  if (source !== "archive" && source !== "clone") {
    legacy = true;
    if (stamp.mode === "maintainer") source = "clone";
    else if (
      stamp.mode === "normal" ||
      stamp.mode === "archive" ||
      "commitSha" in stamp ||
      typeof rawVersion === "string"
    ) source = "archive";
    else return fail('版本戳 source 不是 "archive"/"clone"。');
  }
  const deployedAt =
    typeof stamp.deployedAt === "string" ? stamp.deployedAt : "";
  if (!deployedAt.trim()) return fail("版本戳缺 deployedAt。");
  // No trim: surrounding whitespace is malformed on the script
  // side too (strict shared grammar, see isIso8601StampTime).
  if (!isIso8601StampTime(deployedAt, legacy)) {
    return fail(
      legacy
        ? "版本戳 deployedAt 不是 ISO8601。"
        : "版本戳 deployedAt 不是带时区的 ISO8601。",
    );
  }
  if (
    stamp.repoDir !== undefined &&
    stamp.repoDir !== null &&
    typeof stamp.repoDir !== "string"
  ) {
    return fail("版本戳 repoDir 不可用。");
  }
  const repoDir = typeof stamp.repoDir === "string" ? stamp.repoDir : "";
  if (
    stamp.repoDir !== undefined &&
    stamp.repoDir !== null &&
    (repoDir.length > 500 ||
      !repoDir.trim() ||
      [...repoDir].some((c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127))
  ) {
    return fail("版本戳 repoDir 不可用。");
  }
  return { ok: true, version: 1, commit, deployedAt, source, repoDir };
}

/**
 * Strict stamp-time grammar, identical in check_update.py /
 * bootstrap.py / memory_audit.py (_is_iso8601_stamp_time):
 * extended ISO date, optional T/space time, optional timezone
 * (Z or ±HH / ±HHMM / ±HH:MM[:SS]) whose total magnitude is
 * < 24h. Surrounding whitespace, basic format (20260101),
 * week dates and arbitrary separators — accepted by Python's
 * datetime.fromisoformat — are rejected on both sides, so the
 * About page and the update check cannot disagree. Component
 * overflow (Feb 30, hour 99) is rejected, not rolled over the
 * way Date.parse rolls it. Naive values only for legacy.
 */
function isIso8601StampTime(value: string, allowNaive: boolean): boolean {
  const m =
    /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?[ \t]*(Z|[+-]\d{2}(?::\d{2}(?::\d{2})?|\d{2})?)?)?$/.exec(
      value,
    );
  if (!m) return false;
  const [, y, mo, d, h = "0", mi = "0", s = "0", tz] = m;
  if (!tz && !allowNaive) return false;
  if (tz && tz !== "Z") {
    const digits = tz.slice(1).replace(/:/g, "").padEnd(6, "0");
    const offset =
      Number(digits.slice(0, 2)) * 3600 +
      Number(digits.slice(2, 4)) * 60 +
      Number(digits.slice(4, 6));
    if (offset >= 24 * 3600) return false;
  }
  // Explicit year handling: Date.UTC maps years 0-99 to
  // 1900-1999, so 0099 was rejected here while Python's
  // datetime(99, ...) accepts it. setUTCFullYear takes the
  // year literally; year 0 stays rejected (Python datetime
  // has no year 0). Overflow (Feb 30, hour 99) rolls over
  // and fails the component comparison below.
  const year = +y!;
  if (year < 1) return false;
  const dt = new Date(0);
  dt.setUTCFullYear(year, +mo! - 1, +d!);
  dt.setUTCHours(+h, +mi, +s, 0);
  return (
    dt.getUTCFullYear() === year &&
    dt.getUTCMonth() === +mo! - 1 &&
    dt.getUTCDate() === +d! &&
    dt.getUTCHours() === +h &&
    dt.getUTCMinutes() === +mi &&
    dt.getUTCSeconds() === +s
  );
}

/* ---------------- pending-mirror dedupe identity ----------------- */

/**
 * Content-addressed identity of a pending-mirror payload: count +
 * ids ONLY. The payload also carries setAt (the fencing stamp the
 * apply script compares against the mirror file's updatedAt so a
 * late old batch never rolls a newer mirror back), but setAt is
 * not part of the state — re-enqueueing the same count/ids with a
 * fresh setAt is the same state and must keep/skip like
 * whitelist-sync, never churn a new op (and a new wake) per poll.
 * Returns null for a payload that does not prove a well-formed
 * mirror state (unparseable, count/ids disagreeing): such a row
 * is never judged same-state.
 */
export function pendingMirrorStateKey(payloadJson: string): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(payloadJson) as unknown;
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return null;
  }
  const p = parsed as Record<string, unknown>;
  if (
    typeof p.count !== "number" ||
    !Number.isInteger(p.count) ||
    p.count < 0 ||
    !Array.isArray(p.ids) ||
    !p.ids.every(
      (id) => typeof id === "number" && Number.isInteger(id) && id > 0,
    ) ||
    p.count !== p.ids.length
  ) {
    return null;
  }
  return JSON.stringify([p.count, p.ids]);
}

/** Same pending-mirror state (count+ids), ignoring setAt. */
export function samePendingMirrorState(
  aPayloadJson: string,
  bPayloadJson: string,
): boolean {
  const a = pendingMirrorStateKey(aPayloadJson);
  return a !== null && a === pendingMirrorStateKey(bPayloadJson);
}

/* ---------------- pending-push claim fencing (markPushed) -------- */

export type MarkPushedDecision =
  | "transition"
  | "already-pushed"
  | "reject-stale-claim"
  | "reject-not-claimed";

/**
 * Fencing verdict for a markPushed receipt. `attempts` is the
 * claim generation listPendingPushes handed out and is REQUIRED
 * on the receipt: only the exact claim (status=claimed, same
 * generation) may transition the row. A pushed row receipts
 * idempotently ONLY for the same generation that pushed it — a
 * stale claimer whose claim expired and was re-claimed (and
 * pushed) by someone else must not get a success receipt for a
 * push it did not make. Pending/failed rows were never claimed
 * (or the claim already receipted failed), so no receipt lands
 * without a fresh claim first.
 */
export function markPushedDecision(
  row: { status: string; attempts: number },
  receiptAttempts: number,
): MarkPushedDecision {
  if (row.status === "pushed") {
    return row.attempts === receiptAttempts
      ? "already-pushed"
      : "reject-stale-claim";
  }
  if (row.status !== "claimed") return "reject-not-claimed";
  return row.attempts === receiptAttempts
    ? "transition"
    : "reject-stale-claim";
}

/* ---------------- CAS read-modify-write (injected effects) ------- */

export interface CasMutateDeps<T> {
  /** Raw persisted value ("" = absent). */
  readRaw: () => Promise<string>;
  /** Parse/normalize a raw value into state. */
  parse: (raw: string) => T;
  /** Land `next` only if the persisted raw still equals prevRaw. */
  cas: (prevRaw: string, next: T) => Promise<boolean>;
}

/**
 * CAS read-modify-write loop with injected effects (the
 * repo_update_state writers in actions.ts are the production
 * caller; tests inject an in-memory store). The mutate callback
 * recomputes from the FRESHEST persisted state on every attempt
 * and may return null to leave state as-is. `committed` is true
 * only when the desired state actually stands because of this
 * call — the CAS landed, or the persisted state already equalled
 * the desired one. A null verdict (a newer writer owns the
 * state) and retry exhaustion are committed=false: callers must
 * not report success from a side-effect flag set inside the
 * callback, which fires even on attempts whose CAS then loses.
 */
export async function casMutate<T>(
  deps: CasMutateDeps<T>,
  mutate: (prev: T) => T | null,
  maxAttempts = 3,
): Promise<{ state: T; committed: boolean }> {
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const raw = await deps.readRaw();
    const prev = deps.parse(raw);
    const next = mutate(prev);
    if (!next) return { state: prev, committed: false };
    if (JSON.stringify(next) === JSON.stringify(prev)) {
      return { state: prev, committed: true };
    }
    if (await deps.cas(raw, next)) return { state: next, committed: true };
  }
  return { state: deps.parse(await deps.readRaw()), committed: false };
}

/* ---------------- write-queue preview items ---------------------- */

export const WRITE_OP_KIND_LABELS: Record<string, string> = {
  "whitelist-sync": "白名单同步",
  "pending-mirror": "待推送镜像同步",
  "evidence-card-setting": "证据卡片开关同步",
  "praise-memory-setting": "夸奖记忆开关同步",
  "inventory-scope-setting": "盘点范围同步",
  "save-file": "保存文件",
  "delete-file": "删除文件",
  "delete-lines": "删除限制文案行",
  "hook-toggle": "钩子启停",
  "delete-backups": "删除备份",
};
export const WRITE_OP_STATUS_LABELS: Record<string, string> = {
  pending: "待落盘",
  flushing: "落盘中",
  failed: "落盘失败（保留重试）",
  cancelled: "已取消（只读不可落盘）",
};

function previewTargetList(paths: string[]): string {
  const uniq = [...new Set(paths.filter(Boolean))];
  if (uniq.length === 0) return "";
  if (uniq.length <= 3) return uniq.join("、");
  return `${uniq.slice(0, 3).join("、")} 等 ${uniq.length} 个文件`;
}

export interface WriteQueuePreviewRow {
  id: number;
  kind: string;
  payloadJson: string;
  summary: string;
  status: string;
  error: string;
  attempts: number;
  createdAt: Date;
  updatedAt: Date;
}

/** Target file an op will land on, derived from the payload's
 * path-like fields only (never the payload content itself). */
export function writeQueuePreviewTarget(
  row: Pick<WriteQueuePreviewRow, "kind" | "payloadJson">,
): string {
  let payload: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(row.payloadJson) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      payload = parsed as Record<string, unknown>;
    }
  } catch {
    // Unparseable payload: preview still lists the op by summary.
  }
  const str = (v: unknown) => (typeof v === "string" ? v : "");
  switch (row.kind) {
    case "save-file":
    case "delete-file":
      return str(payload.path);
    case "delete-lines": {
      const stages = Array.isArray(payload.stages) ? payload.stages : [];
      const items = Array.isArray(payload.items) ? payload.items : [];
      const paths = [
        ...stages.map((st) =>
          st && typeof st === "object"
            ? str((st as Record<string, unknown>).path)
            : "",
        ),
        ...items.map((it) =>
          it && typeof it === "object"
            ? str((it as Record<string, unknown>).path)
            : "",
        ),
      ];
      return previewTargetList(paths);
    }
    case "delete-backups": {
      const names = Array.isArray(payload.names)
        ? payload.names.filter((n): n is string => typeof n === "string")
        : [];
      const shown = names.slice(0, 3).join("、");
      const suffix = names.length > 3 ? ` 等 ${names.length} 个备份` : "";
      return `~/workspace/memory-tools/backups/${shown ? `（${shown}${suffix}）` : ""}`;
    }
    case "hook-toggle":
      return str(payload.hookId)
        ? `~/hooks/definitions/${str(payload.hookId)}.json`
        : "~/hooks/definitions/";
    case "whitelist-sync":
      return "~/workspace/memory-tools/restriction-whitelist.json";
    case "pending-mirror":
      return "~/workspace/memory-tools/pending-push.json";
    case "evidence-card-setting":
      return "~/workspace/memory-tools/evidence-card.json";
    case "praise-memory-setting":
      return "~/workspace/memory-tools/praise-memory.json";
    case "inventory-scope-setting":
      return "~/workspace/memory-tools/inventory-scope.json";
    default:
      return "";
  }
}

/**
 * Why a cancelled op was cancelled, as an explicit field so the
 * client never has to guess from the error text: "readonly" (a
 * readonly script/tool target, refused), "superseded" (a praise
 * setting replaced by a newer desired settingId) or
 * "superseded-by-queued" (a flushing payload replaced by a newer
 * queued payload for the same target). "" when not cancelled.
 * The praise literal mirrors praiseMemorySetting
 * .PRAISE_SUPERSEDED_ERROR.
 */
export type WriteOpCancelledKind =
  | ""
  | "readonly"
  | "superseded"
  | "superseded-by-queued";

export function writeOpCancelledKind(row: {
  status: string;
  error: string;
}): WriteOpCancelledKind {
  if (row.status !== "cancelled") return "";
  if (
    row.error === "superseded by newer praise setting" ||
    row.error === SETTING_SUPERSEDED_ERROR
  )
    return "superseded";
  if (row.error.startsWith(WRITE_OP_SUPERSEDED_BY_QUEUED_ERROR)) {
    return "superseded-by-queued";
  }
  return "readonly";
}

export interface WriteQueuePreviewItem {
  id: number;
  kind: string;
  kindLabel: string;
  target: string;
  summary: string;
  status: string;
  statusLabel: string;
  /** True when cancelled because a newer state superseded it
   * (praise setting or queued payload) — not a failure, never
   * retried, excluded from the dialog's 待落盘 count. */
  superseded: boolean;
  cancelledKind: WriteOpCancelledKind;
  enqueuedAt: string;
  updatedAt: string;
  attempts: number;
  error: string;
}

/** Build one preview item. `fmtTime` formats enqueue/update
 * instants for display (actions.ts passes its Asia/Shanghai
 * formatter); the item NEVER carries payloadJson/batchId/token. */
export function buildWriteQueuePreviewItem(
  row: WriteQueuePreviewRow,
  fmtTime: (d: Date) => string,
): WriteQueuePreviewItem {
  const cancelledKind = writeOpCancelledKind(row);
  const superseded =
    cancelledKind === "superseded" ||
    cancelledKind === "superseded-by-queued";
  return {
    id: row.id,
    kind: row.kind,
    kindLabel: WRITE_OP_KIND_LABELS[row.kind] ?? row.kind,
    target: writeQueuePreviewTarget(row).slice(0, 500),
    summary: row.summary.slice(0, 500),
    status: row.status,
    // Superseded rows reuse terminal "cancelled" but are not
    // readonly refusals — label them honestly.
    statusLabel:
      cancelledKind === "superseded"
        ? row.kind === "praise-memory-setting"
          ? "已取消（被更新的夸奖开关取代）"
          : "已取消（被更新设置取代）"
        : cancelledKind === "superseded-by-queued"
          ? "已取消（已有更新排队，旧载荷不再重试）"
          : (WRITE_OP_STATUS_LABELS[row.status] ?? row.status),
    superseded,
    cancelledKind,
    enqueuedAt: fmtTime(row.createdAt),
    updatedAt: fmtTime(row.updatedAt),
    attempts: row.attempts,
    error:
      cancelledKind === "superseded"
        ? row.kind === "praise-memory-setting"
          ? "已被更新的夸奖记忆开关设置取代，不会落盘"
          : "已被更新的设置取代，不会落盘"
        : row.error.slice(0, 500),
  };
}

/* ---------------- enqueue summary / done-dedupe / overlay -------- */

/**
 * An enqueue that already landed in the queue must not throw
 * because the summary read afterwards failed: callers treat a
 * throw as "never queued" and roll back the optimistic snapshot
 * (and restore ops the enqueue cancelled), which would revert
 * UI state for an op that IS queued and resurrect cancelled
 * predecessors. Summary failure degrades to the fallback; the
 * next poll re-reads the real counts.
 */
export async function settleEnqueuedSummary<T>(
  load: () => Promise<T>,
  fallback: T,
): Promise<T> {
  try {
    return await load();
  } catch {
    return fallback;
  }
}

/**
 * Kinds that must never recentDone-dedupe: explicit owner file
 * actions whose identical payload may legitimately need to land
 * again (file reverted/recreated since the identical payload
 * landed — delete-backups names can be recreated by a later
 * edit's backup). The apply script's own checks arbitrate.
 */
export const DONE_DEDUPE_EXEMPT_KINDS = new Set([
  "save-file",
  "delete-file",
  "delete-lines",
  "delete-backups",
]);

export interface OverlayOpRow {
  id: number;
  kind: string;
  status: string;
  createdAt: Date;
  appliedAt: Date | null;
}

/**
 * Snapshot overlay order + inclusion. DONE file ops whose
 * landing (appliedAt) is AFTER the incoming snapshot's
 * capturedAt also overlay: that collect predates the landing,
 * so without the overlay an old collect resurrects a deleted
 * file / reverts a landed save. Done ops landed before the
 * collect are already reflected in it and never overlay.
 * ORDER is authored order (createdAt, bumped on payload
 * replace) for done and active alike — never appliedAt for
 * done vs createdAt for active: a save created first but
 * landing late (appliedAt after a delete authored against its
 * content) sorted AFTER that delete, so the overlay replayed
 * delete-then-save and resurrected the deleted file on the old
 * snapshot; symmetrically a late-landing delete overwrote a
 * recreate save authored after it. appliedAt decides
 * inclusion only; createdAt decides sequence.
 */
export function sortOverlayOps<T extends OverlayOpRow>(
  rows: ReadonlyArray<T>,
  capturedAt: string,
): T[] {
  const capturedMs = parseCapturedAtMs(capturedAt);
  const effectiveMs = (r: T): number => r.createdAt.getTime();
  return rows
    .filter((r) => {
      if (r.status === "pending" || r.status === "flushing" || r.status === "failed") {
        return true;
      }
      if (r.status !== "done" || !r.appliedAt) return false;
      if (!DONE_DEDUPE_EXEMPT_KINDS.has(r.kind) && r.kind !== "hook-toggle") {
        return false;
      }
      return Number.isFinite(capturedMs) && r.appliedAt.getTime() > capturedMs;
    })
    .sort((a, b) => effectiveMs(a) - effectiveMs(b) || a.id - b.id);
}

/* ---------------- snapshot version publish guard ----------------- */

/** Counter suffix of a composed snapshot version "capturedAt|N". */
export function snapshotVersionCounter(version: string): number {
  const m = /\|(\d+)$/.exec(version);
  return m ? Number(m[1]) : 0;
}

/**
 * A bump may publish its composed version only when its counter
 * is at least the standing one: concurrent bumps assign counters
 * atomically but publish afterwards, so an older bump finishing
 * last must not regress the version the poll compares against.
 */
export function shouldPublishSnapshotVersion(
  existingVersion: string,
  candidateCounter: number,
): boolean {
  return candidateCounter >= snapshotVersionCounter(existingVersion);
}

/* ---------------- pending-push sweep eligibility ----------------- */

/**
 * Runs the legacy sweep may queue for main-chat push: finished
 * with a conclusion. A CANCELLED run (owner stopped it) must
 * never be swept — its summary is the stop notice, and pushing
 * it resurrects a task the owner explicitly abandoned. Running
 * runs queue via their own write-back.
 */
export function isSweepableRunStatus(status: string): boolean {
  return status === "done" || status === "failed";
}

/* ---------------- audit child environment ------------------------ */

/**
 * Environment for the privileged audit child: strip interpreter /
 * loader injection vars (PYTHONPATH & friends, GIT_*, LD_*,
 * DYLD_*) inherited from the space runtime, then pin home/repo
 * and the per-run integrity token the audit echoes back as
 * sha256(token) — collector parity, so a static "print OK"
 * script or stale output cannot pass as a clean audit.
 */
export function auditChildEnv(
  base: Record<string, string | undefined>,
  home: string,
  repoDir: string,
  integrityToken: string,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(base)) {
    if (v === undefined) continue;
    if (/^(PYTHON|GIT_|LD_|DYLD_)/.test(k)) continue;
    env[k] = v;
  }
  env.HOME = home;
  env.MEMORY_TOOLS_HOME = home;
  env.MEMORY_REPO_DIR = repoDir;
  env.MEMORY_AUDIT_INTEGRITY_TOKEN = integrityToken;
  return env;
}

/** Audit output cap: beyond this the run is an overflow failure,
 * never a pass and never a silent truncation. */
export const AUDIT_OUTPUT_MAX_BYTES = 2 * 1024 * 1024;

/* ---------------- snapshot integrity (round-5 audit) ------------- */

/**
 * A snapshot file may be treated as complete/editable only when it
 * is not flagged truncated AND the carried content length equals
 * the declared char count. Budget-omitted content used to ride in
 * as content="" + truncated=false + full chars/hash (the stored
 * copy was empty, so incremental backfill produced nothing), which
 * the UI then offered as an editable empty file. Any mismatch is
 * incomplete: callers mark it truncated (never editable) and the
 * next incremental import re-transfers it (known hasContent=false).
 */
export function snapshotFileContentComplete(file: {
  truncated: boolean;
  chars: number;
  content: string;
}): boolean {
  return !file.truncated && file.chars === codePointLength(file.content);
}

/** First duplicated key in a snapshot entry list, or null.
 * Duplicate file paths / backup names are rejected outright:
 * first-wins vs last-wins differed between the map-building
 * import path and the list-scanning read paths. */
export function duplicateSnapshotKey(
  keys: readonly string[],
): string | null {
  const seen = new Set<string>();
  for (const key of keys) {
    if (seen.has(key)) return key;
    seen.add(key);
  }
  return null;
}

/**
 * Incremental-transfer verdict for one collected file. Content
 * must cross the channel when the hash moved OR when the stored
 * copy is incomplete (budget-omitted earlier) and the collect now
 * carries the complete text — hash equality alone used to keep
 * the empty stored copy forever. A collect entry whose declared
 * chars disagree with its carried content (and whose content does
 * not hash-verify as the complete text) is incomplete by
 * definition: it is reported truncated, never as a complete file.
 * When the content DOES hash-verify, chars is healed to the real
 * length instead of truncating a provably complete file.
 */
export function collectedFileTransfer(input: {
  knownHash: string | undefined;
  knownHasContent: boolean;
  contentHash: string;
  chars: number;
  content: string;
  truncated: boolean;
  contentHashMatchesContent: boolean;
}): { changed: boolean; truncated: boolean; chars: number } {
  let { chars, truncated } = input;
  const contentChars = codePointLength(input.content);
  if (!truncated && chars !== contentChars) {
    if (input.contentHashMatchesContent) {
      chars = contentChars;
    } else {
      truncated = true;
    }
  }
  const completeAvailable =
    !truncated && chars === contentChars;
  const changed =
    !input.contentHash ||
    input.knownHash !== input.contentHash ||
    (completeAvailable && input.knownHash !== undefined && !input.knownHasContent);
  return { changed, truncated, chars };
}

/* ---------------- restriction scan cache completeness ------------ */

/**
 * Cache verdict for one file's restriction hits. Only a complete
 * file (not truncated, chars == carried length, and a declared
 * sha256 that matches the carried content when computed) may
 * reuse or populate the scan cache: partial hits cached under the
 * full contentHash used to be replayed as the complete result
 * once the budget recovered. The key embeds completeness (and a
 * version bump) so pre-fix partial rows can never match.
 */
export function restrictionScanCachePlan(file: {
  truncated: boolean;
  chars: number;
  content: string;
  contentHash: string;
  carriedHash?: string;
  fallbackHash: string;
}): { complete: boolean; cacheKey: string | null } {
  const complete =
    snapshotFileContentComplete(file) &&
    !(
      /^[0-9a-f]{64}$/.test(file.contentHash) &&
      file.carriedHash !== undefined &&
      file.carriedHash !== file.contentHash
    );
  if (!complete) return { complete: false, cacheKey: null };
  return {
    complete: true,
    cacheKey: `full-line-v3:complete:${file.contentHash || file.fallbackHash}`,
  };
}

/* ---------------- write-queue flush backoff / batching ----------- */

export interface FlushCandidateRow {
  status: string;
  attempts: number;
  createdAtMs: number;
  updatedAtMs: number;
}

/** Auto-retry backoff after a failed flush attempt: 2m, 4m, then
 * the attempts cap (<3) stops auto-retry entirely. A just-failed
 * op must never re-wake on the next 6-12s poll. */
export function failedFlushBackoffMs(attempts: number): number {
  if (attempts < 1) return 0;
  return Math.min(2 * 60_000 * 2 ** (attempts - 1), 30 * 60_000);
}

/**
 * Stranded-flush trigger: only an ELIGIBLE row may trigger.
 * Pending rows are eligible once stranded (> strandedMs old);
 * failed rows only after their failure backoff AND under the
 * attempts cap. An attempts-exhausted failed row is never
 * eligible, so it cannot permanently trigger an immediate flush
 * of every fresh pending op (fresh ops keep batching until
 * leave / their own stranded age). `force` (daily refresh)
 * bypasses age/backoff but not the attempts cap.
 */
export function strandedFlushEligible(
  rows: readonly FlushCandidateRow[],
  nowMs: number,
  strandedMs: number,
  force = false,
): boolean {
  return rows.some((r) => {
    if (r.status === "pending") {
      return force || nowMs - r.createdAtMs > strandedMs;
    }
    if (r.status === "failed") {
      if (r.attempts >= 3) return false;
      return (
        force ||
        (nowMs - r.createdAtMs > strandedMs &&
          nowMs - r.updatedAtMs >= failedFlushBackoffMs(r.attempts))
      );
    }
    return false;
  });
}

/**
 * Leave-flush target verdict (multi-tab): a failed op inside its
 * backoff is not retried just because another tab hid — repeated
 * tab switching used to re-wake per switch. Pending ops always
 * flush on leave; manual flush retries everything explicitly.
 */
export function leaveFlushIncludesFailed(
  row: FlushCandidateRow,
  nowMs: number,
): boolean {
  return (
    row.status === "failed" &&
    nowMs - row.updatedAtMs >= failedFlushBackoffMs(row.attempts)
  );
}

/* ---------------- storeSnapshot side-effect freshness ------------ */

/**
 * Side effects of a stored snapshot (whitelist prune, meta,
 * version bump, audit mirror, refresh-error clear) may run only
 * while no NEWER snapshot stands: a slow store finishing after a
 * newer one landed must not prune/overwrite/clear against its
 * stale view. Equal capturedAt still applies (force re-import);
 * an unparseable standing value does not block (it heals on the
 * next store, and this store just CAS-won over it or it appeared
 * after — either way it is not provably newer).
 */
export function snapshotSideEffectsFresh(
  standingCapturedAt: string | null,
  ownCapturedAt: string,
): boolean {
  if (!standingCapturedAt) return true;
  return !isOlderCapturedAt(ownCapturedAt, standingCapturedAt);
}

/* ---------------- pending-push claim reporting ------------------- */

/**
 * Honest claim report: `capped` means claimable candidates
 * exceeded the per-call cap (more remain for the next claim),
 * regardless of how many this call won; a mirror-enqueue failure
 * after claiming is reported in `error` WITHOUT discarding the
 * claimed pushes (the claim already landed — swallowing it left
 * entries claimed-but-undelivered until TTL expiry).
 */
export function pendingClaimReport(input: {
  candidateCount: number;
  cap: number;
  mirrorError: string;
}): { capped: boolean; error: string } {
  return {
    capped: input.candidateCount > input.cap,
    error: input.mirrorError
      ? `已领取待推送条目，但同步待推送镜像入队失败：${input.mirrorError}（领取结果有效，请照常推送并回执）`
      : "",
  };
}

/* ---------------- boolean desired-state parsing ------------------ */

export interface BoolDesiredState {
  enabled: boolean;
  settingId: string | null;
  present: boolean;
  /** Stored value exists but is neither valid JSON desired state
   * nor a legacy bare boolean: corrupt. Callers must surface an
   * error and preserve the raw value — never migrate it to a
   * default and sync that default to the home file. */
  corrupt: boolean;
}

/**
 * Parse a boolean setting's desired state: absent = default,
 * legacy "1"/"0"/"true"/"false" = present without settingId,
 * JSON {enabled:boolean, settingId?:string} = current shape.
 * Anything else (garbage text, JSON with non-boolean enabled,
 * non-string settingId, arrays/numbers) is corrupt, NOT a
 * default: the old parser read garbage as OFF/ON and the read
 * path then migrated + synced that invented value home.
 */
export function parseBoolDesiredState(
  raw: string,
  defaultEnabled: boolean,
): BoolDesiredState {
  if (!raw) {
    return { enabled: defaultEnabled, settingId: null, present: false, corrupt: false };
  }
  if (raw === "1" || raw === "true") {
    return { enabled: true, settingId: null, present: true, corrupt: false };
  }
  if (raw === "0" || raw === "false") {
    return { enabled: false, settingId: null, present: true, corrupt: false };
  }
  try {
    const v: unknown = JSON.parse(raw);
    if (v && typeof v === "object" && !Array.isArray(v)) {
      const o = v as Record<string, unknown>;
      if (
        typeof o.enabled === "boolean" &&
        (o.settingId === undefined ||
          o.settingId === null ||
          typeof o.settingId === "string")
      ) {
        return {
          enabled: o.enabled,
          settingId:
            typeof o.settingId === "string" && o.settingId
              ? o.settingId
              : null,
          present: true,
          corrupt: false,
        };
      }
    }
  } catch {
    // fall through to corrupt
  }
  return { enabled: defaultEnabled, settingId: null, present: true, corrupt: true };
}
