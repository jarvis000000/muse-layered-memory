// panels/AboutPanel.tsx — moved verbatim from App.tsx (move-only refactor, stage 4).
import { useEffect, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../api";
import { newPraisePollState, praisePollInterval, praisePollObserve, praisePollReset } from "../praisePoll";
import { Tip } from "../components/Tip";
import { BTN_GHOST, BTN_PRIMARY, CARD, CHIP } from "../lib/constants";
import { fmtShanghaiTime } from "../lib/format";
import { useScrollRestore } from "../lib/hooks";
import { backgroundRefreshOverview, patchWriteQueue } from "../lib/overviewSync";
import { type About } from "../types";

export function AboutPanel({
  initialScroll,
  onScrollChange,
}: {
  initialScroll: number;
  onScrollChange: (y: number) => void;
}) {
  const { scrollRef, handleScroll } = useScrollRestore(initialScroll, onScrollChange);
  const queryClient = useQueryClient();
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const query = useQuery({
    queryKey: ["about"],
    queryFn: () => api.getAbout({}),
    refetchOnMount: "always",
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    refetchInterval: (q) =>
      q.state.data?.status === "checking" ? 6000 : false,
  });
  const about: About | undefined = query.data;

  // 记忆证据卡片开关：app_state 持久化（默认开=汇报附导航卡片），变更经
  // 写队列同步到本机 ~/workspace/memory-tools/evidence-card.json；
  // writeQueue 状态随返回原地更新，待落盘/失败在顶部队列状态可见。
  const evidenceQuery = useQuery({
    queryKey: ["evidence-card-setting"],
    queryFn: () => api.getEvidenceCardSetting({}),
    refetchOnMount: "always",
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    refetchInterval: (q) =>
      q.state.data?.pendingStatus === "pending" ||
      q.state.data?.pendingStatus === "flushing"
        ? 6000
        : false,
  });
  const evidenceEnabled =
    evidenceQuery.data?.desiredEnabled ?? evidenceQuery.data?.enabled ?? true;
  const evidenceStatus = evidenceQuery.data?.pendingStatus ?? "";
  // Corrupt desired state (ok=false + unconfirmed + error) is
  // repairable by an explicit toggle/retry; only a genuine read
  // failure / non-owner response is unknown-and-disabled.
  const evidenceUnknown =
    evidenceQuery.isError ||
    (evidenceQuery.data?.ok === false &&
      evidenceQuery.data?.pendingStatus !== "unconfirmed");
  const evidenceChip = evidenceQuery.isPending
    ? "正在读取…"
    : evidenceUnknown
      ? "读取失败，状态未知"
      : evidenceStatus === "pending" || evidenceStatus === "flushing"
        ? `期望：${evidenceEnabled ? "开" : "关"}（待落盘，落盘后生效）`
        : evidenceStatus === "failed"
          ? `期望：${evidenceEnabled ? "开" : "关"}（落盘失败，未生效）`
          : evidenceStatus === "enqueue-failed"
            ? `期望：${evidenceEnabled ? "开" : "关"}（入队失败，未生效）`
            : evidenceStatus === "unconfirmed"
              ? `期望：${evidenceEnabled ? "开" : "关"}（未确认是否生效）`
              : `期望：${evidenceEnabled ? "开（附导航卡片）" : "关（一行简版）"}（已生效）`;
  const evidenceRetryable =
    !evidenceUnknown &&
    (evidenceStatus === "failed" ||
      evidenceStatus === "enqueue-failed" ||
      evidenceStatus === "unconfirmed");
  const evidenceToggle = useMutation({
    mutationFn: (enabled: boolean) => api.setEvidenceCardSetting({ enabled }),
    onSuccess: (r) => {
      queryClient.setQueryData(["evidence-card-setting"], r);
      patchWriteQueue(queryClient, r.writeQueue);
      setError(r.ok ? "" : r.error || "证据卡片开关同步失败。");
      setNotice(
        r.ok
          ? r.pendingStatus === "pending" || r.pendingStatus === "flushing"
            ? `记忆证据卡片期望：${r.desiredEnabled ? "开" : "关"}（待落盘，落盘后生效），同步到本机 evidence-card.json 已入写队列，离开空间时统一落盘。`
            : r.pendingFlush
              ? `记忆证据卡片期望：${r.desiredEnabled ? "开" : "关"}（${r.pendingStatus === "failed" ? "落盘失败" : r.pendingStatus === "enqueue-failed" ? "入队失败" : "未确认是否生效"}，未生效），可点「重试同步」。`
              : `记忆证据卡片期望：${r.desiredEnabled ? "开（附导航卡片）" : "关（一行简版证据）"}，已生效。`
          : "",
      );
    },
    onError: (e) =>
      setError(e instanceof Error ? e.message : "证据卡片开关设置失败，请重试。"),
  });

  // 夸奖记忆开关：app_state 持久化（默认关=不记录夸奖），变更经写队列
  // 同步到本机 ~/workspace/memory-tools/praise-memory.json；开启后用户
  // 明确夸奖时记录被夸内容。writeQueue 状态随返回原地更新。
  // Poll cap is per pending cycle (5 min, praisePoll.ts): the
  // baseline resets when a new pending cycle starts — including
  // a retry click after sitting in failed past the cap, where
  // enabled does not change — and on every toggle/retry mutate.
  const praisePoll = useRef(newPraisePollState());
  const praiseQuery = useQuery({
    queryKey: ["praise-memory-setting"],
    queryFn: () => api.getPraiseMemorySetting({}),
    refetchOnMount: "always",
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    // Poll only while the desired op is actively landing
    // (pending/flushing), capped so a stranded op cannot poll
    // forever; failed/enqueue-failed/unconfirmed wait for the
    // owner's retry instead of spinning every 6s.
    refetchInterval: (q) =>
      praisePollInterval(
        praisePoll.current,
        q.state.data?.pendingStatus,
        Date.now(),
      ),
  });
  // Desired state only: until the praise op lands in the home file
  // the old file governs, so the UI never shows a bare 当前：开/关.
  const praiseEnabled =
    praiseQuery.data?.desiredEnabled ?? praiseQuery.data?.enabled ?? false;
  useEffect(() => {
    praisePollObserve(
      praisePoll.current,
      praiseQuery.data?.pendingStatus ?? "",
      praiseEnabled,
      Date.now(),
    );
  }, [praiseQuery.data?.pendingStatus, praiseQuery.dataUpdatedAt, praiseEnabled]);
  const praiseStatus = praiseQuery.data?.pendingStatus ?? "";
  // Read failure / ok=false: state is unknown, never 已生效.
  const praiseUnknown =
    praiseQuery.isError ||
    (praiseQuery.data?.ok === false &&
      praiseQuery.data?.pendingStatus !== "unconfirmed");
  const praiseChip = praiseQuery.isPending
    ? "正在读取…"
    : praiseUnknown
      ? "读取失败，状态未知"
      : praiseStatus === "pending" || praiseStatus === "flushing"
        ? `期望：${praiseEnabled ? "开" : "关"}（待落盘，落盘后生效）`
        : praiseStatus === "failed"
          ? `期望：${praiseEnabled ? "开" : "关"}（落盘失败，未生效）`
          : praiseStatus === "enqueue-failed"
            ? `期望：${praiseEnabled ? "开" : "关"}（入队失败，未生效）`
            : praiseStatus === "unconfirmed"
              ? `期望：${praiseEnabled ? "开" : "关"}（未确认是否生效）`
              : `期望：${praiseEnabled ? "开" : "关"}（已生效）`;
  const praiseRetryable =
    !praiseUnknown &&
    (praiseStatus === "failed" ||
      praiseStatus === "enqueue-failed" ||
      praiseStatus === "unconfirmed");
  const praiseToggle = useMutation({
    mutationFn: (enabled: boolean) => api.setPraiseMemorySetting({ enabled }),
    // Toggle AND retry (same enabled) both start a fresh pending
    // cycle: reset the poll cap before the result lands.
    onMutate: () => praisePollReset(praisePoll.current, Date.now()),
    onSuccess: (r) => {
      queryClient.setQueryData(["praise-memory-setting"], r);
      patchWriteQueue(queryClient, r.writeQueue);
      setError(r.ok ? "" : r.error || "夸奖记忆开关同步失败。");
      setNotice(
        r.ok
          ? r.pendingStatus === "pending" || r.pendingStatus === "flushing"
            ? `夸奖记忆期望：${r.desiredEnabled ? "开" : "关"}（待落盘，落盘后生效），同步到本机 praise-memory.json 已入写队列，离开空间时统一落盘。`
            : r.pendingFlush
              ? `夸奖记忆期望：${r.desiredEnabled ? "开" : "关"}（${r.pendingStatus === "failed" ? "落盘失败" : r.pendingStatus === "enqueue-failed" ? "入队失败" : "未确认是否生效"}，未生效），可点「重试同步」。`
              : `夸奖记忆期望：${r.desiredEnabled ? "开（明确夸奖时记录被夸内容）" : "关（不记录夸奖）"}，已生效。`
          : "",
      );
    },
    onError: (e) =>
      setError(e instanceof Error ? e.message : "夸奖记忆开关设置失败，请重试。"),
  });

  const applyAbout = (next: About) => {
    queryClient.setQueryData(["about"], next);
    // Surface the new wake run in 任务记录 without reloading the page.
    backgroundRefreshOverview(queryClient, true);
  };
  const check = useMutation({
    mutationFn: () => api.checkUpdate({}),
    onSuccess: (r) => {
      applyAbout(r.about);
      setError(r.ok ? "" : r.error || "检查更新失败。");
      setNotice(
        r.alreadyRunning
          ? r.status
          : r.ok
            ? "已唤醒 Muse 检查更新（只比对本地与远端是否不同），结果回写后这里自动更新；只检查，不会拉取。"
            : "",
      );
    },
    onError: (e) => setError(e instanceof Error ? e.message : "检查更新失败，请重试。"),
  });
  const maintainer = about?.mode === "maintainer";
  const inconclusive = about?.status === "inconclusive";
  const hasUpdate =
    about?.updateAvailable === true || about?.status === "update-available";
  const busy = check.isPending || about?.status === "checking";
  // 有更新时预取更新提示词全文，复制按钮点击时同步写剪贴板
  // （不经待推送队列、不自动派发，用户自己去主聊天粘贴发送）。
  const promptQuery = useQuery({
    queryKey: [
      "update-prompt",
      about?.localVersion ?? "",
      about?.remoteVersion ?? "",
    ],
    queryFn: () => api.getUpdatePrompt({}),
    enabled: hasUpdate,
    refetchOnMount: "always",
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    retry: false,
  });
  const updatePrompt = promptQuery.data?.ok ? promptQuery.data.prompt : "";
  const copyUpdatePrompt = () => {
    if (!updatePrompt) {
      setError(
        promptQuery.data?.error ||
          "更新提示词还没准备好，稍等片刻再点复制；或先点「检查更新」确认状态。",
      );
      return;
    }
    void navigator.clipboard
      ?.writeText(updatePrompt)
      .then(() => {
        setError("");
        setNotice(
          "更新提示词已复制：去主聊天粘贴发送即可。Muse 会先展示变更清单等你确认，确认后才备份并更新，空间不会自动派发。",
        );
      })
      .catch(() =>
        setError("复制失败，请展开下方「查看更新提示词全文」长按/选中手动复制，再粘贴到主聊天。"),
      );
  };

  return (
    <section aria-label="关于" className="mt-2 flex min-h-0 flex-1 flex-col md:mt-0">
      <div className="flex shrink-0 flex-wrap items-baseline gap-x-2 gap-y-1">
        <Tip
          label="关于说明"
          text="本空间由记忆方案 muse-layered-memory 部署。更新只比对本地与远端是否不同：有本地克隆比 HEAD、无克隆（普通默认）比版本戳 ~/workspace/memory-tools/scheme-version.json 的 commit；不同即有更新。有更新时点「复制更新提示词」，再去主聊天粘贴发送：Muse 会先展示变更清单等你确认，确认后才备份、拉取/合并增量部署（保留本地改动、不动记忆数据）、部署后验证汇报并更新版本戳。空间不自动派发更新、空间内不拉取。无网络/查不到远端如实显示无法判定。"
        >
          <h2 className="font-serif-cn text-base font-semibold">关于</h2>
        </Tip>
        <span className="nav-wrap-text text-xs text-[var(--dim)]" role="status">
          {about ? about.statusText : "正在读取版本状态…"}
        </span>
      </div>
      <div
        ref={scrollRef}
        onScroll={handleScroll}
        aria-label="关于滚动区"
        className="scroll-thin mt-2 min-h-16 flex-1 overflow-y-auto pb-1 pr-1"
      >
        <div className={`${CARD} px-3 py-3`}>
          {query.isPending || !about ? (
            <p className="text-sm text-[var(--dim)]">正在读取关于信息…</p>
          ) : (
            <>
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-serif-cn text-base font-semibold">{about.repo}</span>
                <span
                  className={CHIP}
                  style={{
                    background: "var(--surface-alt)",
                    color:
                      about.status === "up-to-date"
                        ? "var(--ok)"
                        : about.status === "update-available" ||
                            about.status === "failed"
                          ? "var(--accent)"
                          : "var(--warn)",
                  }}
                >
                  {about.statusText}
                </span>
                <span
                  className={CHIP}
                  style={{ background: "var(--surface-alt)", color: "var(--dim)" }}
                >
                  {maintainer ? "维护者模式（本地克隆）" : "普通模式（版本戳）"}
                </span>
              </div>
              <dl className="mt-2 space-y-1.5 text-sm">
                {maintainer ? (
                  <>
                    <div>
                      <dt className="inline text-[var(--dim)]">本地克隆：</dt>
                      <dd className="font-path inline break-all text-[13px]">{about.clonePath}</dd>
                    </div>
                    <div>
                      <dt className="inline text-[var(--dim)]">本地版本：</dt>
                      <dd className="font-path inline text-[13px]">
                        {about.localVersion || "未知（尚未检查）"}
                      </dd>
                    </div>
                  </>
                ) : (
                  <>
                    <div>
                      <dt className="inline text-[var(--dim)]">当前版本：</dt>
                      <dd className="inline">
                        {about.schemeCommit || about.localVersion
                          ? `${about.schemeCommit || about.localVersion}${about.schemeDeployedAt ? ` · 部署于 ${about.schemeDeployedAt}` : ""}${about.schemeSource ? ` · 来源 ${about.schemeSource}` : ""}`
                          : "未知（无版本戳，检查更新后显示；主聊天更新将部署远端并建立版本戳）"}
                      </dd>
                    </div>
                    <div>
                      <dt className="inline text-[var(--dim)]">版本戳：</dt>
                      <dd className="font-path inline break-all text-[13px]">{about.schemeVersionFile}</dd>
                    </div>
                  </>
                )}
                <div>
                  <dt className="inline text-[var(--dim)]">远端版本：</dt>
                  <dd className="font-path inline text-[13px]">
                    {about.remoteVersion || "未知（尚未检查或远端不可达）"}
                  </dd>
                </div>
                <div>
                  <dt className="inline text-[var(--dim)]">上次检查：</dt>
                  <dd className="inline">{about.lastCheckedAt || "暂无记录"}</dd>
                </div>
                {maintainer && (
                  <div>
                    <dt className="inline text-[var(--dim)]">检查脚本：</dt>
                    <dd className="font-path inline break-all text-[13px]">{about.checkScript}</dd>
                  </div>
                )}
                <div>
                  <dt className="inline text-[var(--dim)]">每日更新检查钩子：</dt>
                  <dd className="inline">
                    {about.hookEnabled === null
                      ? "状态未知（同步快照后显示）"
                      : about.hookEnabled
                        ? "启用中"
                        : "已停用"}
                    {about.hookLastFormalAt &&
                      ` · 上次正式检查 ${fmtShanghaiTime(about.hookLastFormalAt)}`}
                    {about.hookLastFormalResult && ` · ${about.hookLastFormalResult}`}
                    {about.hookNextFormalAt &&
                      ` · 下次预计 ${fmtShanghaiTime(about.hookNextFormalAt)}`}
                    （启停与触发记录见「定时任务」）
                  </dd>
                </div>
                {about.message && (
                  <div>
                    <dt className="inline text-[var(--dim)]">说明：</dt>
                    <dd className="inline">{about.message}</dd>
                  </div>
                )}
              </dl>
              {hasUpdate && (
                <div
                  role="alert"
                  className="mt-3 rounded-md border border-[var(--border)] bg-[var(--surface-alt)] px-3 py-2 text-sm"
                >
                  <p className="font-medium">有更新</p>
                  <p className="mt-1 leading-relaxed">
                    本地版本{" "}
                    <span className="font-path text-[13px]">{about.localVersion || "未知"}</span>
                    {" · "}远端版本{" "}
                    <span className="font-path text-[13px]">{about.remoteVersion || "未知"}</span>
                    。点下方「复制更新提示词」，去主聊天粘贴发送即可更新：
                    Muse 会先展示变更清单等你确认，确认后才备份、拉取新内容、
                    保留本地改动、增量部署且不动记忆数据，部署后验证汇报。
                    空间不会自动派发更新。
                  </p>
                </div>
              )}
              {inconclusive && (
                <p className="mt-3 rounded-md border border-[var(--border)] bg-[var(--surface-alt)] px-3 py-2 text-sm leading-relaxed">
                  上次检查无法判定（无网络或远端不可达）：「复制更新提示词」已禁用，不能带病操作；方案本体功能不受影响。联网后点「检查更新」重试判定。
                </p>
              )}
              <div className="mt-3 flex flex-wrap gap-1.5">
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => check.mutate()}
                  aria-label="检查更新"
                  className={`${BTN_PRIMARY} flex-1 sm:flex-none disabled:opacity-50`}
                >
                  {about.status === "checking" || check.isPending ? "检查中…" : "检查更新"}
                </button>
                <button
                  type="button"
                  disabled={busy || inconclusive || !hasUpdate || promptQuery.isPending}
                  onClick={copyUpdatePrompt}
                  aria-label="复制更新提示词"
                  className={`${BTN_GHOST} flex-1 sm:flex-none disabled:opacity-50`}
                >
                  {hasUpdate && promptQuery.isPending
                    ? "提示词准备中…"
                    : "复制更新提示词"}
                </button>
              </div>
              <p className="mt-2 text-xs leading-relaxed text-[var(--dim)]">
                检查只比对本地与远端是否不同；有更新时点「复制更新提示词」，去主聊天粘贴发送——空间不自动派发更新到主聊天执行。提示词要求 Muse
                先展示变更清单等你确认，确认后才备份本地改动、拉取/合并与增量部署（保证本地修改不变、不覆盖记忆数据），部署后跑测试验证汇报、验证通过才更新版本戳。检查结果同步记录在「任务记录」。
              </p>
              {hasUpdate && updatePrompt && (
                <details className="mt-2 rounded-md border border-[var(--border)] bg-[var(--surface-alt)] px-3 py-2">
                  <summary className="cursor-pointer text-sm font-medium">
                    查看更新提示词全文（复制失败时手动复制）
                  </summary>
                  <pre className="mt-2 max-h-48 overflow-y-auto whitespace-pre-wrap break-words text-xs leading-relaxed">
                    {updatePrompt}
                  </pre>
                </details>
              )}
              {hasUpdate && promptQuery.data && !promptQuery.data.ok && (
                <p role="alert" className="mt-2 text-sm text-[var(--accent)]">
                  {promptQuery.data.error}
                </p>
              )}
              {hasUpdate && promptQuery.isError && (
                <p role="alert" className="mt-2 text-sm text-[var(--accent)]">
                  更新提示词读取失败，请稍后重试或重新打开「关于」。
                </p>
              )}
            </>
          )}
        </div>
        <div className={`${CARD} mt-2 px-3 py-3`}>
          <div className="flex flex-wrap items-center gap-2">
            <Tip
              label="记忆证据卡片开关说明"
              text="开启（默认）时记忆写改删汇报附一张原生导航卡片，点开直达本对话证据流水文件（~/memory/evidence-<对话>.md，最新证据置顶）；关闭时只给一行简版证据。开关在空间内立即生效并持久保存，同时经写队列同步到本机 ~/workspace/memory-tools/evidence-card.json（离开空间时统一落盘，顶部显示待落盘/落盘失败项数，失败保留重试）。"
            >
              <h3 className="font-serif-cn text-base font-semibold">记忆证据卡片</h3>
            </Tip>
            <span
              className={CHIP}
              role="status"
              style={{
                background: "var(--surface-alt)",
                color: evidenceEnabled ? "var(--ok)" : "var(--dim)",
              }}
            >
              {evidenceChip}
            </span>
            <button
              type="button"
              role="switch"
              aria-checked={evidenceEnabled}
              aria-label="记忆证据卡片开关"
              disabled={
                evidenceQuery.isPending ||
                evidenceToggle.isPending ||
                evidenceUnknown
              }
              onClick={() => evidenceToggle.mutate(!evidenceEnabled)}
              className={`${BTN_GHOST} ml-auto disabled:opacity-50`}
            >
              {evidenceToggle.isPending
                ? "保存中…"
                : evidenceEnabled
                  ? "关闭（一行简版）"
                  : "开启（附导航卡片）"}
            </button>
            {evidenceRetryable && (
              <button
                type="button"
                className={`${BTN_GHOST} disabled:opacity-50`}
                disabled={evidenceToggle.isPending}
                onClick={() => evidenceToggle.mutate(evidenceEnabled)}
              >
                重试同步
              </button>
            )}
            {(evidenceStatus === "pending" ||
              evidenceStatus === "flushing") && (
              <button
                type="button"
                className={`${BTN_GHOST} disabled:opacity-50`}
                disabled={evidenceQuery.isFetching}
                onClick={() => void evidenceQuery.refetch()}
              >
                刷新状态
              </button>
            )}
            {evidenceUnknown && !evidenceQuery.isPending && (
              <button
                type="button"
                className={`${BTN_GHOST} disabled:opacity-50`}
                disabled={evidenceQuery.isFetching}
                onClick={() => void evidenceQuery.refetch()}
              >
                重新读取
              </button>
            )}
          </div>
          <p className="mt-2 text-xs leading-relaxed text-[var(--dim)]">
            默认开启。变更同步到本机 ~/workspace/memory-tools/evidence-card.json，走写队列统一落盘；待落盘/落盘失败见顶部队列状态，失败会保留重试。
          </p>
          {(evidenceQuery.data?.error || evidenceQuery.isError) && (
            <p role="alert" className="mt-2 text-sm text-[var(--accent)]">
              {evidenceQuery.data?.error || "证据卡片开关读取失败，请重试。"}
            </p>
          )}
        </div>
        <div className={`${CARD} mt-2 px-3 py-3`}>
          <div className="flex flex-wrap items-center gap-2">
            <Tip
              label="夸奖记忆开关说明"
              text="开启后，你明确夸奖时 Muse 会把被夸的内容记录进记忆（夸了什么、哪件事做得好），以后照着这个标准做事；关闭时不记录夸奖。默认关闭。开关先在空间内保存，经写队列落盘到本机 ~/workspace/memory-tools/praise-memory.json 后才对 Muse 生效（离开空间时统一落盘，顶部显示待落盘/落盘失败项数，失败保留重试）。"
            >
              <h3 className="font-serif-cn text-base font-semibold">夸奖记忆</h3>
            </Tip>
            <span
              className={CHIP}
              role="status"
              style={{
                background: "var(--surface-alt)",
                color: praiseEnabled ? "var(--ok)" : "var(--dim)",
              }}
            >
              {praiseChip}
            </span>
            <button
              type="button"
              role="switch"
              aria-checked={praiseEnabled}
              aria-label="夸奖记忆开关"
              disabled={praiseQuery.isPending || praiseToggle.isPending || praiseUnknown}
              onClick={() => praiseToggle.mutate(!praiseEnabled)}
              className={`${BTN_GHOST} ml-auto disabled:opacity-50`}
            >
              {praiseToggle.isPending
                ? "保存中…"
                : praiseEnabled
                  ? "关闭（不记录）"
                  : "开启（记录被夸内容）"}
            </button>
            {praiseRetryable && (
              <button
                type="button"
                className={`${BTN_GHOST} disabled:opacity-50`}
                disabled={praiseToggle.isPending}
                onClick={() => praiseToggle.mutate(praiseEnabled)}
              >
                重试同步
              </button>
            )}
            {(praiseStatus === "pending" || praiseStatus === "flushing") && (
              <button
                type="button"
                className={`${BTN_GHOST} disabled:opacity-50`}
                disabled={praiseQuery.isFetching}
                onClick={() => {
                  praisePollReset(praisePoll.current, Date.now());
                  void praiseQuery.refetch();
                }}
              >
                刷新状态
              </button>
            )}
            {praiseUnknown && !praiseQuery.isPending && (
              <button
                type="button"
                className={`${BTN_GHOST} disabled:opacity-50`}
                disabled={praiseQuery.isFetching}
                onClick={() => void praiseQuery.refetch()}
              >
                重新读取
              </button>
            )}
          </div>
          <p className="mt-2 text-xs leading-relaxed text-[var(--dim)]">
            默认关闭。开启后明确夸奖时记录被夸内容；变更同步到本机 ~/workspace/memory-tools/praise-memory.json，走写队列统一落盘；待落盘/落盘失败见顶部队列状态，失败会保留重试。
          </p>
          {(praiseQuery.data?.error || praiseQuery.isError) && (
            <p role="alert" className="mt-2 text-sm text-[var(--accent)]">
              {praiseQuery.data?.error || "夸奖记忆开关读取失败，请重试。"}
            </p>
          )}
        </div>
        {notice && (
          <p role="status" className="mt-2 rounded-md bg-[var(--surface-alt)] px-3 py-1.5 text-sm">
            {notice}
          </p>
        )}
        {(error || about?.error) && (
          <p role="alert" className="mt-2 rounded-md bg-[var(--surface-alt)] px-3 py-1.5 text-sm text-[var(--accent)]">
            {error || about?.error}
          </p>
        )}
      </div>
    </section>
  );
}
