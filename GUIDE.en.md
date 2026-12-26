# Muse Layered Memory — Deployment Guide (English)

> Hand this file to any user's Muse and it can deploy the whole system: layered memory, an index-only `MEMORY.md`, side-chat no-memory with daily cleanup, a daily architecture audit, and a panel-style Memory Management space.
> This scheme assumes no business: no people management, no CRM/operations layer, no specific tools. The core is **layered memory** — the more permanent, the smaller and higher; the more detailed, the lower and loaded on demand. People pages, project workspaces and other agents (e.g. Hermes) are optional extensions: build them only if present/needed.
> The Chinese guide ([GUIDE.zh-CN.md](GUIDE.zh-CN.md)) is the reference version and contains the verbatim guard scripts and hook definitions (code is language-neutral; comments/prompts can be translated on deployment).

## 0. Architecture at a glance

```text
L0 Identity & rules (injected)   ~/IDENTITY.md  ~/USER.md  ~/SOUL.md  ~/AGENTS.md  ~/TOOLS.md
L1 Routing index (injected)      ~/MEMORY.md     ← only "which scenario opens which file"
L2 Topic detail (on demand)      ~/memory/topics/<slug>.md
L3 Daily log (search recall)     ~/memory/YYYY-MM-DD.md

Optional, only if needed: people/group pages, project workspace files,
other agents' memory (e.g. Hermes — a separate agent some users run on
their VM; not part of Muse, not present for everyone; skip entirely if absent)

Guards (script-only, silent when clean; times Asia/Shanghai — stored in UTC, displayed in Asia/Shanghai):
  hook side-chat-memory-daily-cleanup   hourly poll, formal scan after 00:30 daily
  hook memory-architecture-audit        hourly poll, formal scan after 01:10 daily
  hook memory-repo-update-check         hourly poll, update check once daily (§3)
  audit program ~/workspace/memory-tools/memory_audit.py

Management:
  "Memory Management" space (full-stack web artifact)
  daily refresh cron (~02:20) pushing a real-data snapshot into the space
```

Three principles: (1) index and content are separate — only L0 and a small L1 are injected; (2) scripts guard, AI only handles anomalies; (3) side chats are no-memory by default.

## 1. Layered memory design

| Layer | Injected | Holds | Never holds |
|---|---|---|---|
| L0 | Yes | Agent identity, user name/address, standing rules, core memory rules | Event logs, status snapshots |
| L1 | Yes | Scenario → file routing table | Memory content, summaries, facts |
| L2 | On demand | One theme per file: current state, rules, history, entry points | Unrelated themes |
| L3 | Search | That day's events, sources, authorization markers | Long repeats already distilled into L2 |

Deciding a layer takes two questions: *Needed every conversation?* (→ L0/L1 routing) *Long-lived theme or one-day event?* (→ L2 vs L3).

**Index-only `MEMORY.md`:** grouped routing tables (`| Scenario | Open file |`), every L2 file routed at least once, new topic files get a routing row in the same change, target < 4000 chars (more means content leaked in), 3–4 lines of usage notes at the top.

**Topic files:** one theme per file, related content merged; header with trigger conditions and last-organized date; sections as needed (current state / rules with source dates / history / entry points / unverified). Themes follow the user's own life and work — never copy someone else's topic list.

**Writing:** classify first; check side-chat authorization; update existing entries instead of duplicating; **write the topic file first, touch `MEMORY.md` only when routing changes**; read back and verify before claiming "remembered"; secrets never enter any layer.

**Reading:** route via L1, open the L2 file before acting, never decide details from the index alone; volatile state is re-verified after 7 days; if not found, say so — don't invent.

**Migrating existing memory:** inventory → back up old `MEMORY.md` → merge its unique content into topic files → rewrite it as a pure index → sync the three enforcement points (`AGENTS.md` core rules, architecture spec file, audit script) → run the audit.

## 2. Templates & standing rules

The Chinese guide §2 contains copy-paste templates: the `MEMORY.md` routing template, the English `AGENTS.md` core-rules block (layered memory, index-only), and the side-chat no-memory rule (marker `side-chat-no-memory:v1`, which the cleanup script checks for). Key points of the latter: side-chat content never enters any memory layer without explicit named authorization; authorization covers only the named scope; task working files are not memory; apply silently; daily script backstop; stop only when the user says so.

## 3. Guards (scripts & hooks)

Verbatim sources are in the Chinese guide §3: the Python audit program (index size, content leakage, broken references, unrouted topics, index/directory consistency; exit 0 clean / 1 warnings), the side-chat cleanup hook (scans for side-chat markers without authorization, side-chat memory files, and the rule marker in `AGENTS.md`; payloads contain only type/file/line/hash, never memory text), the architecture-audit hook (same alert not re-raised within 7 days), and the guard README + authorized-hashes file. Both hooks poll hourly and formally scan once a day after their set time (Asia/Shanghai); clean scans are silent and cost no AI tokens. Inline authorization wording in a memory line no longer lets it pass the cleanup scan: retention is recognized only via the shared whitelist file `~/workspace/memory-tools/restriction-whitelist.json` (synced from the space whitelist through the write queue; the cleanup hook reads it on every scan) and the authorized-hashes file.

**Daily update check:** `tools/check_update.py` (deploy to `~/workspace/memory-tools/check_update.py`) compares the local clone with the remote via `git ls-remote`, script-only. Hook `memory-repo-update-check` polls hourly and checks once a day; silent when up to date; on an update it wakes the agent to report and ask — **never auto-pulls**. The space's "About" card (under built-in scheme management) shows local/remote versions with check/pull buttons, and the scheduled-task list includes the daily update check.

## 4. Memory Management space

Full-stack web artifact, owner-only. Categories auto-generate from the routing index and the actual files — no business presets, no empty categories.

**Data layer (key pitfall):** the space runtime usually cannot read home-directory files. Use **Muse-pushed snapshots**: Muse collects real data (file list/content/sizes/mtimes, audit output, hook trigger records, backup list) and writes it via a `saveSnapshot` action; empty snapshots are rejected; failures are reported, never disguised as success. A daily cron plus a manual "Sync snapshot" button trigger re-collection. Actions (27, verified against `space/server/src/actions.ts`; keep this list in sync when actions change): `getOverview`, `getRuns` (light polling + hot-merge), `flushWriteQueue` / `getWriteQueueBatch` / `saveWriteQueueResult` (write-queue flush via `apply_write_queue.py` + per-item receipt), `readFile`, `saveFile`, `deleteFile`, `readImageFile` / `getImagePreview` / `saveImagePreview` (image preview), `readBackup`, `deleteBackups`, `searchFiles`, `wakeMuse`, `setHookDesired`, `stopRuns`, `saveTaskResult`, `saveSnapshot`, `scanRestrictions`, `listWhitelist` / `addToWhitelist` / `removeFromWhitelist`, `deleteRestrictionLines`, `listPendingPushes` / `markPushed` (pending-push queue to main chat), `refreshMemory`.

**Write queue:** the space runtime is an isolated sandbox, not the real home. Every write (save/delete file, delete restriction lines, whitelist sync, pending-push mirror, hook toggle, delete backups) is queued, hot-updated in the UI, and flushed in one batch on leave/page-hide (client de-duplicates `visibilitychange` + `pagehide` within 1s) or manually. Flushing is scripted: `space/tools/apply_write_queue.py` deployed to `~/workspace/memory-tools/`; flush only dispatches a mechanical instruction to run it and return the receipt. Conflicts (file changed after enqueue) are never overwritten. **Path whitelist, three layers:** server pathPolicy (snapshot inventory only; `..`, absolute and credential paths blocked), the snapshot collector (credentials never enter the snapshot), and `apply_write_queue.py` realpath checks before writing. **Snapshot caps:** max 2000 files / 8MB; oversized files are `truncated` — not editable in the space, and truncated backups cannot be one-click restored. Backup names keep the Unicode original plus a microsecond suffix.

**Full VM inventory:** don't stop at routed files. Scan everything readable and memory-related, grouped separately: standing preferences & heartbeat, system docs, alignment synthesis & evidence, self-improvement notes, custom skills, goal definitions, hook definitions & state, scheduled-task definitions, other agents' memory (optional, e.g. Hermes — label its origin and overwrite risk; absent = no category), config & state, legacy drafts, scripts & guards. An "inventory scope" panel lists exclusions with reasons; **only credentials are excluded** (reads and writes blocked).

**Memory text is editable** — including the system prompt snapshot (`~/workspace/system/system_prompt.md`). **Executable scripts are read-only display in the space and cannot be saved there; script changes go through the host/ops channel.** Files the runtime/background may restore or overwrite are labeled as such and auto-backed-up before editing.

**Backups:** created on every edit, stored in `~/workspace/memory-tools/backups/`, **never auto-deleted**. A dedicated left-nav card lists them (source file, time, size, totals) with preview, restore-to-original (current file backed up first), multi-select delete and clear-all, all behind confirmations and acting on the real directory.

**Layout:** panel-style file manager, not a log stream. Compact top bar (title, audit status, hook scan times, wake buttons, sync + snapshot time; no stats block). Left independent cards: All files (groups default-expanded), Scripts & guards, Memory backups, Scheduled tasks, Task records, Inventory scope. Small radii (~6px buttons / 8px cards), soft selection background (no square outline), **container-internal scrolling everywhere** (page never scrolls; list/detail/history scroll in their own containers). Mobile-adapted: navigation collapses, touch targets sized, no horizontal overflow.

**Search:** two boxes side by side, both filtering the list simultaneously — filename/path/scenario/group, and full-text content (hit rows show "N hits · first line X"; no separate results container). Opening a hit file shows highlighted keywords, auto-scrolled to the first hit, with clickable jump points.

**Detail pages:** back arrow + home icon + clickable breadcrumb; a navigation history stack restores view, dialog, search and scroll position. Preview by default with a single **Edit** button (preview/edit mutually exclusive); editing shows **Save** (left) and **Exit** (right); exiting dirty asks for confirmation; saving returns to preview. Editing `MEMORY.md` warns it should hold routing only. File paths in content are clickable jumps.

**Wake-Muse dialog:** organize / modify / search / audit / cleanup open a chat popup (bubble dialog, sending/running states, Markdown replies, file paths auto-linked and clickable). **Sessions are modeled by `session_id`:** each dialog/new-chat mints one; sends are turns under it; history, task records and all stats count **sessions, not sends** (3 sends = 1 history entry, "N turns"). History entries show title + last-updated + ≤2-line summary (true line-clamp + hard truncation + height cap). Detail shows all turns; **Restore** brings back the whole session. Legacy records migrate as single-turn sessions. **Restore must also restore dispatch context** (the classic pitfall is UI-only restore): before each send, the server loads prior turns of that `session_id` and attaches them as "context only, do not re-execute" with the new request marked separately; cap 20 turns / ~30k chars, declare truncation, label running/failed turns honestly, never mix other sessions.

**Scheduled tasks:** one card per guard hook — enabled state, trigger mode, script path, last automatic poll, last formal scan + result, next expected scan, ~30 trigger records (poll/formal/manual distinguished, Asia/Shanghai, generated from logs, never hard-coded), enable/disable via recorded intent + wake-Muse (shown as pending until effective).

## 5. Build instructions (paste to your Muse)

> **A pitfall verified in practice: creating the space alone is not a deployment.** The skill, hook scripts and audit program in this repo are files and instructions — nothing self-installs. Building a space from `space/` does not install the `memory-management` skill, register or enable any hooks (side-chat cleanup, architecture audit, daily update check, pending-push watch, daily snapshot collection), deploy the audit script or copy the three tools into `~/workspace/memory-tools/`, or write the rules into `AGENTS.md`. A user who only asks for "a memory space" gets a shell: wake-Muse actions reference a skill path that does not exist, the scheduled-task cards have no hooks behind them, and snapshot collection never runs — yet it looks finished. Deployment means all four steps below, gated by the §6 checklist: if the skill is not installed, hooks are not registered/enabled and dry-run verified, the audit does not pass, or the rules are not in `AGENTS.md`, do not report deployment complete — report "space built, scheme not fully installed" and list what is missing.

```text
Deploy the attached Muse Layered Memory scheme for me in four steps, verifying each with real tests before reporting. The scheme is generic — do not preset my business; themes follow my actual life and work, and optional layers (people pages, other agents like Hermes) are built only if I need/have them.

1. Organize memory: inventory MEMORY.md, topics, daily logs, L0 files and existing memory tasks; back up the old MEMORY.md; merge content into topic files; rewrite MEMORY.md as a pure routing index; sync AGENTS.md core rules and the architecture spec; deploy and run the audit program.
2. Deploy guards: side-chat no-memory rule (with side-chat-no-memory:v1 marker), guard README + authorized hashes, both hooks with the verbatim scripts/prompts; dry-run, then enable; report last/next triggers.
3. Build the Memory Management space per §4: panel file manager, auto-generated categories from my routing index plus full VM inventory, memory text editable with overwrite-risk labels, executable scripts read-only, backup management, dual search, detail back-stack, edit/preview single-button logic, wake dialog with session_id modeling and context-carrying sends, scheduled-task cards, container scrolling, mobile adaptation. Snapshot data layer; empty data rejected; daily ~02:20 refresh cron.
4. Accept: call getOverview and verify real file counts and hook records (not just builder self-tests); test open/search/save-with-backup; send me the space and ask me to click through it myself (probes are not the owner).
```

## 6. Acceptance checklist

- [ ] `MEMORY.md` pure index < 4000 chars; audit exits 0; all topics routed.
- [ ] `AGENTS.md` carries layered core rules + `side-chat-no-memory:v1`.
- [ ] The `memory-management` skill is installed at `~/workspace/custom-skills/memory-management/SKILL.md` and loadable (space wake dispatch references this path; without it the organize/audit protocol does not exist). Space built but skill missing = deployment not complete.
- [ ] All hooks registered and enabled (side-chat cleanup, architecture audit, daily update check, plus the pending-push watch and daily snapshot collection the space depends on), dry-run OK, logs show polls + formal scans, payloads contain no memory text. Hook script files existing in the repo does not mean registered — verify in the platform hook list.
- [ ] `getOverview` returns real data matching logs; categories match the user's actual layers; no empty/business-preset categories; inventory-scope panel lists exclusions.
- [ ] Open/edit/save-with-backup works; system prompt and other memory text editable with restore-risk labels; executable scripts read-only (not saveable); credential paths blocked for read and write.
- [ ] Three scripts copied to `~/workspace/memory-tools/` and verified runnable: `find_duplicates.py`, `apply_write_queue.py`, `check_update.py`; write-queue flush runs the script and returns receipts.
- [ ] Daily update-check hook registered, enabled, dry-run OK; About card shows local/remote versions with check/pull buttons; updates are reported and asked about, never auto-pulled.
- [ ] Memory write reports carry evidence (full path + line number + key sentence; deletions show the re-check).
- [ ] Backups card lists real backups; preview/restore/delete/clear act on the real directory after confirmation.
- [ ] Dual search truly filters; hit highlighting and jump-to-line work.
- [ ] Dialog: new chat, 2-line history summaries, restore, path links, back-stack; session test — 3 sends = +1 history, stats by session, detail/restore contain all turns; pronoun follow-up (including after restoring an old session) is answered with context.
- [ ] Container-internal scrolling; no square active outline; detail defaults to Edit only; dirty exit confirms; mobile layout usable without horizontal overflow.
- [ ] Daily refresh cron enabled; manual sync updates snapshot time.
- [ ] The owner personally clicks through everything (probes cannot substitute).

## 7. Known pitfalls (all hit in production)

1. Space runtime can't read home files yet reports "refresh succeeded" → snapshot mode + empty-data rejection + API verification.
2. Audit probes aren't the owner → UI feel must be owner-tested; builder self-tests don't count.
3. `line-clamp` overridden by a block class → inline clamp + hard text truncation + height cap.
4. Filters that only change the title → verify the list actually changes.
5. Page-level instead of container scrolling → fixed-height shell + list overflow, checked per page.
6. Broken return chain after jumps → navigation history stack restoring view/dialog/search/scroll.
7. Rules written in plans but not enforcement points (hook prompts, audit, AGENTS) → sync all three and verify next cycle.
8. Copying one user's business structure as "generic" → core is layered memory only; the rest follows the new user.
9. History/stats counted per send, restore restoring one message → model by `session_id`.
10. Restore that only restores UI bubbles → attach prior turns as dispatch context on every send, with caps and truncation declared.
11. Backups accumulating with no management entry → backup card with preview/restore/delete/clear; never auto-delete without a user-chosen retention policy.
12. Inventory stopping at routed files → full VM scan with grouped categories and an explicit exclusion list; memory text editable with risk labels, executable scripts read-only, only credentials excluded.
13. Treating "space created" as "scheme deployed" → repo files do not self-install: skill, hooks, audit script and AGENTS rules are separate deployment steps, and the space is only one of four; gate completion on the §6 checklist and report missing pieces as "space built, scheme not fully installed".

---

*Scheme version: generic layered memory (L0–L3 core + optional extensions) + Memory Management space, 2026-12-25.*

## Space source and skill reuse

`space/` in the repo is the desensitized source of the memory management space (personal examples, forms of address, dates and timezone replaced with generic values); `skills/memory-management/SKILL.md` is the companion skill. To reuse: copy the skill to `~/workspace/custom-skills/memory-management/SKILL.md` (the space slug in the skill is a configurable placeholder — substitute your own), build the layered files and rules per this guide, build the space from `space/` (adjust slug and hook times; timezone convention is fixed: UTC storage, Asia/Shanghai display) or rebuild from the spec, deploy the audit/cleanup/daily-update-check hooks and daily snapshot refresh, copy the three scripts (`tools/find_duplicates.py`, `space/tools/apply_write_queue.py`, `tools/check_update.py`) into `~/workspace/memory-tools/` and verify each runs, and confirm the About card plus the evidence rule (write reports give path + line + key sentence). Organize includes duplicate/conflict/outdated passes with structured, auditable replies and optional push of conclusions to the main chat; restriction-copy scan with a user-confirmed whitelist is included.

## Build reproducibility

- `space/bun.lock` is committed (regenerate with `cd space && bun install --lockfile-only`); note its `@hatch/space-sdk` entry records the host absolute path.
- `@hatch/space-sdk` is `file:/opt/hatch/skills/spaces/ts-runtime/dist/space-sdk.tgz` — present only on a Muse host. To build elsewhere, either vendor the tarball into the repo (e.g. `space/vendor/space-sdk.tgz`, dependency `file:./vendor/space-sdk.tgz`) after confirming size/licensing, or point the dependency at a relative local copy; then regenerate the lockfile. Do not vendor large files unilaterally.
- Scripts: `bun run typecheck` (`tsc --noEmit` for client + server), `bun run build`, `bun run test` (`bun test tests/`, standalone logic tests).
- CI (`.github/workflows/ci.yml`): Python unittest under `space/tests` (skipped with a notice when absent), syntax-check of shipped Python tools, TS unit tests; install/typecheck/build are skipped with a warning when the SDK tarball is unavailable (not silently green) and run for real on a host or once vendored.
- Tracked build artifacts untracked via `git rm --cached` (`.tsbuildinfo.*`, local files kept); root `.gitignore` covers `node_modules/`, `.bun-cache/`, `dist/`, `*.tsbuildinfo`, and `space/server/.generated/` (regenerable; the existing file is still tracked until CI can regenerate it).
- `space/client/src/App.tsx` (~6300 lines) split assessment: deferred, not force-split. It holds all views plus shared state (nav stack, hot-merge, write-queue patching); splitting needs shared-hook/type extraction and per-view regression, disproportionate now — do it view-by-view alongside the next major UI change.
