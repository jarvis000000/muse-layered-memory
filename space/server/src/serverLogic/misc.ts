// serverLogic/misc.ts — moved verbatim from serverLogic.ts (move-only refactor, stage 1).
import { AUDIT_SLICE_CAPS } from "./audit";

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
