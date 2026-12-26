// Path-policy logic tests.
//
// NOTE: the server module (space/server/src/actions.ts) cannot be imported
// here — it pulls in @hatch/space-sdk (absolute-path tarball dependency) and
// the generated privileged contracts, neither available in plain CI. So this
// file re-implements the *decision rules* as a standalone pure function and
// pins the expected behaviour; keep it in sync with the three enforcement
// layers described in GUIDE.zh-CN.md §4.1 (server pathPolicy, snapshot
// collector, apply_write_queue.py realpath check). When the SDK dependency
// becomes vendored/relative, replace this mirror with a direct import.
import { describe, expect, test } from "bun:test";

type Decision = "editable" | "readonly" | "blocked";

const SCRIPT_EXT = /\.(py|sh|bash|zsh|js|mjs|cjs|ts|tsx)$/i;
const SECRET_RE =
  /(^|\/)(\.ssh|\.aws|\.gnupg)(\/|$)|(^|\/)\.env(\.|$)|credentials|secret|\.pem$|\.key$|id_rsa/i;

/** Mirror of the documented policy: memory text editable; executable
 *  scripts read-only (display only, no save); secrets never collected. */
export function classifyPath(path: string): Decision {
  const p = path.replace(/^~\//, "");
  if (p.includes("..") || p.startsWith("/") || SECRET_RE.test(p)) return "blocked";
  if (SCRIPT_EXT.test(p)) return "readonly";
  if (/\.md$/i.test(p) || /\.json$/i.test(p) || /\.txt$/i.test(p)) return "editable";
  return "readonly";
}

describe("pathPolicy (standalone mirror)", () => {
  test("memory text is editable", () => {
    expect(classifyPath("~/MEMORY.md")).toBe("editable");
    expect(classifyPath("~/memory/topics/foo.md")).toBe("editable");
    expect(classifyPath("~/workspace/system/system_prompt.md")).toBe("editable");
  });
  test("executable scripts are read-only, never saveable", () => {
    for (const p of [
      "~/workspace/memory-tools/apply_write_queue.py",
      "~/workspace/memory-tools/check_update.py",
      "~/hooks/scripts/side-chat-memory-daily-cleanup.sh",
      "~/workspace/custom-skills/memory-management/run.ts",
    ])
      expect(classifyPath(p)).toBe("readonly");
  });
  test("secrets and traversal are blocked", () => {
    for (const p of ["~/.ssh/id_rsa", "~/workspace/.env", "~/memory/../.ssh/config", "/etc/passwd"])
      expect(classifyPath(p)).toBe("blocked");
  });
  test("unknown extensions default to read-only", () => {
    expect(classifyPath("~/workspace/data.bin")).toBe("readonly");
  });
});

describe("flushOnLeave de-duplication window", () => {
  // Mirror of the 1s guard in App.tsx: visibilitychange + pagehide on
  // leave must produce at most one flushWriteQueue request.
  test("second call within 1000ms is dropped, later call passes", () => {
    let last = 0;
    const shouldFlush = (now: number) => {
      if (now - last < 1000) return false;
      last = now;
      return true;
    };
    expect(shouldFlush(10_000)).toBe(true);
    expect(shouldFlush(10_050)).toBe(false); // pagehide right after hidden
    expect(shouldFlush(10_999)).toBe(false);
    expect(shouldFlush(11_000)).toBe(true);
  });
});

import { hasTimestampedBackupNote, isL0Path } from "../server/src/pathPolicy";

describe("L0 receipt backup-note validation (pathPolicy, real import)", () => {
  test("isL0Path covers managed root + system_prompt, nothing else", () => {
    for (const p of ["~/TOOLS.md", "~/MEMORY.md", "AGENTS.md", "~/workspace/system/system_prompt.md"])
      expect(isL0Path(p)).toBe(true);
    for (const p of ["~/memory/topics/foo.md", "~/workspace/memory-tools/pending-push.json"])
      expect(isL0Path(p)).toBe(false);
  });
  test("timestamped backup of the exact file passes", () => {
    expect(
      hasTimestampedBackupNote(
        "已保存（备份 ~/workspace/memory-tools/backups/TOOLS.md.20261226-052000-123456.pre-edit.bak）",
        "TOOLS.md",
      ),
    ).toBe(true);
    expect(
      hasTimestampedBackupNote(
        "backups/workspace__system__system_prompt.md.20261226-052000.pre-edit.bak",
        "workspace/system/system_prompt.md",
      ),
    ).toBe(true);
    expect(
      hasTimestampedBackupNote("backups/TOOLS.md.20261226-052000-1.pre-delete.bak", "TOOLS.md"),
    ).toBe(true);
    expect(
      hasTimestampedBackupNote(
        "backups/TOOLS.md.20261226-052000-1.pre-delete-lines.bak",
        "TOOLS.md",
      ),
    ).toBe(true);
  });
  test("bare / wrong-file / non-timestamped .bak names fail", () => {
    for (const note of [
      "backups/TOOLS.md.bak",
      "backups/whatever.bak",
      "backups/TOOLS.md.random.pre-edit.bak",
      "backups/MEMORY.md.20261226-052000-123456.pre-edit.bak", // wrong source file
      "TOOLS.md.20261226-052000-123456.pre-edit.bak", // no backups/ prefix
      "已保存，无备份",
    ])
      expect(hasTimestampedBackupNote(note, "TOOLS.md")).toBe(false);
  });
});

import {
  DEFAULT_INVENTORY_SCOPE,
  EXTRA_EXACT,
  MANAGED_ROOT,
  SCRIPT_EXTRA,
  effectiveInventoryScope,
  validateCustomScopeEntry,
  validateInventoryScopeEdit,
} from "../server/src/pathPolicy";

describe("inventory scope default list (aligned with static inventory)", () => {
  test("ids unique; every static entry present exactly once", () => {
    const ids = DEFAULT_INVENTORY_SCOPE.map((e) => e.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const p of [...MANAGED_ROOT, ...SCRIPT_EXTRA, ...EXTRA_EXACT])
      expect(ids).toContain(p);
    // Managed-md + extra patterns in display form.
    for (const p of [
      "memory/topics/*.md",
      "memory/people/*.md",
      "memory/groups/*.md",
      "docs/**/*.md",
      "dreams/**/*.md",
      "workspace/custom-skills/*/SKILL.md",
      "workspace/goals/*/GOAL.md",
      ".hermes/pending/memory/*.json",
    ])
      expect(ids).toContain(p);
  });
  test("script/guard entries are marked readonly, memory text is not", () => {
    for (const e of DEFAULT_INVENTORY_SCOPE) {
      if (SCRIPT_EXTRA.includes(e.path)) expect(e.readonly).toBe(true);
    }
    expect(
      DEFAULT_INVENTORY_SCOPE.find((e) => e.path === "MEMORY.md")?.readonly,
    ).toBe(false);
  });
});

describe("custom inventory scope validation", () => {
  test("accepts home-relative .md file and directory", () => {
    expect(validateCustomScopeEntry("~/notes/想法.md")).toEqual({
      ok: true,
      entry: { path: "notes/想法.md", kind: "file" },
    });
    expect(validateCustomScopeEntry("notes/")).toEqual({
      ok: true,
      entry: { path: "notes", kind: "dir" },
    });
    // Bounded key word: ordinary names containing "key" pass.
    expect(validateCustomScopeEntry("~/notes/monkey.md").ok).toBe(true);
    expect(validateCustomScopeEntry("~/notes/keyboard.md").ok).toBe(true);
  });
  test("rejects absolute, traversal, hidden, secret, non-md", () => {
    for (const p of [
      "/etc/passwd.md",
      "~/notes/../MEMORY.md",
      "~/.ssh/keys.md",
      "~/notes/.hidden.md",
      "~/notes/api-key.md",
      "~/notes/private_key.md",
      "~/notes/foo.env.md",
      "~/notes/id_rsa_backup.md",
      "~/notes/data.json",
      "~/notes/*.md",
      "~/",
    ])
      expect(validateCustomScopeEntry(p).ok).toBe(false);
  });
  test("rejects script/guard read-only zones and default-covered paths", () => {
    for (const p of [
      "~/hooks/scripts/",
      "~/workspace/memory-tools/",
      "~/workspace/side-chat-memory-guard/",
      "~/workspace/memory-tools/check_update.py",
      "~/MEMORY.md",
      "~/memory/topics/foo.md",
      "~/docs/",
      "~/dreams/notes/",
    ])
      expect(validateCustomScopeEntry(p).ok).toBe(false);
  });
  test("edit validation: duplicates/overlap rejected, default removal needs confirm", () => {
    expect(validateInventoryScopeEdit(["~/notes/", "~/notes/a.md"], [], false).ok).toBe(false);
    expect(validateInventoryScopeEdit(["~/notes/a.md", "notes/a.md"], [], false).ok).toBe(false);
    const unconfirmed = validateInventoryScopeEdit([], ["MEMORY.md"], false);
    expect(unconfirmed.ok).toBe(false);
    if (!unconfirmed.ok) expect(unconfirmed.needsConfirm).toBe(true);
    expect(validateInventoryScopeEdit([], ["MEMORY.md"], true).ok).toBe(true);
    expect(validateInventoryScopeEdit([], ["nope.md"], true).ok).toBe(false);
  });
  test("effective scope = defaults - removed + custom", () => {
    const entries = effectiveInventoryScope(
      [{ path: "notes", kind: "dir" }],
      ["MEMORY.md"],
    );
    expect(entries.length).toBe(DEFAULT_INVENTORY_SCOPE.length);
    expect(entries.some((e) => e.path === "MEMORY.md")).toBe(false);
    expect(entries.at(-1)).toMatchObject({ path: "notes", source: "custom" });
  });
});

import {
  isAllowedSnapshotBackup,
  isInventoried,
  isReadonlyScriptPath,
  normalizeManagedPath,
} from "../server/src/pathPolicy";

describe("custom scope paths in snapshot/file validation", () => {
  // Effective scope as actions builds it from app_state inventory_scope:
  // defaults (minus removed) + custom additions. Here MEMORY.md is a
  // removed default and two custom entries are added.
  const scope = effectiveInventoryScope(
    [
      { path: "notes/想法.md", kind: "file" },
      { path: "journal", kind: "dir" },
    ],
    ["MEMORY.md"],
  );

  test("custom file and .md under custom dir are accepted", () => {
    expect(normalizeManagedPath("~/notes/想法.md", scope)).toBe(
      "~/notes/想法.md",
    );
    expect(normalizeManagedPath("~/journal/2026-12-26.md", scope)).toBe(
      "~/journal/2026-12-26.md",
    );
    expect(normalizeManagedPath("~/journal/deep/nested/entry.md", scope)).toBe(
      "~/journal/deep/nested/entry.md",
    );
    expect(isInventoried("journal/entry.md", scope)).toBe(true);
    // Backup sourcePath pointing at a custom file is allowed too.
    expect(
      isAllowedSnapshotBackup(
        "notes__想法.md.20261226-120000-123456.pre-edit.bak",
        "~/notes/想法.md",
        scope,
      ),
    ).toBe(true);
    expect(
      isAllowedSnapshotBackup(
        "journal__entry.md.20261226-120000-123456.pre-edit.bak",
        "~/journal/entry.md",
        scope,
      ),
    ).toBe(true);
  });

  test("without the effective scope the same paths are rejected", () => {
    // The pre-fix behaviour: static list only, whole snapshot refused.
    expect(normalizeManagedPath("~/notes/想法.md")).toBeNull();
    expect(normalizeManagedPath("~/journal/entry.md")).toBeNull();
    expect(
      isAllowedSnapshotBackup(
        "notes__想法.md.20261226-120000-123456.pre-edit.bak",
        "~/notes/想法.md",
      ),
    ).toBe(false);
  });

  test("paths outside the custom scope are still rejected", () => {
    for (const p of [
      "~/notes/other.md", // sibling of the added file, not added itself
      "~/journal2/entry.md", // dir-prefix lookalike
      "~/journal/data.json", // non-.md under a custom dir
      "~/journal/run.py",
      "~/journal/run.sh",
      "~/elsewhere/entry.md",
      "~/journal/../notes/想法.md", // traversal never passes
      "~/journal/.ssh/keys.md", // secret segment under a custom dir
      "~/journal/credentials.md",
    ])
      expect(normalizeManagedPath(p, scope)).toBeNull();
  });

  test("removedDefaults do not shrink validation", () => {
    // MEMORY.md was removed from the effective scope above; a snapshot
    // still carrying it (collected before the removal) must import.
    expect(scope.some((e) => e.path === "MEMORY.md")).toBe(false);
    expect(normalizeManagedPath("~/MEMORY.md", scope)).toBe("~/MEMORY.md");
    const noTopics = effectiveInventoryScope([], ["memory/topics/*.md"]);
    expect(
      normalizeManagedPath("~/memory/topics/foo.md", noTopics),
    ).toBe("~/memory/topics/foo.md");
  });

  test("script/guard read-only zone stays rejected/readonly", () => {
    // Scripts are inventoried for display but never writable, and no
    // custom entry can cover them: entry validation refuses the zone,
    // and a hand-crafted (tampered) custom entry pointing into it is
    // re-validated and ignored.
    expect(isReadonlyScriptPath("~/workspace/memory-tools/check_update.py")).toBe(
      true,
    );
    expect(
      isReadonlyScriptPath("~/workspace/side-chat-memory-guard/README.md"),
    ).toBe(true);
    expect(normalizeManagedPath("~/journal/run.py", scope)).toBeNull();
    const tampered = effectiveInventoryScope(
      [
        { path: "workspace/side-chat-memory-guard", kind: "dir" },
        { path: "workspace/memory-tools", kind: "dir" },
        { path: "hooks/scripts", kind: "dir" },
      ],
      [],
    );
    expect(
      normalizeManagedPath(
        "~/workspace/side-chat-memory-guard/extra.md",
        tampered,
      ),
    ).toBeNull();
    expect(
      normalizeManagedPath("~/workspace/memory-tools/extra.md", tampered),
    ).toBeNull();
    expect(normalizeManagedPath("~/hooks/scripts/extra.md", tampered)).toBeNull();
    // The guard README itself remains inventoried-but-readonly (static
    // list), never made editable by scope.
    expect(
      normalizeManagedPath(
        "~/workspace/side-chat-memory-guard/README.md",
        tampered,
      ),
    ).toBe("~/workspace/side-chat-memory-guard/README.md");
    expect(
      isReadonlyScriptPath("~/workspace/side-chat-memory-guard/README.md"),
    ).toBe(true);
    // Hook scripts incl. platform "-2" registration copies: inventoried
    // read-only, never editable (stale snapshot cannot overwrite them).
    for (const p of [
      "~/hooks/scripts/memory-snapshot-daily.sh",
      "~/hooks/scripts/memory-snapshot-daily-2.sh",
      "~/hooks/scripts/memory-pending-push-watch-2.sh",
      "~/hooks/scripts/side-chat-memory-daily-cleanup-2.sh",
    ]) {
      expect(normalizeManagedPath(p)).toBe(p);
      expect(isReadonlyScriptPath(p)).toBe(true);
    }
    // Readonly判定 is broader than the display inventory (mirrors
    // apply_write_queue.py is_script_rel): ANY hooks/scripts/*.sh and
    // ANY memory-tools/*.py is readonly, so a stale queue/snapshot
    // naming one is refused on every write path — but readonly never
    // makes it inventoried/openable.
    expect(isReadonlyScriptPath("~/hooks/scripts/other-hook.sh")).toBe(true);
    expect(normalizeManagedPath("~/hooks/scripts/other-hook.sh")).toBeNull();
    expect(
      isReadonlyScriptPath("~/workspace/memory-tools/bootstrap.py"),
    ).toBe(true);
    expect(
      isReadonlyScriptPath(
        "~/workspace/ts-spaces/memory-manager/tools/apply_write_queue.py",
      ),
    ).toBe(true);
    expect(
      isReadonlyScriptPath("~/workspace/side-chat-memory-guard/extra.md"),
    ).toBe(true);
    expect(isReadonlyScriptPath("~/memory/evidence-abcdef12.md")).toBe(true);
    expect(isReadonlyScriptPath("~/memory/topics/a.md")).toBe(false);
  });
});
