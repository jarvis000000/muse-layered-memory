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
