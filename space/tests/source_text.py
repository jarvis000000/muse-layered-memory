"""Source-pin test helper (move-only refactor), Python mirror of
sourceText.ts: pin tests read a split entry file plus its module
directories concatenated in original-source order, so assertions see
the same source text as before the split. Assertions are untouched.
"""
from pathlib import Path

FILE_ORDER = {
    "domain": [
        "db.ts", "schemas.ts", "runs.ts", "snapshot.ts",
        "writeQueueEnqueue.ts", "writeQueueState.ts", "writeQueueFlush.ts",
        "snapshotImport.ts", "overview.ts", "restrictions.ts", "push.ts",
        "settings.ts", "images.ts", "about.ts",
    ],
    "actions": [
        "overview.ts", "snapshot.ts", "writeQueue.ts", "files.ts",
        "restrictions.ts", "settings.ts",
    ],
    "lib": [
        "format.ts", "constants.ts", "hooks.ts", "sessions.ts",
        "overviewSync.ts", "syncFailure.ts", "search.tsx",
    ],
    "components": [
        "icons.tsx", "Tip.tsx", "WriteQueue.tsx", "DetailBreadcrumb.tsx",
        "SyncBanner.tsx", "AuditDialog.tsx", "chips.tsx",
        "ConfirmDialog.tsx", "TaskDetailDialog.tsx",
    ],
    "panels": [
        "OverviewPanel.tsx", "nav.tsx", "InventoryScopeManager.tsx",
        "files.tsx", "FileDetail.tsx", "AboutPanel.tsx", "hooks.tsx",
        "backups.tsx", "RestrictPanel.tsx", "WhitelistPanel.tsx",
        "RunsPanel.tsx", "WakeDialog.tsx",
    ],
}


def _read_tree(path):
    path = Path(path)
    if not path.is_dir():
        return path.read_text(encoding="utf-8")
    order = FILE_ORDER.get(path.name, [])

    def rank(p):
        return order.index(p.name) if p.name in order else len(order)

    parts = []
    for child in sorted(path.iterdir(), key=lambda p: (rank(p), p.name)):
        if child.is_dir() or child.suffix in (".ts", ".tsx"):
            parts.append(_read_tree(child))
    return "\n".join(parts)


def read_source_concat(*paths):
    """Concatenated source of the given files/directories."""
    return "\n".join(_read_tree(p) for p in paths)
