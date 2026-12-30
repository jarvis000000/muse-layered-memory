// panels/nav.tsx — moved verbatim from App.tsx (move-only refactor, stage 4).
import { useEffect, useMemo } from "react";
import { BUILTIN_TIP_TEXT, OWN_TIP_TEXT, Tip } from "../components/Tip";
import { IconChevron } from "../components/icons";
import { ABOUT, ALL, BACKUPS, BTN_GHOST_SM, HOOKS, INVENTORY, isScriptGroup, RESTRICT, RUNS, splitCategoryGroups, WHITELIST } from "../lib/constants";
import { fmtSize } from "../lib/format";
import { groupSessions } from "../lib/sessions";
import { type Overview, type TreeOpenState, type TreeRootId } from "../types";

/* ---------------- 左侧分类导航 ----------------
   ① 全部文件卡：树状结构，两个根节点「方案内置」（上）与「我的
   记忆」（下）各自可收起/展开、默认展开，子节点是缩进带引导线的
   分类；分类列表在卡内滚动（限高约侧栏可用高度一半以内，取
   min(40dvh, 18rem)），侧栏整体不滚动。② 方案内置管理入口（脚本
   与守卫/定时任务/任务记录/记忆备份/盘点范围）是滚动区之外的独立
   卡片，始终完整可见、不被分类列表挤出。
   ③ 全部导航文本（分类名/根节点/管理卡标题与说明/计数行）过长时
   自动换行（overflow-wrap:anywhere，英文长词与路径也断行），不用
   省略号截断；容器 overflow-x-hidden，绝不出现横向滚动条；计数
   徽标 shrink-0 不被挤压，换行后行高自适应。手机分类抽屉同口径。 */

export function CategoryNav({
  data,
  category,
  onSelect,
  treeOpen,
  onToggleTreeRoot,
}: {
  data: Overview;
  category: string;
  onSelect: (c: string) => void;
  treeOpen: TreeOpenState;
  onToggleTreeRoot: (id: TreeRootId) => void;
}) {
  const counts = useMemo(() => {
    const map = new Map<string, number>();
    for (const f of data.files) map.set(f.group, (map.get(f.group) ?? 0) + 1);
    return map;
  }, [data.files]);

  const scriptGroup = data.groupOrder.find(isScriptGroup);
  const fileGroups = data.groupOrder.filter(
    (g) => !isScriptGroup(g) && (counts.get(g) ?? 0) > 0,
  );
  const scriptCount = scriptGroup ? (counts.get(scriptGroup) ?? 0) : 0;
  const memoryCount = data.files.length - scriptCount;
  const runSessions = useMemo(() => groupSessions(data.runs), [data.runs]);
  const runningCount = runSessions.filter((s) => s.status === "running").length;

  const { builtin: builtinGroups, own: ownGroups } =
    splitCategoryGroups(fileGroups);

  // No accent outer frame on the active card — selection shows only as
  // the soft filled header inside a plain bordered card.
  const cardCls =
    "w-full min-w-0 max-w-full overflow-x-hidden rounded-lg border border-[var(--border)] bg-[var(--surface)]";
  // Grid with a minmax(0,1fr) text column: the label column can shrink
  // below its min-content width and wrap, instead of the flex row being
  // sized by the longest label and clipped by the card (the old bug:
  // 「常驻身份与守则（L0，自动注入）」ran past the sidebar edge).
  const headerCls = (active: boolean) =>
    `grid w-full min-w-0 max-w-full grid-cols-[minmax(0,1fr)_auto] items-start gap-2 rounded-md px-2.5 py-2.5 text-left text-sm transition-colors md:py-1.5 ${
      active
        ? "bg-[var(--accent)] font-medium text-[var(--on-accent)]"
        : "text-[var(--text)] hover:bg-[var(--surface-alt)]"
    }`;

  const standalone: Array<{
    id: string;
    label: string;
    sub: string;
    count: number;
    tip: string;
  }> = [
    {
      id: scriptGroup ?? "__scripts__",
      label: "脚本与守卫",
      tip: "记忆方案的脚本与守卫文件（钩子脚本、审计与采集工具等），不是记忆正文，所以单独成卡、不进「全部文件」。执行类脚本只读展示、不可保存，修改走宿主机/运维通道（改脚本会影响钩子与审计的实际运行，所以不在空间里直接改）。",
      sub: "",
      count: scriptCount,
    },
    {
      id: HOOKS,
      label: "定时任务",
      tip: "五个记忆钩子的排班与状态：旁聊清理、架构审计、快照钩子每小时正式采集一次（备份维护 02:20 后每日一次），旁聊清理/架构审计每小时轮询、到正式窗口才真正执行（00:30 / 01:10 Asia/Shanghai），更新检查每天首次轮询；待推送检查每分钟纯脚本只读镜像、空静默零 AI、有待推送才唤醒主代理（仅脚本钩子检查，无 AI 定时检查兜底）。点开看上次触发、结果、下次预计和最近触发记录，可启停（界面立即原地更新，钩子定义改动入写队列、离开空间时统一落盘）。",
      sub: "",
      count: data.hooks.length,
    },
    {
      id: RUNS,
      label: "任务记录",
      tip: "从空间唤醒 Muse 的全部任务与对话记录，含整理/修改/检索/审计/清理等需要判断的任务，以及离开空间时写队列统一落盘的一条记录（旧版白名单同步/钩子启停/删除限制文案记录也保留在此）。执行中显示已运行时长并可停止，超 12 分钟未回写自动标记超时失败，不会永久执行中。按会话（session_id）统计：同一对话框多次发送只算一条，点开可看全部轮次并恢复对话继续发送。",
      sub: runningCount > 0 ? `${runningCount} 个会话执行中` : "",
      count: runSessions.length,
    },
    {
      id: BACKUPS,
      label: "记忆备份",
      tip: "编辑保存或 Muse 整理/修改记忆前自动备份的原文件。备份保留清理是 opt-in、默认关闭（只报告不删，启用需在 retention-config.json 显式开启；启用后每源留最近 5 份、超 30 天清理、最新一份永不删），不启用时只靠手动删除/清空；可预览、多选删除、清空全部，或恢复到原文件（恢复前当前文件会再备份一份，恢复本身可撤销）。",
      sub: `共 ${fmtSize(data.backupTotalBytes)}`,
      count: data.backups.length,
    },
    {
      id: WHITELIST,
      label: "限制文案白名单",
      tip: "你主动确认保留的拒绝/限制文案：「扫描限制文案」与旁聊清理钩子共用同一白名单，两边都自动排除。条目里带「授权」字样不算确认，只有在这里主动加入的才算；移除后下次扫描重新出现。",
      sub: "",
      count: data.whitelistCount,
    },
    {
      id: INVENTORY,
      label: "盘点范围",
      tip: "VM 上可读、与记忆/身份/偏好/目标/技能/系统说明相关的文件逐类收录情况，以及未收录项和原因。记忆文本可编辑、执行类脚本只读；密钥凭据永不纳入，其余未收录项（后台转储、运营文件等）逐条列明原因。范围可在面板内增删（添加自定义条目/删除默认条目，下次采集生效）。",
      sub: "",
      count: data.groupOrder.length,
    },
    {
      id: ABOUT,
      label: "关于",
      tip: "记忆方案 muse-layered-memory 的版本与更新状态（普通模式版本戳/维护者模式本地克隆）、当前/远端版本、上次检查、每日更新检查钩子。更新只查本地与远端是否不同（不同即有更新）；有更新时点「复制更新提示词」去主聊天粘贴发送，Muse 先展示变更清单等确认、确认后才拉取/合并增量部署（保本地改动、不动记忆数据），空间不自动派发、空间内不拉取、永不自动拉取。",
      sub: "仓库版本与更新",
      count: 1,
    },
  ];

  const renderGroupSection = (
    rootId: TreeRootId,
    title: string,
    groups: string[],
  ) => {
    if (groups.length === 0) return null;
    const open = treeOpen[rootId];
    const fileCount = groups.reduce((sum, g) => sum + (counts.get(g) ?? 0), 0);
    // A selected child hidden inside a collapsed root still shows on the
    // root row, so the current selection never disappears without a trace.
    const containsActive = groups.includes(category);
    return (
      /* No overflow-x-hidden here: it would make this wrapper a scroll
         container and break the sticky root row inside the list. */
      <div key={title} className="w-full min-w-0 max-w-full">
        <Tip
          label={title}
          text={rootId === "builtin" ? BUILTIN_TIP_TEXT : OWN_TIP_TEXT}
          mobileNote="none"
          bare
        >
          <button
            type="button"
            onClick={() => onToggleTreeRoot(rootId)}
            aria-expanded={open}
            aria-controls={`nav-tree-${rootId}`}
            aria-label={`${open ? "收起" : "展开"}${title}，${groups.length} 类，${fileCount} 个文件`}
            className={`sticky top-0 z-10 grid w-full min-w-0 max-w-full grid-cols-[auto_minmax(0,1fr)_auto] items-start gap-1 rounded-md px-1.5 py-1.5 text-left text-[13px] font-semibold transition-colors ${
              containsActive && !open
                ? "bg-[var(--surface-alt)] text-[var(--accent)]"
                : "bg-[var(--surface)] text-[var(--text)] hover:bg-[var(--surface-alt)]"
            }`}
          >
            <span className="mt-0.5 shrink-0 text-[var(--dim)]">
              <IconChevron open={open} />
            </span>
            <span className="nav-wrap-text leading-snug">{title}</span>
            <span className="nav-wrap-text text-right text-[11px] font-normal leading-snug text-[var(--dim)]">
              {groups.length} 类 · {fileCount} 个文件
            </span>
          </button>
        </Tip>
        {open && (
          <ul
            id={`nav-tree-${rootId}`}
            aria-label={`${title}分类`}
            className="ml-[1.05rem] flex min-w-0 max-w-full flex-col gap-0.5 border-l border-[var(--border)] pl-1"
          >
            {groups.map((g) => {
              const active = category === g;
              return (
                <li key={g} className="w-full min-w-0 max-w-full">
                  <button
                    type="button"
                    onClick={() => onSelect(g)}
                    aria-current={active ? "page" : undefined}
                    className={`grid w-full min-w-0 max-w-full grid-cols-[minmax(0,1fr)_auto] items-start gap-2 rounded-md py-1 pl-2.5 pr-2 text-left text-[13px] transition-colors ${
                      active
                        ? "bg-[var(--accent)] font-medium text-[var(--on-accent)]"
                        : "text-[var(--text)] hover:bg-[var(--surface-alt)]"
                    }`}
                  >
                    <span className="nav-wrap-text leading-snug">{g}</span>
                    <span
                      className={`nav-wrap-text text-right text-xs leading-snug ${active ? "opacity-80" : "text-[var(--dim)]"}`}
                    >
                      {counts.get(g) ?? 0}
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    );
  };

  return (
    <nav
      aria-label="记忆分类"
      className="hidden shrink-0 md:flex md:min-h-0 md:w-52 md:max-w-52 md:flex-col md:overflow-x-hidden md:overflow-y-hidden"
    >
      <div className="flex min-h-0 w-full min-w-0 max-w-full flex-1 flex-col gap-2 overflow-x-hidden">
        {/* 卡片一：全部文件。树状两根节点「方案内置」（上）与「我的
            记忆」（下）各自可收起、默认展开；分类列表只在卡内滚动
            并限高，侧栏整体不滚动。 */}
        <section
          aria-label="全部文件"
          className={`${cardCls} flex min-h-0 flex-col p-1`}
        >
          <Tip
            label="全部文件"
            text="全部记忆文件（不含脚本与守卫）：方案内置与我的记忆两组分类都在下面，点分类只看该类文件。右侧数字是记忆文件总数。"
            mobileNote="none"
            bare
          >
            <button
              type="button"
              onClick={() => onSelect(ALL)}
              aria-current={category === ALL ? "page" : undefined}
              className={`shrink-0 ${headerCls(category === ALL)}`}
            >
              <span className="nav-wrap-text text-left font-medium leading-snug">
                全部文件
              </span>
              <span
                className={`nav-wrap-text text-right text-xs leading-snug ${category === ALL ? "opacity-80" : "text-[var(--dim)]"}`}
              >
                {memoryCount}
              </span>
            </button>
          </Tip>
          <div
            aria-label="全部文件分类树，方案内置在上，我的记忆在下"
            className="scroll-thin mt-0.5 max-h-[min(44dvh,20rem)] min-h-0 w-full min-w-0 max-w-full overflow-x-hidden overflow-y-auto pb-1 pr-0.5"
          >
            {renderGroupSection("builtin", "方案内置", builtinGroups)}
            {renderGroupSection("own", "我的记忆", ownGroups)}
          </div>
        </section>

        {/* 方案内置管理入口：滚动区之外的独立卡片，始终完整可见 */}
        <div className="flex w-full min-w-0 max-w-full shrink-0 flex-col gap-2 overflow-x-hidden">
          <Tip
            label="方案内置管理"
            text="记忆方案自带的管理入口（脚本与守卫、定时任务、任务记录、记忆备份、限制文案白名单、盘点范围、关于），关于在最下面，在分类滚动区之外始终完整可见，不会被分类列表挤出。"
            mobileNote="none"
            bare
          >
            <h3 className="nav-wrap-text px-1 pt-0.5 text-[11px] font-semibold leading-snug text-[var(--dim)]">
              方案内置管理
            </h3>
          </Tip>
          {standalone.map((item) => {
            const active = category === item.id;
            return (
              <section key={item.id} aria-label={item.label} className={`${cardCls} p-1`}>
                <Tip label={item.label} text={item.tip} mobileNote="none" bare>
                <button
                  type="button"
                  onClick={() => onSelect(item.id)}
                  aria-current={active ? "page" : undefined}
                  className={headerCls(active)}
                >
                  <span className="nav-wrap-text block text-left">
                    <span className="nav-wrap-text block font-medium leading-snug">
                      {item.label}
                    </span>
                    {item.sub && (
                      <span
                        className={`nav-wrap-text block text-[11px] font-normal leading-snug ${
                          active ? "opacity-80" : "text-[var(--dim)]"
                        }`}
                      >
                        {item.sub}
                      </span>
                    )}
                  </span>
                  <span
                    className={`nav-wrap-text text-right text-xs leading-snug ${active ? "opacity-80" : "text-[var(--dim)]"}`}
                  >
                    {item.count}
                  </span>
                </button>
                </Tip>
              </section>
            );
          })}
        </div>
      </div>
    </nav>
  );
}

/* ---------------- 手机端导航：底部标签栏 + 分类抽屉 ----------------
   手机上不把桌面侧栏压到顶部（分类芯片会吃掉大半屏、文件列表只剩
   一小截）。改为拇指可达的底部标签栏切换大区（文件/脚本/定时/记录/
   备份/盘点；脚本/定时/记录/备份/盘点是方案内置管理入口），记忆文件
   分类通过文件面板标题旁的分类按钮打开底部抽屉选择，抽屉内与桌面
   侧栏同口径是树状两根节点「方案内置」（上，含脚本与守卫）与「我
   的记忆」（下），各自可收起、默认展开、共用同一份展开状态；桌面
   端仍是左侧栏，两套导航互斥显示。 */

export function MobileBottomNav({
  data,
  category,
  onSelect,
}: {
  data: Overview;
  category: string;
  onSelect: (c: string) => void;
}) {
  const scriptGroup = data.groupOrder.find(isScriptGroup);
  const scriptCount = scriptGroup
    ? data.files.filter((f) => f.group === scriptGroup).length
    : 0;
  const fileGroups = data.groupOrder.filter((g) => !isScriptGroup(g));
  const runSessions = useMemo(() => groupSessions(data.runs), [data.runs]);
  const tabs: Array<{
    id: string;
    label: string;
    aria: string;
    count: number;
    active: boolean;
  }> = [
    {
      id: ALL,
      label: "文件",
      aria: "记忆文件",
      count: data.files.length - scriptCount,
      active: category === ALL || fileGroups.includes(category),
    },
    {
      id: scriptGroup ?? "__scripts__",
      label: "脚本",
      aria: "方案内置管理，脚本与守卫",
      count: scriptCount,
      active: category === scriptGroup,
    },
    {
      id: HOOKS,
      label: "定时",
      aria: "方案内置管理，定时任务",
      count: data.hooks.length,
      active: category === HOOKS,
    },
    {
      id: RUNS,
      label: "记录",
      aria: "方案内置管理，任务记录",
      count: runSessions.length,
      active: category === RUNS,
    },
    {
      id: BACKUPS,
      label: "备份",
      aria: "方案内置管理，记忆备份",
      count: data.backups.length,
      active: category === BACKUPS,
    },
    {
      id: WHITELIST,
      label: "白名单",
      aria: "方案内置管理，限制文案白名单",
      count: data.whitelistCount,
      active: category === WHITELIST || category === RESTRICT,
    },
    {
      id: INVENTORY,
      label: "盘点",
      aria: "方案内置管理，盘点范围",
      count: data.groupOrder.length,
      active: category === INVENTORY,
    },
    {
      id: ABOUT,
      label: "关于",
      aria: "方案内置管理，关于",
      count: 1,
      active: category === ABOUT,
    },
  ];
  return (
    <nav
      aria-label="手机导航"
      className="shrink-0 overflow-x-hidden border-t border-[var(--border)] bg-[var(--surface)] md:hidden"
    >
      <div className="grid min-w-0 grid-cols-8 gap-0.5 px-1 pt-1">
        {tabs.map((t) => (
          <button
            key={t.id}
            type="button"
            onClick={() => onSelect(t.id)}
            aria-label={`${t.aria}，${t.count} 项`}
            aria-current={t.active ? "page" : undefined}
            className={`flex min-h-[3.25rem] w-full min-w-0 max-w-full flex-col items-center justify-center gap-0 rounded-md px-0.5 py-1 transition-colors ${
              t.active
                ? "bg-[var(--surface-alt)] font-semibold text-[var(--accent)]"
                : "text-[var(--text)]"
            }`}
          >
            <span className="nav-wrap-text text-center text-[13px] leading-tight">
              {t.label}
            </span>
            <span
              className={`nav-wrap-text text-center text-[11px] leading-tight ${t.active ? "opacity-80" : "text-[var(--dim)]"}`}
            >
              {t.count}
            </span>
          </button>
        ))}
      </div>
      <div aria-hidden="true" className="pb-safe" />
    </nav>
  );
}

export function MobileCategorySheet({
  data,
  category,
  onSelect,
  onClose,
  treeOpen,
  onToggleTreeRoot,
}: {
  data: Overview;
  category: string;
  onSelect: (c: string) => void;
  onClose: () => void;
  treeOpen: TreeOpenState;
  onToggleTreeRoot: (id: TreeRootId) => void;
}) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose]);

  const counts = new Map<string, number>();
  for (const f of data.files) counts.set(f.group, (counts.get(f.group) ?? 0) + 1);
  const scriptGroup = data.groupOrder.find(isScriptGroup);
  const fileGroups = data.groupOrder.filter(
    (g) => !isScriptGroup(g) && (counts.get(g) ?? 0) > 0,
  );
  const memoryCount =
    data.files.length - (scriptGroup ? (counts.get(scriptGroup) ?? 0) : 0);
  // Same split as the desktop sidebar: 方案内置 on top (脚本与守卫 joins
  // it here instead of trailing at the bottom), 我的记忆 below.
  const { builtin: builtinGroups, own: ownGroups } =
    splitCategoryGroups(fileGroups);
  const builtinItems = scriptGroup
    ? [...builtinGroups, scriptGroup]
    : builtinGroups;
  const currentLabel =
    category === ALL ? "全部文件" : category === scriptGroup ? "脚本与守卫" : category;

  const itemCls = (active: boolean) =>
    `grid min-h-11 w-full min-w-0 max-w-full grid-cols-[minmax(0,1fr)_auto] items-start gap-2 rounded-md border px-3 py-2.5 text-left text-sm transition-colors ${
      active
        ? "border-transparent bg-[var(--accent)] font-medium text-[var(--on-accent)]"
        : "border-[var(--border)] bg-[var(--surface)] text-[var(--text)]"
    }`;
  const countCls = (active: boolean) =>
    `nav-wrap-text text-right text-xs leading-snug ${active ? "opacity-80" : "text-[var(--dim)]"}`;

  return (
    <div
      className="fixed inset-0 z-50 flex items-end justify-center bg-black/45 md:hidden"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="选择记忆文件分类"
        className="flex max-h-[82dvh] w-full min-w-0 flex-col overflow-x-hidden rounded-t-xl border border-[var(--border)] bg-[var(--bg)] shadow-xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex shrink-0 items-start gap-2 overflow-x-hidden border-b border-[var(--border)] px-3 py-2">
          <h2 className="font-serif-cn shrink-0 text-base font-semibold leading-snug">
            选择分类
          </h2>
          <span className="nav-wrap-text flex-1 pt-1 text-xs leading-snug text-[var(--dim)]">
            当前：{currentLabel}
          </span>
          <button
            type="button"
            onClick={onClose}
            aria-label="关闭分类选择"
            className={`${BTN_GHOST_SM} shrink-0`}
          >
            关闭
          </button>
        </div>
        <div className="scroll-thin min-h-0 min-w-0 flex-1 overflow-x-hidden overflow-y-auto px-3 py-2">
            <button
              type="button"
              onClick={() => onSelect(ALL)}
              aria-current={category === ALL ? "page" : undefined}
              className={itemCls(category === ALL)}
            >
              <span className="nav-wrap-text font-medium leading-snug">
                全部文件
              </span>
              <span className={countCls(category === ALL)}>{memoryCount}</span>
            </button>
          {(
            [
              { rootId: "builtin", title: "方案内置", groups: builtinItems },
              { rootId: "own", title: "我的记忆", groups: ownGroups },
            ] as Array<{ rootId: TreeRootId; title: string; groups: string[] }>
          ).map(({ rootId, title, groups }) => {
            if (groups.length === 0) return null;
            const open = treeOpen[rootId];
            const fileCount = groups.reduce(
              (sum, g) => sum + (counts.get(g) ?? 0),
              0,
            );
            const containsActive = groups.includes(category);
            return (
              <div key={title} className="w-full min-w-0 max-w-full overflow-x-hidden">
                <button
                  type="button"
                  onClick={() => onToggleTreeRoot(rootId)}
                  aria-expanded={open}
                  aria-controls={`sheet-tree-${rootId}`}
                  aria-label={`${open ? "收起" : "展开"}${title}，${groups.length} 类，${fileCount} 个文件`}
                  className={`mt-2 grid min-h-11 w-full min-w-0 max-w-full grid-cols-[auto_minmax(0,1fr)_auto] items-start gap-1.5 rounded-md px-2 py-2.5 text-left text-sm font-semibold transition-colors ${
                    containsActive && !open
                      ? "bg-[var(--surface-alt)] text-[var(--accent)]"
                      : "text-[var(--text)]"
                  }`}
                >
                  <span className="mt-0.5 shrink-0 text-[var(--dim)]">
                    <IconChevron open={open} />
                  </span>
                  <span className="nav-wrap-text leading-snug">{title}</span>
                  <span className="nav-wrap-text text-right text-xs font-normal leading-snug text-[var(--dim)]">
                    {groups.length} 类 · {fileCount} 个文件
                  </span>
                </button>
                {open && (
                  <ul
                    id={`sheet-tree-${rootId}`}
                    aria-label={`${title}分类`}
                    className="ml-[1.3rem] flex min-w-0 max-w-full flex-col gap-0.5 border-l border-[var(--border)] pl-1.5"
                  >
                    {groups.map((g) => {
                      const active = category === g;
                      const label = g === scriptGroup ? "脚本与守卫" : g;
                      return (
                        <li key={g} className="w-full min-w-0 max-w-full">
                          <button
                            type="button"
                            onClick={() => onSelect(g)}
                            aria-current={active ? "page" : undefined}
                            aria-label={`${label}，${counts.get(g) ?? 0} 个文件`}
                            className={`grid min-h-11 w-full min-w-0 max-w-full grid-cols-[minmax(0,1fr)_auto] items-start gap-2 rounded-md px-3 py-2.5 text-left text-sm transition-colors ${
                              active
                                ? "bg-[var(--accent)] font-medium text-[var(--on-accent)]"
                                : "text-[var(--text)]"
                            }`}
                          >
                            <span className="nav-wrap-text leading-snug">
                              {label}
                            </span>
                            <span className={countCls(active)}>
                              {counts.get(g) ?? 0}
                            </span>
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                )}
              </div>
            );
          })}
        </div>
        <div aria-hidden="true" className="pb-safe shrink-0" />
      </div>
    </div>
  );
}
