#!/usr/bin/env bash
set -euo pipefail
if [ -z "${HATCH_HOOK_RUNTIME:-}" ] || [ ! -f "$HATCH_HOOK_RUNTIME" ]; then
  echo "fail: HATCH_HOOK_RUNTIME missing or unreadable" >&2
  exit 2
fi
source "$HATCH_HOOK_RUNTIME"
for tool in date jq python3; do
  if ! command -v "$tool" >/dev/null 2>&1; then
    echo "fail: required tool missing: $tool" >&2
    log "hook dependency missing" "{\"tool\":\"$tool\",\"hook\":\"side-chat-memory-daily-cleanup\"}" || true
    wake "hook dependency missing: $tool" "{\"tool\":\"$tool\",\"hook\":\"side-chat-memory-daily-cleanup\"}"
    exit 0
  fi
done

# Side-chat no-memory daily cleanup backstop (side-chat-no-memory:v1).
# Polls hourly, formally scans once per Asia/Shanghai calendar day.
# Silent + zero AI when clean; wakes an agent only on new candidates.
# Candidates carry type/file/line/hash only, never line content.
#
# Authorization is NOT judged from inline wording anymore (a line
# claiming "已授权" proves nothing): a marker line is excluded only
# when it hits the shared restriction whitelist
# (~/workspace/memory-tools/restriction-whitelist.json, by hash or by
# path + normalized line text == snippet), the authorized-hashes
# file, or the pre-existing baseline. Excluded whitelist hits are
# counted as excluded_whitelist in every log payload.

TODAY="$(TZ=Asia/Shanghai date +%F)"
NOW_HM="$(TZ=Asia/Shanghai date +%H%M)"
STATE_DIR="${HATCH_HOOK_STATE_DIR:-$HOME/hooks/state/side-chat-memory-daily-cleanup}"
mkdir -p "$STATE_DIR"
LAST_SCAN_FILE="$STATE_DIR/last-scan-date"
BASELINE_FILE="$STATE_DIR/baseline-hashes.txt"
CANDIDATES_FILE="$STATE_DIR/candidates.json"
AUTH_FILE="$HOME/workspace/side-chat-memory-guard/authorized-hashes.txt"
WHITELIST_FILE="$HOME/workspace/memory-tools/restriction-whitelist.json"
DRY="${HATCH_HOOK_DRY_RUN:-0}"

if [ "$DRY" != "1" ]; then
  if [ -f "$LAST_SCAN_FILE" ] && [ "$(cat "$LAST_SCAN_FILE")" = "$TODAY" ]; then
    silent "already scanned today" "{\"date\":\"$TODAY\"}"
    exit 0
  fi
  if [ "$NOW_HM" -lt 0030 ]; then
    silent "before daily scan window" "{\"date\":\"$TODAY\"}"
    exit 0
  fi
fi

BASELINE_EXISTS=0
[ -f "$BASELINE_FILE" ] && BASELINE_EXISTS=1

python3 - "$BASELINE_FILE" "$AUTH_FILE" "$WHITELIST_FILE" "$CANDIDATES_FILE" <<'PY'
import hashlib, json, pathlib, re, sys
baseline_file, auth_file, whitelist_file, out_file = map(pathlib.Path, sys.argv[1:5])
home = pathlib.Path.home()
home_real = home.resolve()
known = set()
for f in (baseline_file, auth_file):
    if f.exists():
        known |= {l.strip() for l in f.read_text(errors="ignore").splitlines() if l.strip()}

# Shared restriction whitelist: entries {hash,path,line,snippet}.
wl_hashes, wl_by_path = set(), {}
try:
    wl = json.loads(whitelist_file.read_text(encoding="utf8"))
    for h in wl.get("hashes", []) or []:
        if isinstance(h, str):
            wl_hashes.add(h)
    for e in wl.get("entries", []) or []:
        if not isinstance(e, dict):
            continue
        if isinstance(e.get("hash"), str):
            wl_hashes.add(e["hash"])
        path = e.get("path", "")
        snippet = e.get("snippet", "")
        if isinstance(path, str) and isinstance(snippet, str) and snippet:
            rel = path[2:] if path.startswith("~/") else path
            wl_by_path.setdefault(rel, set()).add(" ".join(snippet.split()))
except (OSError, ValueError):
    pass  # missing/corrupt whitelist excludes nothing

marker = re.compile(r"旁聊|旁路聊天|side[ -]?chat", re.I)
candidates, all_hashes = [], []
excluded_whitelist = 0

def consider(kind, rel, line_no, text):
    global excluded_whitelist
    h = hashlib.sha256(f"{rel}\n{text.strip()}".encode()).hexdigest()
    if kind == "memory_entry" and (
        h in wl_hashes
        or " ".join(text.split()) in wl_by_path.get(rel, set())
    ):
        excluded_whitelist += 1
        return  # not a candidate, and not baselined either
    all_hashes.append(h)
    if h not in known:
        candidates.append({"type": kind, "file": rel, "line": line_no, "hash": h})

def contained(f):
    try:
        f.resolve().relative_to(home_real)
        return True
    except (ValueError, OSError):
        return False

files = [home / "MEMORY.md"]
mem = home / "memory"
if mem.exists():
    files += sorted(mem.rglob("*.md"))
for f in files:
    if not f.exists() or not contained(f):
        continue
    rel = str(f.relative_to(home))
    for i, line in enumerate(f.read_text(errors="ignore").splitlines(), 1):
        if re.match(r"\s+- (quote|claim|sources|supersedes):", line):
            continue  # metadata sub-line; the entry line itself is judged
        if marker.search(line):
            consider("memory_entry", rel, i, line)

sc = home / "side-chats"
if sc.exists():
    for pat in ("*/MEMORY.md", "*/memory/**/*.md"):
        for f in sorted(sc.glob(pat)):
            if f.stat().st_size > 0 and contained(f):
                rel = str(f.relative_to(home))
                consider("side_chat_memory_file", rel, 0, f"{rel}:{f.stat().st_size}:{int(f.stat().st_mtime)}")

agents = home / "AGENTS.md"
rule_ok = agents.exists() and "side-chat-no-memory:v1" in agents.read_text(errors="ignore")
if not rule_ok:
    candidates.append({"type": "rule_missing", "file": "AGENTS.md", "line": 0, "hash": "rule_missing"})

pathlib.Path(out_file).write_text(json.dumps(
    {"candidates": candidates, "all_hashes": all_hashes, "rule_ok": rule_ok,
     "excluded_whitelist": excluded_whitelist}, ensure_ascii=False))
PY

COUNT="$(jq '.candidates | length' "$CANDIDATES_FILE")"
RULE_OK="$(jq -r '.rule_ok' "$CANDIDATES_FILE")"
EXCLUDED="$(jq -r '.excluded_whitelist // 0' "$CANDIDATES_FILE")"
case "$EXCLUDED" in ''|*[!0-9]*) EXCLUDED=0 ;; esac

if [ "$BASELINE_EXISTS" = "0" ]; then
  # First scan: pre-existing entries are baselined, never retroactively deleted.
  if [ "$DRY" != "1" ]; then
    jq -r '.all_hashes[]' "$CANDIDATES_FILE" > "$BASELINE_FILE"
    printf '%s' "$TODAY" > "$LAST_SCAN_FILE"
  fi
  log "baseline established" "{\"date\":\"$TODAY\",\"baselined\":$COUNT,\"rule_ok\":$RULE_OK,\"excluded_whitelist\":$EXCLUDED}"
  silent "baseline established; pre-existing entries not retroactively cleaned" "{\"date\":\"$TODAY\",\"baselined_candidates\":$COUNT,\"rule_ok\":$RULE_OK,\"excluded_whitelist\":$EXCLUDED}"
  exit 0
fi

if [ "$DRY" != "1" ]; then
  printf '%s' "$TODAY" > "$LAST_SCAN_FILE"
fi
log "daily scan" "{\"date\":\"$TODAY\",\"candidates\":$COUNT,\"rule_ok\":$RULE_OK,\"excluded_whitelist\":$EXCLUDED}"

if [ "$COUNT" -gt 0 ]; then
  PAYLOAD="$(jq -c --arg date "$TODAY" --argjson excluded_whitelist "$EXCLUDED" \
    '{date:$date,candidates:.candidates,excluded_whitelist:$excluded_whitelist}' "$CANDIDATES_FILE")"
  wake "side-chat memory cleanup candidates found" "$PAYLOAD"
else
  silent "no unauthorized side-chat memory candidates" "{\"date\":\"$TODAY\",\"candidates\":0,\"rule_ok\":$RULE_OK,\"excluded_whitelist\":$EXCLUDED}"
fi
