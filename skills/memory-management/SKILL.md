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
  records, About/update card. (Fresh installs: canonical slug
  `memory-manager`. An existing deployment keeps its actual slug —
  e.g. `ji-yi-guan-li` — never rename/recreate it to match; the
  placeholder resolves to that actual slug, and deployed paths are
  `~/workspace/ts-spaces/<actual-slug>/tools/...`. Running code
  resolves the actual slug itself (`$MEMORY_SPACE_SLUG` > canonical
  `memory-manager` when present > single `ts-spaces/*` candidate >
  canonical fallback; inventory/readonly checks accept any
  `ts-spaces/<slug>/tools/`), so deployment substitutes only this
  skill placeholder — never edit the repo's hard-coded canonical
  paths to match a different actual slug (edited deployed copies
  read as drift against the repo). Substitute the placeholder only
  after the space exists and its actual slug is confirmed.
  Guide §4.9.)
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
index/reference errors, ask before splitting/merging content. Exit codes:
0 with an OK line and zero warnings = verified clean (fail-closed:
exit 0 without OK is an execution failure, never clean), 1 = warnings, 2 = DEGRADED (no warnings but verification
incomplete, e.g. no repo clone so deployed-vs-repo hashes were skipped) —
degraded is never reported as clean.

## Load-skill-first hard rule

HARD RULE: before ANY memory work (write/edit/delete/organize/audit/
evidence report), load this skill first and follow its scheme; without
loading it, do not start. AGENTS summaries never substitute for it.

## Evidence rule (汇报必须给证据)

After any memory write/edit/delete: main reply keeps only the conclusion;
evidence (each changed file's full path, line number, key sentence;
deletions: re-check result) goes via evidence_log.py + one memory.item
navigation card, never inlined in the reply (toggle off = one-line brief). Saying
"记好了" alone is not completion. Canonical text: memory-architecture.md
写入流程第 4 步.
Presentation (navigation-card scheme, scripted): keep the main reply
to the conclusion; evidence goes through the script, never
hand-formatted. Run
`python3 ~/workspace/memory-tools/evidence_log.py append --chat-id <this chat id> --chat-title "<this chat's title>" --request "<user's request verbatim>" --evidence "<full path:line — key sentence>"` (repeat `--evidence` per item; deletions give the re-check result; always pass `--chat-title`). It appends to the per-chat log `~/memory/evidence-<chat-id first 8>.md` with two-level titles: the file's top heading is `# 记忆证据 · <chat title>` (updated on every append, so a renamed chat syncs; omitted title keeps the existing heading, default `# 记忆证据（本对话）`), newest section on top, section title `YYYY-MM-DD HH:MM <first sentence of the request, first 20 chars>`, and prints JSON `{file, title, count}`. Then attach ONE native navigation card (`ui.create_navigation_widget`, target `memory.item`, params path = the evidence file without `~/`): title `记忆证据（N 条）`, subtitle = the section title. The card jumps straight to the real local evidence file — no snapshot lag, no new file per report (one log per chat, history kept section by section). Anchors/line jumps into a memory file are NOT supported by the client (a `#anchor` path does not even render), which is why the newest section sits on top. Do NOT use an HTML iframe foldable card (its height never shrinks back after expanding) or Markdown `<details>` (does not collapse in the Muse web client, tested). The card can be toggled in the memory space About section; before reporting evidence read `~/workspace/memory-tools/evidence-card.json` — `enabled=true` (or file missing) means append + navigation card, `enabled=false` means one-line brief evidence in the reply (still append via the script). Cleanup: the daily cleanup hook runs `evidence_log.py cleanup --days 7` script-only (expired logs deleted, zero AI); when woken for cleanup candidates, also run `evidence_log.py cleanup --keep-chat-ids <live chat ids>` so a deleted chat's evidence log is removed too. Evidence logs are inventoried read-only (`memory/evidence-*.md`, 记忆证据流水）, excluded from the side-chat cleanup scan and the restriction-copy scan; cleanup also removes stale `.evidence-*.lock` files.
Inventory scope is editable in the space and syncs to `~/workspace/memory-tools/inventory-scope.json` (collector applies it next run; deleting a custom entry keeps a 7-day validation grace window and import filters out-of-scope entries instead of rejecting the whole snapshot; removed defaults stop being collected and stop being writable in the space, MEMORY.md excepted; a draft differing from the saved scope — including typed-but-not-added input and in-progress edits — is dirty with an unsaved-changes prompt and leave/discard confirmation, and reverting to the saved scope clears dirty). **Update model (simplified, differ-only):** checks only compare whether local differs from remote — clone `HEAD`, else deploy-stamp `commit` — against remote `main` of https://github.com/jarvis000000/muse-layered-memory. No clone (archive mode) is the ordinary default — never prompt the owner to clone; only a missing deploy stamp (`needs_deploy_stamp`, hook wake reason `memory scheme deploy stamp missing`) prompts to write the stamp. Different → the About card (bottom of page) shows "update available" with local/remote versions and a "Copy update prompt" button; the owner pastes the prompt into the main chat (no auto-dispatch; legacy `update-main-chat` entries are unclaimable). The prompt first shows a change list for confirmation, then backs up, preserves local modifications, deploys, verifies and reports (GUIDE §8). Deploy stamp canonical format: `{"version":1,"commit":"<SHA>","deployedAt":"<ISO8601>","source":"archive"|"clone","repoDir":"<archive extract dir, archive mode>"} (repo resolution: $MEMORY_REPO_DIR > stamp repoDir > default clone, canonical expansion everywhere — only ~/ expands against the deployment home, ~user never expands, relative paths resolve under home not CWD; stamp accepted only as a single-link regular file under a non-symlinked parent, no symlink/hardlink, <=64 KiB, inode re-checked after read; self-heal never overwrites deployed content from a repo not matching/proven newer than the stamp, nor when the stamp exists but is corrupt/unreadable — missing stamp is pre-stamp and may heal — and backs up overwritten files)` (version is the JSON number 1 — 1.0 is the same number to JS and accepted on read, canonical writers emit int 1 and audit flags float as non-canonical; `commit` = deployed source SHA, `deployedAt` timezone-bearing ISO8601, `source` exactly archive|clone, `repoDir` required for archive; atomic write, regular file only; legacy SHA-in-version / commitSha stamps read compatibly and migrate on rewrite). GitHub updates are optional: no GitHub/clone/git still means the full scheme works (space builds from local source), only automatic update checks are off; upgrades are manual downloads per GUIDE §8.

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

## Praise memory (夸奖记忆, opt-in, OFF by default)

- Switch: state file `~/workspace/memory-tools/praise-memory.json`
  is the single effective source (space toggle = desired state,
  effective only once flushed to this file; until then the old file
  governs). Missing file, or `enabled` not `true`, means OFF.
  Deployment never pre-creates it; toggling in the space atomically
  writes `{"version":1,"enabled":true|false,"updatedAt":...}` via
  the write queue (OFF also writes `enabled=false`). Chat requests
  to toggle go through the space switch, never direct file edits.
  Space reconciliation: desired state + settingId persist as one
  app_state value, the queue op carries the same settingId, and
  "effective" shows only when a done op matches it (or never
  toggled) and proves the write at done time only — a later
  manual edit of the home file is not detected (audit checks
  shape only); pending/flushing poll without retry,
  failed/enqueue-failed/unconfirmed show distinctly with retry,
  read failure shows state unknown; legacy bare "1"/"0"
  desired state auto-migrates on first read.
- When ON and the user explicitly praises/表扬 something, record only
  the praised part in `~/memory/topics/praise-memory.md`: what was
  praised, the practice that earned it, the scenario, the user's
  verbatim words, and the date. First write creates that file and its
  single routing row in `~/MEMORY.md` in the same change.
- Never inflate: record what was actually praised, nothing beyond it.
  Polite small talk /客套寒暄 (thanks, greetings, routine politeness)
  is not praise and is never recorded.
- Side chats: praise there is recorded only with the user's explicit
  named authorization for that content; the side-chat no-memory
  default is unchanged, and the switch alone never authorizes
  side-chat recording.
- Use: before a similar task, read `~/memory/topics/praise-memory.md`
  (via its MEMORY.md route) and follow the praised practice.
- Writes follow the evidence rule above: evidence via
  `evidence_log.py append` plus ONE `memory.item` navigation card
  (toggle off = one-line brief, still append); main reply keeps only
  the conclusion.

待推送队列必须有定时检查才成立：纯脚本钩子每分钟只读待推送镜像文件（count/ids 判待推送，updatedAt 判空镜像超 24 小时陈旧、无 updatedAt 回落 mtime；setAt 只作落盘防回滚栅栏、不参与唤醒判定），空且新鲜静默零AI，有待推送才唤醒AI领取完整发主聊天并 markPushed 回执（必须回传 listPendingPushes 领取返回的 attempts 代次，必填，失败回执同样回传；代次不一致分两种：仍 claimed 且领取过期被重新领取时旧回执拒绝、须重新领取，已 pushed 且由其他代次推送成功时旧回执拒绝且领不回来（可领取集排除 pushed）、不要重推；手工同步镜像时 count、ids、setAt、updatedAt 一并写：count 必须等于 ids 条数，ids 为剩余待推送条目的 id 数组（正整数、不重复，镜像只含 count/ids/setAt/updatedAt 四字段、不含结论原文），setAt/updatedAt 写当前时间（ISO8601））。不要用AI定时检查；skill 本身不会让主聊天定时读队列。

审视清单：盘点全部唤醒AI入口（定时+事件触发），逐个问脚本能否实现；能脚本直写/直删的绝不唤醒AI（如白名单同步、文件增删、计数更新）。

重复检查先跑脚本 `~/workspace/memory-tools/find_duplicates.py`（归一化完全重复+4-gram高相似候选，纯脚本零AI），AI只确认候选是否真重复并合并，不靠通读猜重复。

## Deployment checklist (nothing self-installs — copy/register explicitly)

Deployment order (guide §5): look up remote main SHA first, then
download that SHA's archive
(`https://github.com/jarvis000000/muse-layered-memory/archive/<SHA>.tar.gz`,
verify top-level dir + key files, rename the extracted
`muse-layered-memory-<full SHA>/` to
`~/workspace/muse-layered-memory-<SHA first 12>/` and keep the
source there — without the rename the 12-char repoDir path does
not exist) — never download
`archive/main.tar.gz` and look the SHA up afterwards (race desyncs
stamp and source). Then the read-only inventory
`python3 tools/bootstrap.py` (prints what is in place and the to-do
list; modifies nothing) — show that list to the owner and get
confirmation before changing anything (empty bootstrap to-dos only
clear bootstrap's own inventory — it does not inventory ts-spaces
space existence, guard README content, topic-file completeness, or
a wrongly pre-created praise state file, so they never equal a
complete deployment; guide §6 is the full bar) — then organize
memory, seven tools, hooks, space
(platform pipeline only, canonical slug `memory-manager` for fresh installs, actual slug for existing deployments — local
`bun run build` ships nothing, the client is platform-built;
`@hatch/space-sdk` is the host tarball
`file:/opt/hatch/skills/spaces/ts-runtime/dist/space-sdk.tgz`,
actual version 0.21.1, host-only), skill install + slug substitution
after the space exists, stamp, bootstrap again, and audit acceptance
LAST (earlier audit runs are informational — deployment-health checks
warn by design before hooks/space exist). Repo files do not install
themselves. Building the space alone is not a deployment. All of the
following must be done and verified; report any missing piece as
"space built, scheme not fully installed".

### 1. Seven tools → `~/workspace/memory-tools/` (verify each runs)

(`tools/bootstrap.py` is the eighth tool: read-only inventory run
from the source tree, not deployed to memory-tools and not in the
audit/bootstrap tool lists; a stray copy in memory-tools is an
extra file — keep it repo-identical at chmod 444 or remove it.)

- `tools/memory_audit.py` → `~/workspace/memory-tools/memory_audit.py`:
  index size / content leakage / broken references / unrouted topics /
  index-directory consistency, plus deployment health (five hook
  definitions exist, deployed-vs-repo sha256 match, snapshot freshness
  within 26h, whitelist/pending-push JSON parse,
  praise-memory.json shape (version=1 + boolean enabled;
  absent = off, note only)). Exit 0 + OK line + zero warnings =
  clean (fail-closed), 1 warnings, 2 degraded.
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
  executor; dispatch chain is getWriteQueueBatch → ops to an mktemp
  temp file chmod 600 → `MEMORY_WRITE_QUEUE_TOKEN=<token>
  apply_write_queue.py --batch <id> --ops <temp file>` (token via
  environment, never argv) → saveWriteQueueResult receipt, temp file
  deleted after. Threat model: anyone who can run shell as the
  owner is inside the trust boundary; queue guards stop accidents
  and forged receipts, not a local shell user. Exception: ops failing with `errorCode="permission"`
  (root-owned L0 standing files the script cannot write) are landed
  directly with the Muse file tools — verify baseHash, back up to
  `~/workspace/memory-tools/backups/`, write, read back, receipt note
  with `backups/<name>.bak`; `errorCode="conflict"` is never
  force-written). The permission fallback is L0-whitelist only
  (MEMORY/IDENTITY/USER/SOUL/AGENTS/HEARTBEAT/TOOLS/
  PROACTIVE_PREFERENCES + `workspace/system/system_prompt.md`):
  readonly script/tool files (`~/hooks/scripts/*.sh` incl. `-2`
  copies, `~/workspace/memory-tools/*.py`, ts-spaces space-copy
  tools, guard, evidence logs) are NEVER file-tool fallback material
  and NEVER written back from snapshot content; the server refuses
  them at enqueue, cancels queued ones pre-dispatch, and rejects
  ok=true receipts for them.
- `tools/find_duplicates.py` → `~/workspace/memory-tools/find_duplicates.py`
  (duplicate-candidate scan, script-only).
- `tools/check_update.py` → `~/workspace/memory-tools/check_update.py`
  (differ-only update verdict: clone HEAD or deploy-stamp commit vs
  remote main; always one JSON line; inconclusive/needs_deploy_stamp
  are never reported as update or up-to-date; never auto-pulls).
- `tools/evidence_log.py` → `~/workspace/memory-tools/evidence_log.py`
  (per-chat evidence log: append newest-on-top / cleanup expired +
  deleted-chat logs / list; see Evidence rule).

The snapshot/pending-push hooks resolve the deployed space tools
directory by actual slug (`$MEMORY_SPACE_SLUG` > `memory-manager` >
single candidate > canonical): keep that copy and the
`memory-tools/` copy at the same version and update both in
incremental deploys.

### 2. Five hooks — copy whole from `space/hooks/*.sh`, register, enable

Copy each script whole to `~/hooks/scripts/` (repo file is the source of
truth, never assemble from guide excerpts), register it with the
interval, timeout and full wake prompt from the guide §3.6 registry
(EN guide §3) — script and prompt are replaced together, wholesale,
then read back the platform definitions to verify; enable it, and
dry-run it **through the platform hook dry_run**:
a plain-shell run always reports `HATCH_HOOK_RUNTIME missing` and
exits 2 — expected, not a fault; never patch scripts or fake a
runtime. Intervals: cleanup/audit/snapshot/update-check 3600s,
pending-push 60s. All times Asia/Shanghai (stored UTC, displayed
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
  warnings; a degraded run (exit 2, no clone) is recorded degraded,
  never clean, and stays silent.
- `memory-pending-push-watch` — every minute, reads only the
  pending-push mirror (count/ids for pending, updatedAt for
  >24h staleness of an empty mirror with mtime fallback; setAt
  is the landing fence, not a wake input) plus
  fingerprint/self-heal; empty-and-fresh is silent zero-AI;
  collect failure — including a collector failing the
  verification gate (collector unverified: never imported or
  executed) — wakes via the `collectFailed` payload branch at
  most once daily, never a silent skip.
- `memory-snapshot-daily` — hourly snapshot collect (pure script,
  zero AI); backup retention + hook-log rotation maintenance once
  daily after 02:20 (collect failure still runs maintenance,
  retention failure still runs rotation; dry-run rotation counts
  as logsWouldRotate only).
- `memory-repo-update-check` — hourly poll, formal check on the first
  poll each day; silent when identical/inconclusive, wakes once per new
  remote SHA to report "update available", never auto-pulls. Space
  About card: `getAbout` read-only, `checkUpdate` check-only wake,
  `getUpdatePrompt` hands the prefilled update prompt to the
  main chat — pulling/merging/deploying happens there per GUIDE §8,
  preserving local modifications, never overwriting memory data.

A hook script file existing in the repo is not registration: verify each
hook in the platform hook list (enabled, last/next trigger).

**Deployed-script direction is fixed repo→deployed.** Hook/tool scripts
are only ever synced from repo source to `~/hooks/scripts/` and
`~/workspace/memory-tools/` (plus the ts-spaces space copy at the actual slug; content is never slug-edited).
Never restore or write back a script from space snapshot content, a
ts-spaces space copy, or a backup — an old snapshot carrying old script
text is display-only, and writing it back over the deployed copy is the
recurring drift root cause. When the audit reports deployed-vs-repo
drift, fix it repo→deployed only; never overwrite the repo with the
deployed/snapshot version. Deployed hook/tool scripts are `chmod 444`
read-only (hooks run via platform bash, tools via `python3 <path>` —
no execute bit needed — repo git modes are mixed 755/644 and are
not a deployment criterion; judge by content hash + mode 444);
sync order is chmod 644 → copy repo source →
chmod 444, audit/bootstrap verify mode 444, and a 444/permission error
on a script is never worked around by chmodding it writable. Shell
writes to deployed scripts (chmod/cp/mv/rm/redirect) are equally
forbidden; drift is repaired by the pending-push hook's per-minute
pure-script self-heal (repo->deployed atomic sync + chmod 444, mode
heal even without a clone, no AI wake; canonical trust model:
in a git clone canonical bytes anchor to the HEAD blob — a
dirty working tree never blesses or overwrites deployed
content — with the version reconciled against the stamp
commit (same commit, or stamp as HEAD ancestor, only;
unprovable versions neither overwrite nor pass unverified
bytes); an archive extract has no git objects to anchor to
and is a downgraded trust level (stamp commit/repoDir
declaration + in-directory file hash + 444/regular/
no-symlink seal, never reported as git-anchored); when the
repo is not at the default clone path or the stamp repoDir
is missing/escaping/stale, set MEMORY_REPO_DIR explicitly
to the real repo/archive dir (once declared the canonical
must exist and match — missing is fail-closed, no
execution; undeclared with no repo at the default path
leaves only the 444 seal, reported as downgraded; execution gate, fail-closed vs seal-only: a corrupt deploy stamp (including valid JSON carrying no valid commit — legacy commitSha/SHA-in-version still counts), or a declared/clone-source anchor inconsistent with the deployment (stamp commit absent from the declared clone, path absent at the stamp commit, declared canonical missing, clone-source stamp whose clone/.git is gone, declared repoDir or not — archive+repoDir keeps the declared canonical anchor; content self-heal blocked the same way), refuses execution (exit 126, reason logged) — destroying local state never switches content verification off; seal-only degradation applies only where no anchor was ever declared (no stamp + no repo first install, archive stamp with no repoDir and no clone, archive stamp beside an undeclared stale default clone/copy); separately, with no git binary a git anchor cannot be read at all, so even a declared git anchor degrades to seal-only then (a declared no-git canonical is still compared); a .git file (linked worktree / separate-git-dir) pointing outside the repo is legitimate when the gitdir is structurally valid (HEAD, commondir holding objects/refs, backlink when present), with the stamp-commit blob as the content anchor; the verifier runs under python3 -I and installs the tool as __main__ for in-process exec); a
symlinked deployed/backup
parent component skips that file, never writes through it outside
home; writes are read back byte+mode verified; degraded
skip states — escaping stamp repoDir, version guard, dirty tree —
are warnings logged once per state per day as "self-heal skipped",
never per-minute "self-heal failed") — never hand-fix
scripts. All five hooks record wake-suppression state only after a
successful wake (failed wake = logged + retried, never swallowed).
Stock readonly write-queue ops are purged (terminal cancel) on space
open and on sync, not only at flush.

### 3. Guard files and standing rules

- `~/workspace/side-chat-memory-guard/README.md` created/refreshed
  wholesale from guide §3.2 canonical text on every deploy/update
  (stale wording — formal scan time, whitelist/authorized-hash/
  baseline registration, evidence logs never scanned, scan_error
  tolerance — must not survive an update), and
  `~/workspace/side-chat-memory-guard/authorized-hashes.txt` created
  (state data: authorized hashes/baseline/whitelist are never
  overwritten by the README refresh; cleanup reports carry counts
  and locations only, never cleaned content). The repo guide §3.2
  template is the authority for its wording: refresh it on every
  deploy/update and read it back against the template — audit and
  bootstrap do not check guard README content, so neither passing
  substitutes for the refresh. Topic files carrying
  current guard wording are updated in the same change (historical
  records verbatim, current wording as a dated entry).
- `~/AGENTS.md` carries the layered-memory core rules (index-only
  `MEMORY.md`, layered loading/no duplicate indexing, topic-first
  writes, duplicate/conflict gate, evidence rule + evidence-log
  navigation card, praise-memory default-off rule — deployment
  creates no `praise-memory.json`) and the side-chat no-memory section with the literal marker
  `side-chat-no-memory:v1` (the cleanup hook checks for it; missing
  marker wakes as rule_missing). Merge by diffing bullet by
  bullet against guide §2.2 — layered loading, praise-memory and
  the audit bullet drift most; heading/marker presence alone
  proves nothing.
- Space slug: canonical `memory-manager` for fresh installs; an
  existing deployment keeps its actual slug (e.g. `ji-yi-guan-li`)
  and is never renamed/recreated to match (guide §4.9). The skill's
  slug placeholder (the angle-bracket token in the space entry
  above — the skill's only literal placeholder occurrence, so a
  wholesale substitution cannot corrupt this explanatory sentence)
  is substituted with the actual slug only after the space exists;
  running code resolves the slug via `$MEMORY_SPACE_SLUG` >
  canonical `memory-manager` when present > single candidate >
  canonical fallback, so the repo's hard-coded canonical paths are
  never edited at deploy time (that reads as drift). Fresh installs
  do not invent a slug.
- Credential exclusion is the exact per-segment filename test
  (`.ssh`/`.aws`/`.gnupg`/`.netrc` segments, or segment matching
  `(\.env($|\.)|^\.envrc($|\.)|credentials?|secret|token|password|passwd|\.(pem|key|p12|pfx|keystore|jks)($|\.)|^id_(rsa|ed25519|ecdsa|dsa)($|[._-])|^\.netrc($|\.)|(^|[-_.])keys?($|[-_.]))`
  — identical to the three implementations' `SECRET_NAME_RE`), applied ahead of the
  inventory and owner-added scope; credential-named backups are not
  listed. It reads path names, not contents — a secret pasted into an
  ordinarily named memory file would still be collected, so secrets
  never go into memory files. Snapshot scope is narrowed:
  config/hook-definition-log-state/cron files and >90-day daily logs
  are metadata-only in snapshots. Token purpose binding and
  platform-auth assumptions: guide §4.10–§4.12 (EN §4).

### 4. Post-deployment acceptance (all must pass, with evidence)

- Audit: `python3 ~/workspace/memory-tools/memory_audit.py` exits 0
  with an OK line and zero warnings (or 2 degraded in no-clone mode with only the hash check skipped,
  explicitly not reported clean);
  `MEMORY.md` is a pure routing index, every topic routed.
- Dry-runs: all five hooks platform dry_run OK (no state written, no
  wake on clean data; shell-direct `HATCH_HOOK_RUNTIME missing` is
  expected and is not verification). Seven tools verified with the
  safe commands in guide §3.5/EN §3 (`--help` where supported,
  `backup_retention.py --dry-run`, `apply_write_queue.py --dry-run`
  with a verify-only env token and empty ops, `evidence_log.py list`,
  `find_duplicates.py --help` — usage only, no scan; running it
  with no args starts a full scan); `check_update.py` prints one JSON line with
  a truthful verdict. Audit acceptance runs last, after skill/stamp/
  bootstrap re-check.
- Snapshot: FIRST manual sync after building the space updates the
  snapshot time with real file counts (`getOverview` matches logs).
  Clicking sync compares fingerprints, never age: the collector
  embeds a content fingerprint; equal to the stored snapshot's means
  "already latest (fingerprint match)" with a force-re-sync option
  (no collect/import/wake); different imports the script-collected
  snapshot directly; only missing/corrupt/import-failed wakes Muse
  to re-run the collector on the spot, then import. The sync
  banner auto-dismisses when the run finishes; a failed sync shows
  `refreshError` (manually dismissible, never silent).
- Write-queue chain: save a file, leave the space, and verify dispatch
  ran getWriteQueueBatch → temp file → `apply_write_queue.py --ops` →
  receipt whose note contains `backups/<name>.bak`; new or
  restored-deleted files carry the 新建 marker (base = does not exist);
  no-ops say so explicitly; ops stranded over 2 minutes flush from
  polling (refreshMemory mode=auto force-flushes only when an
  external scheduled caller invokes it — none by default); timeouts
  are uniformly
  12 minutes. Also land one L0 protected file (e.g. `~/TOOLS.md`)
  through the file-tool fallback and verify the real file changed,
  the backup exists, and the queue returned to zero.
- About card versions match the local clone HEAD or the deploy-stamp
  commit (no clone is the ordinary default). Stamp commit / clone
  HEAD / remote main are three different values: if all three differ,
  reconcile by hand (guide §3.4) — the audit checks stamp shape only
  and clone-mode `check_update.py` compares HEAD vs remote only, so
  neither proves three-way agreement; never rewrite the stamp alone
  to force agreement. Scheduled-task cards
  show all five hooks with real trigger records.
- The owner personally clicks through the space (probes cannot
  substitute).

Editable scope, everywhere: memory text is editable; executable scripts
are read-only display in the space and cannot be saved there — script
changes go through the host/ops channel. Times are stored in UTC and
displayed in Asia/Shanghai; hook formal times (00:30 / 01:10 / hourly snapshot collect
with maintenance after 02:20 / first daily poll) are Asia/Shanghai wall clock.

Freshness (latest on open): snapshot hook collects hourly (pure script, zero AI; retention/log rotation still daily after 02:20); pending-push watch fingerprints the collector inventory except `hooks/logs/` every minute (log churn must not self-trigger collection; the snapshot fingerprint excludes hook logs and carries audit status instead) — no change means no collect, a change pure-script runs the collector to refresh the snapshot file (no AI wake); sync compares the collected content fingerprint with the stored one (equal = already latest, force option offered; different = import the collected file; missing/failed = wake to re-collect). Opening the space imports the newest collect; a fingerprint-equal snapshot never wakes, however old. Cost: zero AI throughout; only collect failure (including collector unverified) wakes at most once daily.
