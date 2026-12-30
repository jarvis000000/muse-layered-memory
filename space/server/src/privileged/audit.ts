// privileged/audit.ts — moved verbatim from privileged.ts (move-only refactor, stage 2).
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, realpath } from "node:fs/promises";
import { basename, dirname, join, relative, sep } from "node:path";
import { isInventoried } from "../pathPolicy";
import { AUDIT_OUTPUT_MAX_BYTES, auditChildEnv, auditVerdictFromRun, repoDirWithinHome, resolveRepoDir, stampRepoDirEscapeWarning } from "../serverLogic";
import { readBoundedBytes, readBoundedText, realpathWithin } from "./fs";

/**
 * Deploy-stamp text with the check bound to the inode read.
 * Node has no openat, so a parent-directory swap between the
 * lstat/realpath check and the open cannot be prevented by
 * O_NOFOLLOW alone (it only covers the final component): the
 * stamp is therefore re-verified AFTER the read — same
 * dev/ino/size/mtime and the real path still inside
 * ~/workspace/memory-tools — and any change discards the text
 * instead of trusting a stamp that arrived through a swapped
 * parent. Hardlinked stamps are refused too (Python parity:
 * the other name is unknowable). Returns null for
 * missing/non-regular/symlink/hardlink/oversize/escaped/changed.
 */
export async function readStampText(home: string): Promise<string | null> {
  const abs = join(home, "workspace/memory-tools/scheme-version.json");
  try {
    const lst = await lstat(abs);
    if (
      !lst.isFile() ||
      lst.isSymbolicLink() ||
      lst.nlink > 1 ||
      lst.size > 64 * 1024
    ) {
      return null;
    }
    if (!(await realpathWithin(home, abs, "workspace/memory-tools"))) {
      return null;
    }
    const text = await readBoundedText(abs, 64 * 1024, { nofollow: true });
    if (text === null || text.length > 64 * 1024) return null;
    const after = await lstat(abs);
    if (
      after.dev !== lst.dev ||
      after.ino !== lst.ino ||
      after.size !== lst.size ||
      after.mtimeMs !== lst.mtimeMs ||
      after.nlink > 1 ||
      !(await realpathWithin(home, abs, "workspace/memory-tools"))
    ) {
      return null;
    }
    return text;
  } catch {
    return null;
  }
}

/**
 * Audit repo resolution, collector/apply parity: the operator's
 * $MEMORY_REPO_DIR wins, else the deploy stamp's repoDir (archive
 * extract dir), else the default clone path. The escape warning
 * below names MEMORY_REPO_DIR as the way to declare an outside-
 * home repo, so this channel must read it (documented order
 * $MEMORY_REPO_DIR > stamp repoDir > default) or following the
 * warning could never clear the degraded verdict; when set, the
 * stamp repoDir is not consulted and cannot warn.
 * "~" expands against the resolved owner home, never the privileged
 * runtime's own $HOME. A missing/unreadable/symlink stamp falls back
 * to the clone path (the audit then reports degraded if absent).
 * Containment parity too: a stamp repoDir escaping home (absolute
 * outside, "~/..", symlink out) is ignored with one warning —
 * this channel passes --repo explicitly, so without the check the
 * audit would hash-compare against an attacker-chosen "repo" and
 * without the warning a legitimate outside-home repo would
 * degrade silently instead of pointing at MEMORY_REPO_DIR.
 */
async function resolveAuditRepoDir(
  home: string,
): Promise<{ repoDir: string; warning: string | null }> {
  const fallback = join(home, "workspace/muse-layered-memory");
  const envRepo = process.env.MEMORY_REPO_DIR;
  if (
    typeof envRepo === "string" &&
    envRepo &&
    envRepo.length <= 500 &&
    !/[\u0000-\u001f]/.test(envRepo)
  ) {
    return { repoDir: resolveRepoDir(home, envRepo), warning: null };
  }
  try {
    const stampText = await readStampText(home);
    if (stampText === null) return { repoDir: fallback, warning: null };
    const parsed: unknown = JSON.parse(stampText);
    const repoDir =
      parsed && typeof parsed === "object"
        ? (parsed as Record<string, unknown>).repoDir
        : null;
    if (
      typeof repoDir !== "string" ||
      !repoDir ||
      repoDir.length > 500 ||
      /[\u0000-\u001f]/.test(repoDir)
    ) {
      return { repoDir: fallback, warning: null };
    }
    const candidate = resolveRepoDir(home, repoDir);
    if (!repoDirWithinHome(home, candidate)) {
      return { repoDir: fallback, warning: stampRepoDirEscapeWarning(repoDir) };
    }
    // Symlink escape: realpath the nearest existing ancestor
    // (the leaf may not exist yet) and require it inside the
    // real home, Python realpath parity.
    const homeReal = await realpath(home).catch(() => home);
    let ancestor = candidate;
    const rest: string[] = [];
    for (;;) {
      try {
        const ancestorReal = await realpath(ancestor);
        const real = rest.length
          ? join(ancestorReal, ...rest.reverse())
          : ancestorReal;
        if (!repoDirWithinHome(homeReal, real)) {
          return {
            repoDir: fallback,
            warning: stampRepoDirEscapeWarning(repoDir),
          };
        }
        break;
      } catch {
        const parent = dirname(ancestor);
        if (parent === ancestor) break;
        rest.push(basename(ancestor));
        ancestor = parent;
      }
    }
    return { repoDir: candidate, warning: null };
  } catch {
    return { repoDir: fallback, warning: null };
  }
}

export async function runAudit(home: string): Promise<{ ok: boolean | null; output: string; warnings: string[]; degradedReasons: string[] }> {
  // Resolve the stamp repoDir first so an escaping repoDir's one
  // warning rides every audit result (UI-visible degraded reason
  // + output head), including script-missing early returns.
  const { repoDir, warning: stampWarning } =
    await resolveAuditRepoDir(home);
  const finish = (result: {
    ok: boolean | null;
    output: string;
    warnings: string[];
    degradedReasons: string[];
  }) => {
    if (!stampWarning) return result;
    return {
      ok: result.ok === true ? false : result.ok,
      output: result.output
        ? `${stampWarning}\n${result.output}`
        : stampWarning,
      warnings: result.warnings,
      degradedReasons: [
        stampWarning,
        ...result.degradedReasons.filter((d) => d !== stampWarning),
      ],
    };
  };
  const scriptRel = "workspace/memory-tools/memory_audit.py";
  const realRel = await realpathWithin(home, join(home, scriptRel));
  if (!realRel || (realRel !== scriptRel && !isInventoried(realRel))) {
    return finish({ ok: null, output: "审计脚本不存在或读不到（~/workspace/memory-tools/memory_audit.py）", warnings: [], degradedReasons: [] });
  }
  // Collector parity: empty script is a failure, never ok=true.
  try {
    const text = await readBoundedText(join(home, scriptRel), 8192, {
      nofollow: true,
      singleLink: true,
    });
    if (text === null) throw new Error("unreadable");
    if (!text.trim()) {
      const msg = "错误：审计脚本为空（~/workspace/memory-tools/memory_audit.py），未运行审计";
      return finish({ ok: false, output: msg, warnings: [msg], degradedReasons: [] });
    }
  } catch {
    return finish({ ok: null, output: "审计脚本不存在或读不到（~/workspace/memory-tools/memory_audit.py）", warnings: [], degradedReasons: [] });
  }
  // Canonical hash parity, fail-closed: the deployed script
  // must byte-match the repo canonical before execution — a
  // drifted/tampered audit is never run and never reports OK.
  // A canonical that is missing, a symlink/hardlink,
  // unreadable, oversize, or whose real path escapes the repo
  // (intermediate symlink) is NOT a reason to skip the check
  // and run unverified (the old `if (canonical)` did exactly
  // that): the audit does not run and reports the failure.
  try {
    const canonicalAbs = join(repoDir, "tools/memory_audit.py");
    const [repoReal, canonicalReal] = await Promise.all([
      realpath(repoDir).catch(() => null),
      realpath(canonicalAbs).catch(() => null),
    ]);
    const canonicalRel =
      repoReal && canonicalReal
        ? relative(repoReal, canonicalReal).split(sep).join("/")
        : "";
    if (canonicalRel !== "tools/memory_audit.py") {
      const msg =
        "错误：审计 canonical 不存在或真实路径不在仓库内（完整性校验无法完成），未运行审计、未报通过；请确认仓库克隆完整后按 repo->deployed 方向同步";
      return finish({ ok: false, output: msg, warnings: [msg], degradedReasons: [] });
    }
    const canonical = await readBoundedBytes(canonicalAbs, 4_000_000, {
      nofollow: true,
      singleLink: true,
    });
    if (!canonical || canonical.size > 4_000_000) {
      const msg =
        "错误：审计 canonical 不可读（缺失/符号链接/硬链接/过大，完整性校验无法完成），未运行审计、未报通过；请确认仓库克隆完整后按 repo->deployed 方向同步";
      return finish({ ok: false, output: msg, warnings: [msg], degradedReasons: [] });
    }
    const deployed = await readBoundedBytes(join(home, scriptRel), 4_000_000, {
      nofollow: true,
      singleLink: true,
    });
    const hash = (b: Buffer) => createHash("sha256").update(b).digest("hex");
    if (
      !deployed ||
      deployed.size > 4_000_000 ||
      hash(canonical.bytes) !== hash(deployed.bytes)
    ) {
      const msg =
        "错误：部署审计脚本与仓库 canonical 不一致（完整性校验失败），未运行审计、未报通过；请按 repo->deployed 方向同步";
      return finish({ ok: false, output: msg, warnings: [msg], degradedReasons: [] });
    }
  } catch {
    const msg = "错误：审计 canonical 不可信，未运行审计";
    return finish({ ok: false, output: msg, warnings: [msg], degradedReasons: [] });
  }
  const integrityToken = crypto.randomUUID();
  const expectedIntegrity =
    "AUDIT-INTEGRITY: " +
    createHash("sha256").update(integrityToken).digest("hex");
  // Explicit --home/--repo plus pinned env, collector parity:
  // residual MEMORY_TOOLS_HOME must not redirect the audit home;
  // the repo is the resolved one above ($MEMORY_REPO_DIR operator
  // declaration, else containment-checked stamp repoDir with its
  // one warning, else the default clone).
  return new Promise((resolve) => {
    execFile(
      "python3",
      [
        join(home, "workspace/memory-tools/memory_audit.py"),
        "--home", home,
        "--repo", repoDir,
      ],
      // Same 30s budget as the collector's run_audit.
      {
        timeout: 30_000,
        maxBuffer: AUDIT_OUTPUT_MAX_BYTES,
        env: auditChildEnv(process.env, home, repoDir, integrityToken),
      },
      (err, stdout, stderr) => {
        const rawOutput = `${stdout ?? ""}${stderr ?? ""}`.trim();
        // Output overflow is a failure, never a pass and never
        // misreported as a timeout (execFile kills on maxBuffer
        // too, so check it before the killed/timeout branch).
        if (err && /maxBuffer/i.test(err.message)) {
          const msg = "错误：审计输出超过上限，未报通过";
          resolve(finish({ ok: false, output: msg, warnings: [msg], degradedReasons: [] }));
          return;
        }
        const outputLines = rawOutput ? rawOutput.split("\n") : [];
        if (!outputLines.some((l) => l.trim() === expectedIntegrity)) {
          if (err && (err as { killed?: boolean }).killed) {
            resolve(finish({ ok: null, output: "审计脚本运行失败：超时（30s）", warnings: [], degradedReasons: [] }));
            return;
          }
          if (!rawOutput && err) {
            resolve(finish({ ok: null, output: `审计脚本运行失败：${err.message}`, warnings: [], degradedReasons: [] }));
            return;
          }
          const msg = "错误：审计完整性 token 校验失败（脚本未按协议回显本次 token），未报通过";
          resolve(finish({ ok: false, output: msg, warnings: [msg], degradedReasons: [] }));
          return;
        }
        const output = outputLines
          .filter((l) => l.trim() !== expectedIntegrity)
          .join("\n")
          .trim();
        // Timeout parity with the collector: subprocess timeout is
        // ok=null (inconclusive) regardless of partial output.
        if (err && (err as { killed?: boolean }).killed) {
          resolve(finish({ ok: null, output: "审计脚本运行失败：超时（30s）", warnings: [], degradedReasons: [] }));
          return;
        }
        if (!output && err) {
          resolve(finish({ ok: null, output: `审计脚本运行失败：${err.message}`, warnings: [], degradedReasons: [] }));
          return;
        }
        // No "can't open file" pre-emption: the script's existence
        // was checked above, so such text in output is audit
        // content and goes through the verdict like the collector.
        // Same verdict as the collector's run_audit, never exit-code
        // alone: exit 0 + WARNING/DEGRADED or "- " warning lines, a
        // degraded exit 2, and exit 0 with no OK conclusion are all
        // ok=false (degraded reasons separate from warnings).
        const exitCode =
          err === null ? 0 : typeof err.code === "number" ? err.code : null;
        const verdict = auditVerdictFromRun(exitCode, output);
        resolve(finish({
          ok: verdict.ok,
          output,
          warnings: verdict.warnings,
          degradedReasons: verdict.degradedReasons,
        }));
      },
    );
  });
}
