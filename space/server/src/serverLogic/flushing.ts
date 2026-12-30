// serverLogic/flushing.ts — moved verbatim from serverLogic.ts (move-only refactor, stage 1).
import { sqlStringLiteral, supersededByQueuedError } from "./writeQueue";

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

/** Error the stale-expire sweep records on a flushing op whose
 * agent never receipted within the flush window. */
export const WRITE_OP_FLUSH_TIMEOUT_ERROR =
  "落盘超时：唤醒的 Muse 超过 12 分钟未回执，已保留在队列，下次离开空间或点「立即落盘」自动重试。";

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
