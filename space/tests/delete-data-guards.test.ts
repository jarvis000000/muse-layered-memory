// Delete-data P0 contract tests.
//
// actions.ts cannot be imported here (space SDK tarball), so the
// delete-lines context-hash framing is mirrored as a pure function
// and pinned to the same vectors as apply_write_queue.py
// (space/tests/test_write_queue_contract.py), and the remaining
// server wiring is pinned by text assertions: guarded stage
// generation (baseHash/afterHash/contextHash) and truncated-file
// rejection. (delete-backups merge behaviour: server-behavior.test.ts.)
import { describe, expect, test } from "bun:test";
import { readSourceConcat } from "./sourceText";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const ACTIONS = readSourceConcat("server/src/actions.ts", "server/src/actions", "server/src/domain");

/** Mirror of deleteLinesContextHash in actions.ts /
 *  delete_lines_context_hash in apply_write_queue.py. */
async function contextHash(
  prevLine: string | null,
  targetText: string,
  nextLine: string | null,
): Promise<string> {
  const encoder = new TextEncoder();
  const chunks: Uint8Array[] = [];
  for (const part of [prevLine, targetText, nextLine]) {
    if (part === null) {
      chunks.push(encoder.encode("-1:"));
    } else {
      const raw = encoder.encode(part);
      chunks.push(encoder.encode(`${raw.length}:`), raw);
    }
  }
  const framed = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
  let offset = 0;
  for (const chunk of chunks) {
    framed.set(chunk, offset);
    offset += chunk.length;
  }
  const digest = await crypto.subtle.digest("SHA-256", framed);
  return [...new Uint8Array(digest)]
    .map((n) => n.toString(16).padStart(2, "0"))
    .join("");
}

describe("delete-lines context hash framing (mirror)", () => {
  test("shared vectors with apply_write_queue.py", async () => {
    expect(await contextHash("keep1", "- dup line", "keep3")).toBe(
      "1bc1941e64934bb5de5c5a5a8fee95bc199a0026409dba5fffa70d8bd6c152c1",
    );
    expect(await contextHash(null, "- 首行", "下一行")).toBe(
      "3191b41d2e897fe7d070658251e4aafff8e1897da6534466f50e13675273b9a1",
    );
    expect(await contextHash("上一行", "- 末行", null)).toBe(
      "68370df10c94fefe270a19c40ea7f127eb1017df8bdcf53019dd807631e437c2",
    );
  });
  test("null edge differs from empty-string neighbour", async () => {
    expect(await contextHash(null, "- x", "y")).not.toBe(
      await contextHash("", "- x", "y"),
    );
  });
});

describe("actions.ts delete-data guards (source pins)", () => {
  test("delete-lines payload carries baseHash/afterHash/contextHash stages", () => {
    expect(ACTIONS).toContain("baseHash: await sha256Hex(draft.before)");
    expect(ACTIONS).toContain("afterHash: await sha256Hex(draft.after)");
    expect(ACTIONS).toContain("contextHash: await deleteLinesContextHashAt");
    expect(ACTIONS).toContain("payload: { version: 2, items, stages }");
  });
  test("truncated snapshot file rejects the batch, never queues unguarded", () => {
    expect(ACTIONS).toContain("truncatedPaths");
    expect(ACTIONS).toContain("无法生成 baseHash/上下文哈希");
  });
  test("receipt note/error bounds accept long segmented notes", () => {
    expect(ACTIONS).toContain("note: z.string().max(100_000)");
    expect(ACTIONS).toContain("error: z.string().max(100_000)");
    expect(ACTIONS).not.toContain("note: z.string().max(1000)");
  });
  test("delete-backups receipt names are verified against payload", () => {
    expect(ACTIONS).toContain("deleteBackupsNoteOk");
    expect(ACTIONS).toContain("deleted + missing + kept !== payloadNames.size");
    expect(ACTIONS).toContain("payloadNames.has(t)");
  });
});
