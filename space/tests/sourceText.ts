// Source-pin test helper (move-only refactor): after a giant source file is
// split into modules, pin tests read the entry file plus its module
// directories concatenated, so assertions see the same source text as before
// the split. Only the read path changes; assertions are untouched.
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

const SPACE_ROOT = join(import.meta.dir, "..");

function readTree(abs: string): string {
  if (!statSync(abs).isDirectory()) return readFileSync(abs, "utf8");
  return readdirSync(abs)
    .sort()
    .map((name) => join(abs, name))
    .filter((p) => statSync(p).isDirectory() || /\.(ts|tsx)$/.test(p))
    .map(readTree)
    .join("\n");
}

/** Concatenated source of files/dirs given relative to space/. */
export function readSourceConcat(...rels: string[]): string {
  return rels.map((rel) => readTree(join(SPACE_ROOT, rel))).join("\n");
}
