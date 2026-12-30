// panels/WakeDialog.tsx — moved verbatim from App.tsx (move-only refactor, stage 4).
import { useEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { api } from "../api";
import { Markdown, type PathResolver } from "../markdown";
import { SESSION_TIP_TEXT, Tip } from "../components/Tip";
import { PushReceipt } from "../components/chips";
import { IconBack, IconHistory, IconPlus } from "../components/icons";
import { BTN_GHOST, BTN_GHOST_SM, BTN_PRIMARY, CARD, CHIP, WAKE } from "../lib/constants";
import { elapsedText, newSessionId, plainSummary } from "../lib/format";
import { useNowTick } from "../lib/hooks";
import { insertWakeRun, markOverviewRefreshPending, patchStoppedRuns } from "../lib/overviewSync";
import { groupSessions } from "../lib/sessions";
import { type DialogPane, FIELDS, type GrepBlock, type Run, type SessionGroup, type WakeKind } from "../types";

export function WakeDialog({
  kind,
  initialSessionId,
  hidden,
  runs,
  resolvePath,
  onOpenPath,
  onClose,
}: {
  kind: WakeKind;
  /** Session to restore on open; null starts a new session_id. */
  initialSessionId: string | null;
  /** Kept mounted but invisible while navigating into a file, so
      返回上一页 restores this exact conversation. */
  hidden: boolean;
  runs: Run[];
  resolvePath: PathResolver;
  onOpenPath: (path: string) => void;
  onClose: () => void;
}) {
  const cfg = WAKE[kind];
  const queryClient = useQueryClient();
  const [input, setInput] = useState("");
  const [inputError, setInputError] = useState("");
  const [pendingText, setPendingText] = useState("");
  const [grepBlocks, setGrepBlocks] = useState<GrepBlock[]>([]);
  const [pane, setPane] = useState<DialogPane>("chat");
  const [selectedSessionId, setSelectedSessionId] = useState<string | null>(null);
  // 当前会话 ID：打开对话框时生成（或恢复指定会话）；同一会话内每次
  // 发送都追加为该 session_id 下的一轮，不新建历史条目。点「新建聊天」
  // 才生成新 session_id；恢复历史会话后继续发送仍追加到被恢复的会话。
  const [currentSessionId, setCurrentSessionId] = useState<string>(
    () => initialSessionId ?? newSessionId(),
  );
  const [restored, setRestored] = useState<boolean>(!!initialSessionId);
  // 「结论推送到主聊天」勾选：默认不勾，按会话保持——恢复会话时取该
  // 会话最后一轮的勾选状态，新建聊天重置为不勾。
  const [pushToMain, setPushToMain] = useState<boolean>(() => {
    if (!initialSessionId) return false;
    const turns = runs
      .filter((r) => (r.sessionId || `legacy-${r.id}`) === initialSessionId)
      .sort((a, b) => a.id - b.id);
    return turns[turns.length - 1]?.pushToMain ?? false;
  });
  const [confirmRestore, setConfirmRestore] = useState(false);
  const scrollRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);

  // 历史记录以会话为单位：一个 session_id 一条，最新更新在前。
  const sessions = useMemo(() => groupSessions(runs), [runs]);
  const currentTurns = useMemo(
    () =>
      runs
        .filter((r) => (r.sessionId || `legacy-${r.id}`) === currentSessionId)
        .sort((a, b) => a.id - b.id),
    [runs, currentSessionId],
  );
  const anyRunning = currentTurns.some((r) => r.status === "running");
  const nowTick = useNowTick(anyRunning);
  const stopCurrent = useMutation({
    mutationFn: () => api.stopRuns({ sessionId: currentSessionId, allRunning: false }),
    onSuccess: () => patchStoppedRuns(queryClient, { sessionId: currentSessionId }),
    onError: (e) => setInputError(e instanceof Error ? e.message : "停止失败，请重试。"),
  });
  const selectedSession = sessions.find((x) => x.sessionId === selectedSessionId);

  const wake = useMutation({
    mutationFn: (text: string) =>
      api.wakeMuse({ kind, input: text, sessionId: currentSessionId, pushToMain }),
    onSuccess: (r, text) => {
      if (r.sessionId && r.sessionId !== currentSessionId) {
        setCurrentSessionId(r.sessionId);
      }
      setPendingText("");
      setInput("");
      // Show the new turn immediately from the response; getRuns
      // polling patches its status/result in place from here.
      insertWakeRun(queryClient, {
        id: r.runId,
        sessionId: r.sessionId || currentSessionId,
        kind,
        input: text,
        pushToMain,
        ok: r.ok,
      });
      if (!r.ok) markOverviewRefreshPending();
    },
    onError: (e) => {
      setPendingText("");
      setInputError(e instanceof Error ? e.message : "唤醒失败，请重试。");
    },
  });

  const grep = useMutation({
    mutationFn: (keyword: string) => api.searchFiles({ keyword }),
    onSuccess: (r, keyword) =>
      setGrepBlocks((prev) => [
        ...prev,
        { keyword, hits: r.hits, total: r.total, error: r.error },
      ]),
    onError: (e, keyword) =>
      setGrepBlocks((prev) => [
        ...prev,
        {
          keyword,
          hits: [],
          total: 0,
          error: e instanceof Error ? e.message : "即时检索失败。",
        },
      ]),
  });

  /** 气泡/历史标题文案：整理/审计的 input 是补充提示词，与默认请求
      一起显示；不填补充时只显示默认请求。 */
  const askText = (supplement: string, push = false) =>
    (cfg.optionalInput && supplement.trim()
      ? `${cfg.ask}\n补充要求：${supplement.trim()}`
      : supplement.trim() || cfg.ask) +
    (push ? "\n（结论推送到主聊天）" : "");

  const send = () => {
    const text = cfg.needsInput || cfg.optionalInput ? input.trim() : "";
    if (cfg.needsInput && !text) {
      setInputError(kind === "modify" ? "先写清要修改什么。" : "先输入检索关键词。");
      return;
    }
    setInputError("");
    setPendingText(askText(text, pushToMain));
    wake.mutate(text);
    if (kind === "search" && text) grep.mutate(text);
  };

  const newChat = () => {
    setCurrentSessionId(newSessionId());
    setRestored(false);
    setPushToMain(false);
    setConfirmRestore(false);
    setGrepBlocks([]);
    setPendingText("");
    setInput("");
    setInputError("");
    setSelectedSessionId(null);
    setPane("chat");
    focusInput();
  };

  /** Restore a whole history session (all its turns) as the current
      conversation; further sends keep appending to that session_id. */
  const restoreChat = (session: SessionGroup) => {
    setCurrentSessionId(session.sessionId);
    setRestored(true);
    setPushToMain(session.last.pushToMain);
    setConfirmRestore(false);
    setGrepBlocks([]);
    setPendingText("");
    setInput("");
    setInputError("");
    setPane("chat");
    focusInput();
  };
  const requestRestore = (session: SessionGroup) => {
    if (session.sessionId === currentSessionId) {
      setConfirmRestore(false);
      setPane("chat");
      return;
    }
    const hasCurrent =
      input.trim().length > 0 ||
      currentTurns.length > 0 ||
      grepBlocks.length > 0 ||
      pendingText.length > 0;
    if (!hasCurrent) {
      restoreChat(session);
    } else {
      setConfirmRestore(true);
    }
  };

  const turnSignature = currentTurns
    .map((r) => `${r.id}:${r.status}:${r.summary.length}`)
    .join("|");
  useEffect(() => {
    if (hidden || pane !== "chat") return;
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
    // Only when a turn is added / finishes / pending text changes —
    // background data merges must not yank the reading position.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hidden, pane, turnSignature, pendingText, grepBlocks.length]);

  // Autofocus only with a fine pointer: on phones it would pop the
  // keyboard over the conversation before the user asks to type.
  const focusInput = () => {
    if (window.matchMedia("(pointer: fine)").matches) {
      requestAnimationFrame(() => inputRef.current?.focus());
    }
  };

  useEffect(() => {
    if (hidden) return;
    if (pane === "chat") focusInput();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    document.addEventListener("keydown", onKey);
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.removeEventListener("keydown", onKey);
      document.body.style.overflow = prevOverflow;
    };
  }, [hidden, pane, onClose]);

  const userBubble = (text: string, time?: string) => (
    <div className="flex justify-end">
      <div className="max-w-[88%] rounded-lg rounded-br-sm bg-[var(--accent)] px-3.5 py-2.5 text-sm text-[var(--on-accent)] md:max-w-[85%]">
        <p className="whitespace-pre-wrap break-words">{text}</p>
        {time && <p className="mt-1 text-right text-[11px] opacity-75">{time}</p>}
      </div>
    </div>
  );
  const claudeBubble = (run: Run) => (
    <div className="flex justify-start">
      <div className="max-w-full rounded-lg rounded-bl-sm border border-[var(--border)] bg-[var(--surface)] px-3.5 py-2.5 md:max-w-[92%]">
        {run.status === "running" ? (
          <p className="flex items-center gap-2 text-sm text-[var(--dim)]">
            <span
              aria-hidden="true"
              className="inline-block h-2 w-2 animate-pulse rounded-full bg-[var(--warn)]"
            />
            Muse 执行中（{elapsedText(run.createdAtMs, nowTick)}，超 12 分钟自动超时），完成后回复会出现在这里…
          </p>
        ) : run.summary ? (
          <Markdown text={run.summary} resolvePath={resolvePath} onOpenPath={onOpenPath} />
        ) : (
          <p className="text-sm text-[var(--dim)]">（无回复内容）</p>
        )}
        <PushReceipt run={run} />
        <p className="mt-1.5 text-[11px] text-[var(--dim)]">
          Muse
          {run.finishedAt && ` · ${run.finishedAt}`}
          {run.status === "failed" && " · 执行失败"}
          {run.status === "cancelled" && " · 已停止"}
        </p>
      </div>
    </div>
  );
  const turnBubbles = (turns: Run[]) =>
    turns.map((r) => (
      <div key={r.id} className="space-y-2">
        {userBubble(askText(r.input, r.pushToMain), r.createdAt)}
        {claudeBubble(r)}
      </div>
    ));

  const headerBtn = (active: boolean) =>
    `flex shrink-0 items-center gap-1.5 rounded-md border px-2.5 py-2 text-sm transition-colors md:px-2.5 md:py-1 ${
      active
        ? "border-[var(--accent)] bg-[var(--accent)] font-medium text-[var(--on-accent)]"
        : "border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--surface-alt)]"
    }`;

  return (
    <div
      className={
        hidden
          ? "hidden"
          : "fixed inset-0 z-50 flex items-stretch justify-center bg-black/45 sm:items-center sm:p-4"
      }
      onClick={onClose}
      aria-hidden={hidden || undefined}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={`${cfg.label}对话`}
        className="flex h-dvh w-full max-w-2xl flex-col bg-[var(--bg)] shadow-xl sm:h-[80dvh] sm:rounded-lg sm:border sm:border-[var(--border)]"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="shrink-0 border-b border-[var(--border)] px-3 py-2">
          <div className="flex flex-wrap items-center gap-2">
              <Tip label={cfg.label} text={`${cfg.desc}\n${SESSION_TIP_TEXT}`} mobileNote="none" bare>
                <h2 className="font-serif-cn shrink-0 text-base font-semibold">{cfg.label}</h2>
              </Tip>
            <button type="button" onClick={newChat} aria-label="新建聊天" className={headerBtn(false)}>
              <IconPlus />
              <span className="sm:hidden">新建</span>
              <span className="hidden sm:inline">新建聊天</span>
            </button>
            <button
              type="button"
              onClick={() => {
                setConfirmRestore(false);
                setPane(pane === "chat" ? "history" : "chat");
              }}
              aria-label="历史记录"
              aria-pressed={pane !== "chat"}
              className={headerBtn(pane !== "chat")}
            >
              <IconHistory />
              <span className="sm:hidden">历史{sessions.length > 0 && `（${sessions.length}）`}</span>
              <span className="hidden sm:inline">历史记录{sessions.length > 0 && `（${sessions.length}）`}</span>
            </button>
            {pane === "chat" && currentTurns.length > 0 && (
              <span className="order-last basis-full text-xs text-[var(--dim)] md:order-none md:basis-auto">
                {restored ? "已恢复历史对话" : "当前对话"} · 共 {currentTurns.length} 轮
              </span>
            )}
            <button type="button" onClick={onClose} aria-label="关闭对话框" className={`${BTN_GHOST_SM} ml-auto shrink-0`}>
              关闭
            </button>
          </div>
        </div>

        {pane === "history" && (
          <div className="scroll-thin min-h-0 flex-1 overflow-y-auto px-3 py-2">
            {sessions.length === 0 ? (
              <p className="py-8 text-center text-sm text-[var(--dim)]">
                还没有历史会话，发送一条后会出现在这里。
              </p>
            ) : (
              <ul className={`divide-y divide-[var(--border)] ${CARD}`}>
                {sessions.map((session) => {
                  const title = askText(session.first.input);
                  const summaryTurn =
                    session.status === "failed" ? session.statusTurn : session.last;
                  const summary = summaryTurn.summary
                    ? plainSummary(summaryTurn.summary)
                    : session.status === "running"
                      ? "Muse 执行中…"
                      : "（无回复内容）";
                  return (
                    <li key={session.sessionId}>
                      <button
                        type="button"
                        onClick={() => {
                          setSelectedSessionId(session.sessionId);
                          setConfirmRestore(false);
                          setPane("historyDetail");
                        }}
                        aria-label={`查看会话：${title}（共 ${session.turns.length} 轮，${session.updatedAt}）`}
                        className="block w-full overflow-hidden rounded-md px-3 py-3 text-left transition-colors hover:bg-[var(--surface-alt)] md:max-h-[4.75rem] md:py-2"
                      >
                        <span className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                          <span className="min-w-0 flex-1 truncate text-sm font-medium">
                            {title}
                          </span>
                          <span
                            className={`${CHIP} shrink-0`}
                            style={{ background: "var(--surface-alt)", color: "var(--dim)" }}
                          >
                            共 {session.turns.length} 轮
                          </span>
                          <span className="basis-full text-xs text-[var(--dim)] sm:shrink-0 sm:basis-auto">
                            {session.updatedAt}
                          </span>
                        </span>
                        <span
                          className="mt-0.5 text-xs leading-relaxed text-[var(--dim)]"
                          style={{
                            display: "-webkit-box",
                            WebkitLineClamp: 2,
                            WebkitBoxOrient: "vertical",
                            overflow: "hidden",
                          }}
                        >
                          {summary}
                        </span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        )}

        {pane === "historyDetail" && selectedSession && (
          <>
            <div className="flex shrink-0 items-center gap-2 px-3 pt-2">
              <button
                type="button"
                onClick={() => setPane("history")}
                aria-label="返回历史记录列表"
                className={`flex items-center gap-1.5 ${BTN_GHOST_SM}`}
              >
                <IconBack />
                历史记录
              </button>
              <span className="min-w-0 break-words text-xs text-[var(--dim)]">
                {askText(selectedSession.first.input)} · 共 {selectedSession.turns.length} 轮
              </span>
            </div>
            <div className="scroll-thin min-h-0 flex-1 space-y-4 overflow-y-auto px-3 py-3">
              {turnBubbles(selectedSession.turns)}
            </div>
          </>
        )}

        {pane === "chat" && (
          <div
            ref={scrollRef}
            className="scroll-thin min-h-0 flex-1 overflow-y-auto px-3 py-3"
          >
            {currentTurns.length === 0 && !pendingText && grepBlocks.length === 0 && (
              <p className="py-6 text-center text-sm text-[var(--dim)]">
                {cfg.needsInput
                  ? "在下方输入后发送。"
                  : cfg.optionalInput
                    ? "可填写补充要求，或直接点「立即执行」唤醒 Muse。"
                    : "点下方「立即执行」唤醒 Muse。"}
              </p>
            )}
            <div className="space-y-4">
              {turnBubbles(currentTurns)}

              {grepBlocks.map((g, gi) => (
                <div key={gi} className="flex justify-start">
                  <div className="w-full rounded-lg rounded-bl-sm border border-[var(--border)] bg-[var(--surface)] px-3.5 py-2.5 text-sm md:max-w-[92%]">
                    <p className="font-medium">
                      即时检索「{g.keyword}」
                      {g.error ? "" : `：共 ${g.total} 处命中`}
                      {g.total > g.hits.length && `（显示前 ${g.hits.length} 处）`}
                    </p>
                    {g.error ? (
                      <p className="mt-1 text-[var(--accent)]">{g.error}</p>
                    ) : g.total === 0 ? (
                      <p className="mt-1 text-[var(--dim)]">没有命中。</p>
                    ) : (
                      <ul className="scroll-thin mt-2 max-h-56 divide-y divide-[var(--border)] overflow-y-auto pr-1">
                        {g.hits.map((h, i) => (
                          <li key={`${h.path}-${h.line}-${i}`} className="py-2 first:pt-0 last:pb-0">
                            <button
                              type="button"
                              onClick={() => onOpenPath(h.path)}
                              aria-label={`打开 ${h.path} 第 ${h.line} 行`}
                              className="font-path inline-flex min-h-11 items-center break-all rounded py-1 text-left text-[13px] text-[var(--accent)] underline decoration-dotted underline-offset-2 md:min-h-0 md:py-0"
                            >
                              {h.path}:{h.line}
                            </button>
                            <p className="mt-0.5 break-words text-[var(--dim)]">{h.snippet}</p>
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                </div>
              ))}

              {pendingText && (
                <div className="flex justify-end">
                  <div className="max-w-[88%] rounded-lg rounded-br-sm bg-[var(--accent)] px-3.5 py-2.5 text-sm text-[var(--on-accent)] opacity-70 md:max-w-[85%]">
                    <p className="whitespace-pre-wrap break-words">{pendingText}</p>
                    <p className="mt-1 text-right text-[11px]">发送中…</p>
                  </div>
                </div>
              )}
            </div>
          </div>
        )}

        <div className="pb-safe shrink-0 border-t border-[var(--border)] px-3 pt-2">
          {pane !== "chat" ? (
            confirmRestore && pane === "historyDetail" && selectedSession ? (
              <div className="flex flex-wrap items-center gap-2 pb-2" role="alertdialog" aria-label="确认恢复当前对话">
                <p className="min-w-0 flex-1 text-sm">
                  当前对话将被这段历史会话（共 {selectedSession.turns.length}{" "}
                  轮）替换，未发送的输入不会保留（历史记录仍可查看）。确认恢复？
                </p>
                <button
                  type="button"
                  onClick={() => restoreChat(selectedSession)}
                  className={`${BTN_PRIMARY} flex-1 sm:flex-none`}
                >
                  确认恢复
                </button>
                <button
                  type="button"
                  onClick={() => setConfirmRestore(false)}
                  className={`${BTN_GHOST} flex-1 sm:flex-none`}
                >
                  取消
                </button>
              </div>
            ) : (
              <div className="flex flex-wrap items-center justify-end gap-2 pb-2">
                <button
                  type="button"
                  onClick={() => {
                    setConfirmRestore(false);
                    setPane("chat");
                  }}
                  className={`${BTN_GHOST} flex-1 sm:flex-none`}
                >
                  返回对话
                </button>
                {pane === "historyDetail" && selectedSession && (
                  <button
                    type="button"
                    onClick={() => requestRestore(selectedSession)}
                    aria-label="恢复当前对话"
                    className={`${BTN_PRIMARY} flex-1 sm:flex-none`}
                  >
                    恢复当前对话
                  </button>
                )}
              </div>
            )
          ) : (
            <>
              {inputError && (
                <p role="alert" className="mb-2 text-sm text-[var(--accent)]">
                  {inputError}
                </p>
              )}
              <Tip
                label="结论推送到主聊天"
                text="勾选后，任务完成时结论会排队，由主代理自动推送到主聊天并回写回执：结论摘要只作开头，全部待决项原文（编号、冲突/过时内容、文件行号、每个选项）完整带上，你在主聊天看完直接回复编号（如「1A 2B」）即可决策，无需回空间查看；任务本身没有发送工具、推不了，所以走主代理通道：结论入队后待推送镜像（只含条数、id、setAt fencing 时间戳与 updatedAt 落盘时间戳）写入入写队列统一落盘（你在空间里时离开空间落盘、不在空间时立即落盘），每分钟纯脚本静默检查镜像（空静默零 AI），有待推送约 1 分钟内唤醒主代理推送（待推送检查仅靠这个每分钟脚本钩子，无 AI 定时检查兜底）；空间如实显示待推送/已推送/推送失败，失败会保留队列自动重试，全程无需你操作。空间里仍保留完整结构化回复与历史。勾选状态按会话保持，新建聊天默认不勾。"
                mobileNote="none"
                bare
              >
                <label className="flex min-h-11 w-fit cursor-pointer items-center gap-2 py-1 pr-2 text-sm md:min-h-0">
                  <input
                    type="checkbox"
                    aria-label="结论推送到主聊天"
                    checked={pushToMain}
                    onChange={(e) => setPushToMain(e.target.checked)}
                    className="h-5 w-5 accent-[var(--accent)] md:h-4 md:w-4"
                  />
                  结论推送到主聊天
                </label>
              </Tip>
              {cfg.needsInput ? (
                <div className="flex items-end gap-2 pb-2">
                  <textarea
                    ref={inputRef}
                    aria-label={kind === "modify" ? "修改要求" : "检索关键词"}
                    {...FIELDS.wakeMuse.input}
                    value={input}
                    onChange={(e) => setInput(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" && !e.shiftKey) {
                        e.preventDefault();
                        if (!wake.isPending) send();
                      }
                    }}
                    placeholder={cfg.placeholder}
                    rows={2}
                    className="min-w-0 flex-1 resize-none rounded-md border border-[var(--border)] bg-[var(--surface)] px-3 py-2.5 text-base md:py-2 md:text-sm"
                  />
                  <button
                    type="button"
                    disabled={wake.isPending}
                    onClick={send}
                    className={`shrink-0 px-5 py-3 md:py-2.5 ${BTN_PRIMARY}`}
                  >
                    {wake.isPending ? "发送中…" : "发送"}
                  </button>
                </div>
              ) : cfg.optionalInput ? (
                <div className="flex items-end gap-2 pb-2">
                  <textarea
                    ref={inputRef}
                    aria-label={`${cfg.label}补充要求（可选）`}
                    {...FIELDS.wakeMuse.input}
                    value={input}
                    onChange={(e) => setInput(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" && !e.shiftKey) {
                        e.preventDefault();
                        if (!wake.isPending) send();
                      }
                    }}
                    placeholder={cfg.placeholder}
                    rows={2}
                    className="min-w-0 flex-1 resize-none rounded-md border border-[var(--border)] bg-[var(--surface)] px-3 py-2.5 text-base md:py-2 md:text-sm"
                  />
                  <button
                    type="button"
                    disabled={wake.isPending}
                    onClick={send}
                    className={`shrink-0 px-5 py-3 md:py-2.5 ${BTN_PRIMARY}`}
                  >
                    {wake.isPending ? "发送中…" : "立即执行"}
                  </button>
                </div>
              ) : (
                <div className="flex items-center justify-end gap-2 pb-2">
                  {anyRunning && (
                    <>
                      <p className="flex-1 text-sm text-[var(--dim)]">
                        已有任务执行中（{elapsedText(currentTurns.find((r) => r.status === "running")?.createdAtMs ?? Date.now(), nowTick)}）…
                      </p>
                      <button
                        type="button"
                        disabled={stopCurrent.isPending}
                        onClick={() => stopCurrent.mutate()}
                        aria-label="停止当前会话执行中的任务"
                        className="shrink-0 rounded-md border border-[var(--accent)] px-4 py-3 text-sm font-medium text-[var(--accent)] transition-colors hover:bg-[var(--surface-alt)] md:py-2.5"
                      >
                        {stopCurrent.isPending ? "停止中…" : "停止"}
                      </button>
                    </>
                  )}
                  <button
                    type="button"
                    disabled={wake.isPending}
                    onClick={send}
                    className={`shrink-0 px-5 py-3 md:py-2.5 ${BTN_PRIMARY}`}
                  >
                    {wake.isPending ? "发送中…" : "立即执行"}
                  </button>
                </div>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
