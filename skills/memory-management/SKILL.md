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
  Layered loading, no duplicate indexing: MEMORY.md routes only to
  topic/index files; index topics (material library, people/groups
  INDEX) route by tag/entry to detail files (`~/memory/materials/*.md`,
  people/group pages), which never appear in MEMORY.md routing and
  are never routed twice. Load layer by layer: MEMORY route → search
  the index by tag → open only the matching detail. New material:
  detail into `~/memory/materials/`, one tagged row in the library
  index, MEMORY.md untouched. Audit warns on violations.
- `~/memory/topics/memory-architecture.md` — full scheme design and rules.
- `~/AGENTS.md` memory section — core rules incl. duplicate/conflict gate.
- Memory management space `<your-space-slug>` — inventory, edit, wake
  actions, restriction-copy scan + whitelist, backups, scheduled-task
  records, About/update card. (Configurable placeholder: substitute your
  own space slug everywhere it appears — skill, snapshot hook tool paths,
  space config — on deployment; never ship a literal slug from another
  deployment.)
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
Presentation (navigation-card scheme, scripted): keep the main reply
to the conclusion; evidence goes through the script, never
hand-formatted. Run
`python3 ~/workspace/memory-tools/evidence_log.py append --chat-id <this chat id> --chat-title "<this chat's title>" --request "<user's request verbatim>" --evidence "<full path:line — key sentence>"` (repeat `--evidence` per item; deletions give the re-check result; always pass `--chat-title`). It appends to the per-chat log `~/memory/evidence-<chat-id first 8>.md` with two-level titles: the file's top heading is `# 记忆证据 · <chat title>` (updated on every append, so a renamed chat syncs; omitted title keeps the existing heading, default `# 记忆证据（本对话）`), newest section on top, section title `YYYY-MM-DD HH:MM <first sentence of the request, first 20 chars>`, and prints JSON `{file, title, count}`. Then attach ONE native navigation card (`ui.create_navigation_widget`, target `memory.item`, params path = the evidence file without `~/`): title `记忆证据（N 条）`, subtitle = the section title. The card jumps straight to the real local evidence file — no snapshot lag, no new file per report (one log per chat, history kept section by section). Anchors/line jumps into a memory file are NOT supported by the client (a `#anchor` path does not even render), which is why the newest section sits on top. Do NOT use an HTML iframe foldable card (its height never shrinks back after expanding) or Markdown `<details>` (does not collapse in the Muse web client, tested). The card can be toggled in the memory space About section; before reporting evidence read `~/workspace/memory-tools/evidence-card.json` — `enabled=true` (or file missing) means append + navigation card, `enabled=false` means one-line brief evidence in the reply (still append via the script). Cleanup: the daily cleanup hook runs `evidence_log.py cleanup --days 7` script-only (expired logs deleted, zero AI); when woken for cleanup candidates, also run `evidence_log.py cleanup --keep-chat-ids <live chat ids>` so a deleted chat's evidence log is removed too. Evidence logs are inventoried read-only (`memory/evidence-*.md`, 记忆证据流水）.
Inventory scope is editable in the space and syncs to `~/workspace/memory-tools/inventory-scope.json` (collector applies it next run). Diverged local/remote is handled from the About card (bottom of page): back up local changes, merge remote, keep local deployment changes on conflict and report, re-run check_update, write back state; never force-push or overwrite remote. GitHub updates are optional: no GitHub/clone/git still means the full scheme works (space builds from local source), only automatic update checks are off and About buttons disable with a reason; upgrades are manual downloads per GUIDE §8. Default update model is clone-less: deployment writes `~/workspace/memory-tools/scheme-version.json` (remote commit + time), update check compares it with remote main (public read-only, no account/clone), pull downloads the remote archive and incrementally deploys (back up overwritten files, report local edits first, never touch memory data, update the stamp, rebuild space) — normal users never see divergence; git flow and divergence handling are maintainer-mode only (local clone present).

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

## Deployment checklist (nothing self-installs — copy/register explicitly)

Start with the read-only inventory `python3 tools/bootstrap.py`
(prints what is in place and the to-do list; modifies nothing).
Repo files do not install themselves. Building the space alone is not a
deployment. All of the following must be done and verified; report any
missing piece as "space built, scheme not fully installed".

### 1. Seven tools → `~/workspace/memory-tools/` (verify each runs)

- `tools/memory_audit.py` → `~/workspace/memory-tools/memory_audit.py`:
  index size / content leakage / broken references / unrouted topics /
  index-directory consistency, plus deployment health (five hook
  definitions exist, deployed-vs-repo sha256 match, snapshot freshness
  within 26h, whitelist/pending-push JSON parse). Exit 0 clean,
  1 warnings.
- `space/tools/collect_memory_snapshot.py` →
  `~/workspace/memory-tools/collect_memory_snapshot.py` (snapshot
  collect; static-inventory mirror — routes outside the inventory are
  not collected).
- `space/tools/backup_retention.py` →
  `~/workspace/memory-tools/backup_retention.py` (opt-in, OFF by
  default: report-only unless `retention-config.json` /
  `MEMORY_RETENTION_ENABLED=1` / `--enable`; when enabled per source
  keep newest 5, delete over 30 days, newest never deleted).
- `space/tools/apply_write_queue.py` →
  `~/workspace/memory-tools/apply_write_queue.py` (write-queue flush
  executor; dispatch chain is getWriteQueueBatch → ops to temp file →
  `apply_write_queue.py --ops <temp file>` → saveWriteQueueResult
  receipt. Exception: ops failing with `errorCode="permission"`
  (root-owned L0 standing files the script cannot write) are landed
  directly with the Muse file tools — verify baseHash, back up to
  `~/workspace/memory-tools/backups/`, write, read back, receipt note
  with `backups/<name>.bak`; `errorCode="conflict"` is never
  force-written).
- `tools/find_duplicates.py` → `~/workspace/memory-tools/find_duplicates.py`
  (duplicate-candidate scan, script-only).
- `tools/check_update.py` → `~/workspace/memory-tools/check_update.py`
  (ancestor-based update verdict; always one JSON line;
  inconclusive/needs_clone/diverged are never reported as update or
  up-to-date; never auto-pulls).
- `tools/evidence_log.py` → `~/workspace/memory-tools/evidence_log.py`
  (per-chat evidence log: append newest-on-top / cleanup expired +
  deleted-chat logs / list; see Evidence rule).

The snapshot hook references the collector/retention scripts under the
deployed space tools directory (slug placeholder in the script): keep
that copy and the `memory-tools/` copy at the same version and update
both in incremental deploys.

### 2. Five hooks — copy whole from `space/hooks/*.sh`, register, enable

Copy each script whole to `~/hooks/scripts/` (repo file is the source of
truth, never assemble from guide excerpts), register it, enable it, and
dry-run it. All times Asia/Shanghai (stored UTC, displayed
Asia/Shanghai):

- `side-chat-memory-daily-cleanup` — hourly poll, formal scan after
  00:30; also deletes evidence logs older than 7 days script-only
  (`evidence_log.py cleanup`). Inline authorization wording never
  passes; retention only via
  shared whitelist `~/workspace/memory-tools/restriction-whitelist.json`
  (cyrb53 full-line hash, same algorithm as the space), authorized
  hashes, or baseline.
- `memory-architecture-audit` — hourly poll, formal scan after 01:10,
  runs `memory_audit.py`; execution failure reported distinctly from
  warnings.
- `memory-pending-push-watch` — every minute, reads only the
  pending-push mirror (count/ids); empty is silent zero-AI.
- `memory-snapshot-daily` — hourly poll, formal run after 02:20:
  collect snapshot, backup retention, hook-log rotation.
- `memory-repo-update-check` — hourly poll, formal check on the first
  poll each day; silent when up to date/inconclusive, wakes once per new
  version to report and ask, never auto-pulls. Space About card:
  `getAbout` read-only, `checkUpdate` check-only wake, `pullUpdate`
  two-step confirmed and even then only wakes a change-list report —
  pulling/merging/deploying happens only after the owner confirms the
  list, per the guide runbook, never overwriting memory data.

A hook script file existing in the repo is not registration: verify each
hook in the platform hook list (enabled, last/next trigger).

### 3. Guard files and standing rules

- `~/workspace/side-chat-memory-guard/README.md` and
  `~/workspace/side-chat-memory-guard/authorized-hashes.txt` created
  (guard explanation + authorized hashes; cleanup reports carry counts
  and locations only, never cleaned content).
- `~/AGENTS.md` carries the layered-memory core rules (index-only
  `MEMORY.md`, topic-first writes, duplicate/conflict gate, evidence
  rule) and the side-chat no-memory section with the literal marker
  `side-chat-no-memory:v1` (the cleanup hook checks for it; missing
  marker wakes as rule_missing).
- Space slug placeholder `<your-space-slug>` substituted with the real
  slug in the skill, hook tool paths, and space config.

### 4. Post-deployment acceptance (all must pass, with evidence)

- Audit: `python3 ~/workspace/memory-tools/memory_audit.py` exits 0;
  `MEMORY.md` is a pure routing index, every topic routed.
- Dry-runs: all five hooks dry-run OK (no state written, no wake on
  clean data); `backup_retention.py --dry-run` and
  `apply_write_queue.py --dry-run` validate without writing;
  `check_update.py` prints one JSON line with a truthful verdict.
- Snapshot: FIRST manual sync after building the space updates the
  snapshot time with real file counts (`getOverview` matches logs) —
  the space sandbox cannot read home, so zero-AI import is currently
  infeasible and the daily wake-to-push fallback is the expected path
  (one short task/day); simulated import failure shows `refreshError`
  and a fallback collect task (auto and manual modes are never
  silent).
- Write-queue chain: save a file, leave the space, and verify dispatch
  ran getWriteQueueBatch → temp file → `apply_write_queue.py --ops` →
  receipt whose note contains `backups/<name>.bak`; new or
  restored-deleted files carry the 新建 marker (base = does not exist);
  no-ops say so explicitly; ops stranded over 2 minutes flush from
  polling and daily auto refresh force-flushes; timeouts are uniformly
  12 minutes. Also land one L0 protected file (e.g. `~/TOOLS.md`)
  through the file-tool fallback and verify the real file changed,
  the backup exists, and the queue returned to zero.
- About card versions match the local clone commit; scheduled-task cards
  show all five hooks with real trigger records.
- The owner personally clicks through the space (probes cannot
  substitute).

Editable scope, everywhere: memory text is editable; executable scripts
are read-only display in the space and cannot be saved there — script
changes go through the host/ops channel. Times are stored in UTC and
displayed in Asia/Shanghai; hook formal times (00:30 / 01:10 / 02:20 /
first daily poll) are Asia/Shanghai wall clock.

Freshness (latest on open): snapshot hook collects hourly (pure script, zero AI; retention/log rotation still daily after 02:20); pending-push watch fingerprints memory files every minute — no change stays silent zero-AI, a change >5 minutes after the last pre-push wakes Muse once to collect+push (throttled/coalesced); opening the space auto-syncs a snapshot older than 30 minutes (zero-AI import first, wake-push fallback under isolation, no repeat within the window) with an in-page syncing notice and hot update. Cost: zero AI when nothing changed; one short wake per change burst.
