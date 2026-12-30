// serverLogic/audit.ts — moved verbatim from serverLogic.ts (move-only refactor, stage 1).
import { CAPTURED_AT_MAX_FUTURE_MS, isValidCapturedAt, parseCapturedAtMs } from "./misc";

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

/* ---------------- limit truncation verdict ----------------------- */

/** Capped-list verdict for limit(N+1)-style fetches: callers fetch
 * one extra row so truncation is reported, never silent. */
export function cappedList<T>(
  rows: ReadonlyArray<T>,
  limit: number,
): { items: T[]; capped: boolean } {
  return { items: rows.slice(0, limit), capped: rows.length > limit };
}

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
