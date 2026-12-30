// lib/sessions.ts — moved verbatim from App.tsx (move-only refactor, stage 4).
import { type Run, type SessionGroup } from "../types";

/** Session status from its turns (oldest first):
    - any running turn -> "running";
    - last turn done -> "done" (a success recovers earlier failures);
    - otherwise an unrecovered failure (a failed turn after the last
      done turn) -> "failed", even when the last turn was cancelled:
      stopping a later turn must not mask the failure in the chip,
      counts or status filter;
    - else the last turn's status (e.g. "cancelled" after a success
      with no failure since). */
export function sessionStatus(
  turns: Array<Pick<Run, "status">>,
): { status: string; turnIndex: number } {
  const runningIdx = turns.findIndex((t) => t.status === "running");
  if (runningIdx >= 0) return { status: "running", turnIndex: runningIdx };
  const lastIdx = turns.length - 1;
  const last = turns[lastIdx];
  if (!last) return { status: "done", turnIndex: -1 };
  if (last.status === "done") return { status: "done", turnIndex: lastIdx };
  let lastDoneIdx = -1;
  turns.forEach((t, i) => {
    if (t.status === "done") lastDoneIdx = i;
  });
  for (let i = turns.length - 1; i > lastDoneIdx; i--) {
    if (turns[i]?.status === "failed") return { status: "failed", turnIndex: i };
  }
  return { status: last.status, turnIndex: lastIdx };
}

export function groupSessions(runs: Run[]): SessionGroup[] {
  const map = new Map<string, Run[]>();
  for (const r of runs) {
    const sid = r.sessionId || `legacy-${r.id}`;
    const list = map.get(sid);
    if (list) list.push(r);
    else map.set(sid, [r]);
  }
  const sessions: SessionGroup[] = [];
  for (const [sessionId, list] of map) {
    const turns = [...list].sort((a, b) => a.id - b.id);
    const first = turns[0] as Run;
    const last = turns[turns.length - 1] as Run;
    const { status, turnIndex } = sessionStatus(turns);
    sessions.push({
      sessionId,
      kind: first.kind,
      kindLabel: first.kindLabel,
      turns,
      first,
      last,
      status,
      statusTurn: turns[turnIndex] ?? last,
      updatedAt: last.finishedAt || last.createdAt,
    });
  }
  return sessions.sort((a, b) => b.last.id - a.last.id);
}
