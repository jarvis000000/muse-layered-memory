# Memory management (layered memory scheme)

Use whenever the user asks to organize, audit, clean, search, record, or
activate memory — in the main chat or any side chat. This skill is the entry
point; the scheme itself lives in the files below, always open them first.

## Sources of truth (tiered reading, save tokens)

- Small tasks (record/search/one topic): read only `~/MEMORY.md` routing +
  the target topic file. Do not read the full scheme.
- Full organize/audit/scheme change: also read architecture + AGENTS memory
  section. Organize incrementally: hash topic files first, read only changed
  + related files, not all topics every time.
- Single source of truth: scheme rules live in memory-architecture.md;
  this skill and the reuse guide only reference it, never restate rules
  that can drift. Space slug / repo below are this user's instances;
  reusers substitute their own.

- `~/MEMORY.md` — routing index only: which scenario opens which file.
- `~/memory/topics/memory-architecture.md` — full scheme design and rules.
- `~/AGENTS.md` memory section — core rules incl. duplicate/conflict gate.
- Memory management space `<your-space-slug>` — inventory, edit, wake
  actions, restriction-copy scan + whitelist, backups, scheduled-task
  records. (Configurable placeholder: substitute your own space slug on
  deployment; the reference deployment uses `ji-yi-guan-li`.)
- Reuse guide / GitHub: `jarvis000000/muse-layered-memory`.

## Organize memory (整理记忆)

1. Inventory via MEMORY.md routing + topic files; backup before changes.
2. Built-in three passes, every time:
   - Duplicates: same fact in multiple places → merge to one canonical entry.
   - Conflicts: contradictory values/rules or conflict with the user's
     current explicit requirement → list (file/line/text/recommendation),
     ask the user, delete/merge only after permission.
   - Outdated: snapshots >7 days unverified, done/cancelled still "in
     progress", superseded conclusions, expired reminders, stale
     "latest/current" → update in place with date when verifiable, else list
     for user confirmation. Daily流水 is history, never delete for age.
3. Whitelist (restriction copies) only excludes scans; it never exempts an
   entry from conflict/outdated handling. Modified entries leave the
   whitelist; stale whitelist records are pruned.
4. Report structured and auditable: conclusion first, then sections
   (duplicates / conflicts awaiting decision / outdated / other changes),
   each item file+line+what changed or what decision is needed. No raw log
   dumps. Decisions needed from the user are explicit questions with options.

## Audit memory (记忆审计)

Run `~/workspace/memory-tools/memory_audit.py` (script-only) plus the user's
supplementary focus if given; report alerts with type+location, fix mechanical
index/reference errors, ask before splitting/merging content.

## Evidence rule (汇报必须给证据)

After any memory write/edit/delete, the report must list each changed
file's full path and line number and quote the key sentence written;
for deletions, show the re-check result proving no residue. Saying
"记好了" alone is not completion. Canonical text: memory-architecture.md
写入流程第 4 步.

## Record / activate gate

Before writing a new entry and when activating memory: check target + related
routed files for duplicates/conflicts (incl. vs the user's current
requirement). Clear duplicate/conflict → show entries, ask, then clean with
permission. Never silently add, never silently keep old memory over the
user's stated requirement.

## Side-chat boundary

Side chats are no-memory by default; organizing/auditing the scheme itself is
authorized work, but side-chat content is not recorded without explicit
named authorization. This skill covers the memory scheme only.

待推送队列必须有定时检查才成立：纯脚本钩子每分钟读待推送镜像文件（条数/id），空静默零AI，有待推送才唤醒AI领取完整发主聊天并 markPushed 回执。不要用AI定时检查；skill 本身不会让主聊天定时读队列。

审视清单：盘点全部唤醒AI入口（定时+事件触发），逐个问脚本能否实现；能脚本直写/直删的绝不唤醒AI（如白名单同步、文件增删、计数更新）。

重复检查先跑脚本 `~/workspace/memory-tools/find_duplicates.py`（归一化完全重复+4-gram高相似候选，纯脚本零AI），AI只确认候选是否真重复并合并，不靠通读猜重复。

## Deployment checklist (scripts — copy explicitly, nothing self-installs)

Copy these three repo scripts to `~/workspace/memory-tools/` and verify each
runs; a missing copy means the corresponding flow does not exist:

- `tools/find_duplicates.py` → `~/workspace/memory-tools/find_duplicates.py`
  (fast duplicate-candidate scan, ~1s, script-only).
- `space/tools/apply_write_queue.py` →
  `~/workspace/memory-tools/apply_write_queue.py` (write-queue flush
  executor: flush only dispatches a mechanical instruction to run it and
  return the per-item receipt; never hand-apply queued writes item by item).
- `tools/check_update.py` → `~/workspace/memory-tools/check_update.py`
  (daily update check: hook `memory-repo-update-check` polls hourly, checks
  once a day via `git ls-remote`, silent when up to date, wakes to report
  and ask when an update exists, never auto-pulls; the space's About card
  shows local/remote versions with check/pull buttons).

Editable scope, everywhere: memory text is editable; executable scripts are
read-only display in the space and cannot be saved there — script changes go
through the host/ops channel. Times are stored in UTC and displayed in
Asia/Shanghai.
