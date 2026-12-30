// Source-pin test helper (move-only refactor): after a giant source file is
// split into modules, pin tests read the entry file plus its module
// directories concatenated, so assertions see the same source text as before
// the split. Only the read path changes; assertions are untouched.
// Module files are concatenated in original-source order (first chunk line)
// so slice-between-markers pins keep their meaning.
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, basename } from "node:path";

const SPACE_ROOT = join(import.meta.dir, "..");

// Original chunk order of the split modules (stage 3 actions.ts, stage 4 App.tsx).
const FILE_ORDER: Record<string, string[]> = {
  domain: [
    "db.ts", "schemas.ts", "runs.ts", "snapshot.ts", "writeQueueEnqueue.ts",
    "writeQueueState.ts", "writeQueueFlush.ts", "snapshotImport.ts",
    "overview.ts", "restrictions.ts", "push.ts", "settings.ts",
    "images.ts", "about.ts",
  ],
  actions: [
    "overview.ts", "snapshot.ts", "writeQueue.ts", "files.ts",
    "restrictions.ts", "settings.ts",
  ],
  lib: [
    "format.ts", "constants.ts", "hooks.ts", "sessions.ts",
    "overviewSync.ts", "syncFailure.ts", "search.tsx",
  ],
  components: [
    "icons.tsx", "Tip.tsx", "WriteQueue.tsx", "DetailBreadcrumb.tsx",
    "SyncBanner.tsx", "AuditDialog.tsx", "chips.tsx",
    "ConfirmDialog.tsx", "TaskDetailDialog.tsx",
  ],
  panels: [
    "OverviewPanel.tsx", "nav.tsx", "InventoryScopeManager.tsx",
    "files.tsx", "FileDetail.tsx", "AboutPanel.tsx", "hooks.tsx",
    "backups.tsx", "RestrictPanel.tsx", "WhitelistPanel.tsx",
    "RunsPanel.tsx", "WakeDialog.tsx",
  ],
};

function readTree(abs: string): string {
  if (!statSync(abs).isDirectory()) return readFileSync(abs, "utf8");
  const order = FILE_ORDER[basename(abs)] ?? [];
  const rank = (name: string) => {
    const i = order.indexOf(name);
    return i === -1 ? order.length : i;
  };
  return readdirSync(abs)
    .sort((a, b) => rank(a) - rank(b) || a.localeCompare(b))
    .map((name) => join(abs, name))
    .filter((p) => statSync(p).isDirectory() || /\.(ts|tsx)$/.test(p))
    .map(readTree)
    .join("\n");
}

/** Concatenated source of files/dirs given relative to space/. */
export function readSourceConcat(...rels: string[]): string {
  return rels.map((rel) => readTree(join(SPACE_ROOT, rel))).join("\n");
}
