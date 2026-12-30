// panels/files.tsx — moved verbatim from App.tsx (move-only refactor, stage 4).
import { useEffect, useMemo, useRef } from "react";
import { useMutation } from "@tanstack/react-query";
import { api } from "../api";
import { BUILTIN_TIP_TEXT, OWN_TIP_TEXT, Tip } from "../components/Tip";
import { IconChevron, IconSearch } from "../components/icons";
import { ALL, BTN_GHOST_SM, CARD, CHIP, EXCLUDED, HERMES_GROUP, HERMES_NOTE, isScriptGroup, OVERWRITE_NOTE, splitCategoryGroups } from "../lib/constants";
import { fileName, fmtShanghaiTime, fmtSize, parseTimeMs } from "../lib/format";
import { useScrollRestore } from "../lib/hooks";
import { InventoryScopeManager } from "./InventoryScopeManager";
import { FIELDS, type GrepResult, type MemFile, type Overview, type SortKey } from "../types";

export function InventoryPanel({
  data,
  onSelectCategory,
  initialScroll,
  onScrollChange,
}: {
  data: Overview;
  onSelectCategory: (c: string) => void;
  initialScroll: number;
  onScrollChange: (y: number) => void;
}) {
  const { scrollRef, handleScroll } = useScrollRestore(initialScroll, onScrollChange);
  const counts = new Map<string, number>();
  for (const f of data.files) counts.set(f.group, (counts.get(f.group) ?? 0) + 1);
  const truncatedCount = data.files.filter((f) => f.truncated).length;
  return (
    <section aria-label="盘点范围" className="mt-2 flex min-h-0 flex-1 flex-col md:mt-0">
      <div className="flex shrink-0 flex-wrap items-center gap-x-2 gap-y-1">
        <Tip
          label="盘点口径"
          text={`VM 上可读、与记忆/身份/偏好/目标/技能/系统说明相关的文本文件逐类收录：记忆文本可编辑（包括 system_prompt.md）；执行类脚本只读展示、不可保存，修改走宿主机/运维通道；密钥凭据永不纳入，其余未收录项及原因见下方清单。新增文件落在已收录目录与命名规则内，下次同步快照自动出现；规则外文件/目录可在下方「盘点范围管理」添加自定义条目（.md 文件或目录），也可删除默认条目，保存后下次采集生效。\nsystem_prompt.md（~/workspace/system/system_prompt.md）是系统基础提示词快照、不是用户记忆正文，也不在 MEMORY.md 路由里；此前白名单只收路由 L0 四件套所以漏了，现已补进 L0，TOOLS.md 一并补齐。系统/派生/后台生成类文件${OVERWRITE_NOTE}单个文件超过 95 万字时快照只能带入部分内容，为免保存丢失其余部分，该文件需让 Muse 在本机直接修改（当前${truncatedCount > 0 ? `有 ${truncatedCount} 个此类文件` : "没有此类文件"}）。\nHermes：${HERMES_NOTE}${(counts.get(HERMES_GROUP) ?? 0) === 0 ? "当前这台 VM 上没有收录到 Hermes 记忆文件，分类列表里没有这一类是正常的。" : ""}\n未收录项及原因：\n${EXCLUDED.map((e) => `- ${e.what}：${e.why}`).join("\n")}`}
        >
          <h2 className="font-serif-cn text-base font-semibold">盘点范围</h2>
        </Tip>
        <span className="nav-wrap-text text-xs text-[var(--dim)]" role="status">
          共 {data.files.length} 个文件 · {data.groupOrder.length} 个分类
          {truncatedCount > 0 && ` · ${truncatedCount} 个超大文件已截断`}
          {data.snapshotAt && ` · 快照 ${data.snapshotAt}`}
        </span>
      </div>
      <div
        ref={scrollRef}
        onScroll={handleScroll}
        aria-label="盘点范围滚动区"
        className="scroll-thin mt-2 min-h-16 w-full min-w-0 max-w-full flex-1 space-y-3 overflow-x-hidden overflow-y-auto pb-1 pr-1"
      >
        <InventoryScopeManager />
        <div>
          <Tip label="已收录分类" text="当前快照里实际收录到的分类与文件数，按方案内置（上）/我的记忆（下）分组；点某个分类跳到该类文件列表。没有文件的分类不会出现。" mobileNote="none" bare>
            <h3 className="font-serif-cn text-sm font-semibold">已收录分类（点分类查看文件）</h3>
          </Tip>
          {(
            [
              ["方案内置", splitCategoryGroups(data.groupOrder).builtin],
              ["我的记忆", splitCategoryGroups(data.groupOrder).own],
            ] as Array<[string, string[]]>
          ).map(([title, groups]) =>
            groups.length === 0 ? null : (
              <div key={title}>
                  <Tip label={title} text={title === "方案内置" ? BUILTIN_TIP_TEXT : OWN_TIP_TEXT} mobileNote="none" bare>
                    <h4 className="mb-1.5 mt-3 text-xs font-semibold text-[var(--dim)]">
                      {title}
                      <span className="font-normal"> · {groups.length} 类</span>
                    </h4>
                  </Tip>
                <ul aria-label={`已收录分类，${title}`} className="space-y-1.5">
                  {groups.map((g) => (
              <li key={g} className={`${CARD} w-full min-w-0 max-w-full overflow-x-hidden`}>
                <button
                  type="button"
                  onClick={() => onSelectCategory(g)}
                  aria-label={`查看分类 ${g}，${counts.get(g) ?? 0} 个文件`}
                  className="block w-full min-w-0 max-w-full rounded-lg px-3 py-2.5 text-left transition-colors hover:bg-[var(--surface-alt)] md:py-2"
                >
                  <span className="flex min-w-0 max-w-full flex-wrap items-baseline gap-x-2">
                    <span className="nav-wrap-text font-medium">{g}</span>
                    <span className="nav-wrap-text text-xs text-[var(--dim)]">{counts.get(g) ?? 0} 个文件</span>
                  </span>
                </button>
              </li>
                  ))}
                </ul>
              </div>
            ),
          )}
        </div>

        <div>
          <Tip label="未收录项" text="明确不纳入空间盘点的内容及原因，逐条列明、不静默漏掉；悬停每一条看它为什么不收录。密钥凭据永不纳入。" mobileNote="none" bare>
            <h3 className="font-serif-cn text-sm font-semibold">未收录项</h3>
          </Tip>
          <ul aria-label="未收录项" className="mt-1.5 space-y-1.5">
            {EXCLUDED.map((e) => (
              <Tip key={e.what} label="未收录原因" text={e.why} mobileNote="none" bare>
                <li className={`${CARD} w-full min-w-0 max-w-full overflow-x-hidden px-3 py-2 text-sm`}>
                  <p className="nav-wrap-text">{e.what}</p>
                </li>
              </Tip>
            ))}
          </ul>
        </div>
      </div>
    </section>
  );
}

/* ---------------- 文件列表面板（双搜索框） ---------------- */

export function FilePanel({
  data,
  category,
  nameQuery,
  onNameQueryChange,
  contentQuery,
  onContentQueryChange,
  sort,
  onSortChange,
  grepResult,
  onGrepResult,
  onOpenFile,
  onOpenCategorySheet,
  initialScroll,
  onScrollChange,
}: {
  data: Overview;
  category: string;
  nameQuery: string;
  onNameQueryChange: (q: string) => void;
  contentQuery: string;
  onContentQueryChange: (q: string) => void;
  sort: SortKey;
  onSortChange: (s: SortKey) => void;
  grepResult: GrepResult | null;
  onGrepResult: (r: GrepResult | null) => void;
  onOpenFile: (
    path: string,
    highlight?: { keyword: string; line: number } | null,
  ) => void;
  /** Phone only: opens the category picker sheet. */
  onOpenCategorySheet: () => void;
  initialScroll: number;
  onScrollChange: (y: number) => void;
}) {
  const searchedRef = useRef("");
  const grep = useMutation({
    mutationFn: (keyword: string) => api.searchFiles({ keyword }),
    onSuccess: (r, keyword) => {
      searchedRef.current = keyword;
      onGrepResult({ keyword, hits: r.hits, total: r.total, error: r.error });
    },
    onError: (e, keyword) => {
      searchedRef.current = keyword;
      onGrepResult({
        keyword,
        hits: [],
        total: 0,
        error: e instanceof Error ? e.message : "正文检索失败，请重试。",
      });
    },
  });
  const grepMutate = grep.mutate;
  const { scrollRef, handleScroll } = useScrollRestore(initialScroll, onScrollChange);

  // Right box: content grep runs automatically (debounced) while typing.
  // Its result filters the file list itself — no separate hits container.
  const contentTrim = contentQuery.trim();
  useEffect(() => {
    if (!contentTrim) {
      searchedRef.current = "";
      onGrepResult(null);
      return;
    }
    if (searchedRef.current === contentTrim) return;
    const t = setTimeout(() => grepMutate(contentTrim), 450);
    return () => clearTimeout(t);
  }, [contentTrim, grepMutate, onGrepResult]);

  const searchingName = nameQuery.trim().length > 0;
  // A content result only filters once it matches the current keyword;
  // while typing/searching the list stays as-is (status line says 检索中).
  const activeGrep =
    contentTrim && grepResult && grepResult.keyword === contentTrim && !grepResult.error
      ? grepResult
      : null;
  const grepPending = !!contentTrim && !activeGrep && !grepResult?.error;
  const hitByPath = useMemo(() => {
    const map = new Map<string, { count: number; firstLine: number }>();
    if (activeGrep) {
      for (const h of activeGrep.hits) {
        const cur = map.get(h.path);
        if (cur) {
          cur.count += 1;
          cur.firstLine = Math.min(cur.firstLine, h.line);
        } else {
          map.set(h.path, { count: 1, firstLine: h.line });
        }
      }
    }
    return map;
  }, [activeGrep]);

  const files = useMemo(() => {
    let list: MemFile[];
    if (searchingName) {
      // Left box: filename / path / scene / group, every token must match,
      // across all categories.
      const tokens = nameQuery.trim().toLowerCase().split(/\s+/);
      list = data.files.filter((f) => {
        const haystack =
          `${fileName(f.path)} ${f.path} ${f.scene} ${f.group}`.toLowerCase();
        return tokens.every((t) => haystack.includes(t));
      });
    } else {
      list =
        category === ALL
          ? data.files.filter((f) => !isScriptGroup(f.group))
          : data.files.filter((f) => f.group === category);
    }
    // Right box stacks on top: only files whose content hit stay listed.
    if (activeGrep) list = list.filter((f) => hitByPath.has(f.path));
    switch (sort) {
      case "name":
        list = [...list].sort((a, b) => fileName(a.path).localeCompare(fileName(b.path)));
        break;
      case "modified":
        list = [...list].sort((a, b) => parseTimeMs(b.modifiedAt) - parseTimeMs(a.modifiedAt));
        break;
      case "size":
        list = [...list].sort((a, b) => b.sizeBytes - a.sizeBytes);
        break;
      case "chars":
        list = [...list].sort((a, b) => b.chars - a.chars);
        break;
      default:
        break;
    }
    return list;
  }, [data.files, category, nameQuery, searchingName, sort, activeGrep, hitByPath]);

  const truncated = !!activeGrep && activeGrep.total > activeGrep.hits.length;
  const title = searchingName || activeGrep ? "搜索结果" : category === ALL ? "全部文件" : category;
  const clearName = () => onNameQueryChange("");
  const clearContent = () => {
    onContentQueryChange("");
    onGrepResult(null);
  };
  // Stats for whatever the title bar currently shows: file count, total
  // chars/size and latest modification of the listed files. The 全部文件
  // view also carries the 主题/每日流水/人物页 breakdown that used to sit
  // in the removed top strip.
  const listStats = useMemo(() => {
    let chars = 0;
    let size = 0;
    let latest = "";
    for (const f of files) {
      chars += f.chars;
      size += f.sizeBytes;
      if (parseTimeMs(f.modifiedAt) > parseTimeMs(latest)) latest = f.modifiedAt;
    }
    return { chars, size, latest };
  }, [files]);
  const statsText = [
    `${files.length} 个文件`,
    listStats.chars > 0 ? `共 ${listStats.chars} 字` : "",
    fmtSize(listStats.size),
    listStats.latest ? `最近修改 ${fmtShanghaiTime(listStats.latest)}` : "",
    category === ALL && !searchingName && !activeGrep
      ? `主题 ${data.topicCount} · 每日流水 ${data.dailyCount} · 人物页 ${data.peopleCount}`
      : "",
  ]
    .filter(Boolean)
    .join(" · ");
  const statusText = grepResult?.error && contentTrim
    ? `正文检索失败：${grepResult.error}`
    : grepPending
      ? `正文检索「${contentTrim}」中…`
      : activeGrep
        ? `${files.length} 个文件 · 正文「${activeGrep.keyword}」命中 ${activeGrep.total} 处${truncated ? `（仅按前 ${activeGrep.hits.length} 处筛选）` : ""}${searchingName ? " · 已叠加文件名过滤" : ""} · ${fmtSize(listStats.size)}`
        : searchingName
          ? `匹配 ${files.length} / ${data.files.length} 个文件 · ${fmtSize(listStats.size)}${listStats.latest ? ` · 最近修改 ${listStats.latest}` : ""}`
          : statsText;

  const searchBox = (
    label: string,
    ariaLabel: string,
    value: string,
    onChange: (v: string) => void,
    onClear: () => void,
    placeholder: string,
    extraProps: Record<string, unknown>,
    tipText: string,
    onEnter?: () => void,
  ) => (
    <Tip label={label} text={tipText} mobileNote="none" bare showOnFocus={false}>
    <label className="relative block min-w-0">
      <span className="sr-only">{label}</span>
      <span className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-[var(--dim)]">
        <IconSearch />
      </span>
      <input
        aria-label={ariaLabel}
        {...extraProps}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && onEnter) onEnter();
          if (e.key === "Escape") onClear();
        }}
        placeholder={placeholder}
        className="w-full rounded-md border border-[var(--border)] bg-[var(--surface)] py-2.5 pl-9 pr-11 text-base md:py-1.5 md:pr-8 md:text-sm"
      />
      {value && (
        <button
          type="button"
          onClick={onClear}
          aria-label={`清除${label}搜索`}
          className="absolute right-0 top-1/2 flex h-11 w-11 -translate-y-1/2 items-center justify-center rounded text-sm text-[var(--dim)] hover:text-[var(--text)] md:h-auto md:w-auto md:px-1.5 md:py-1"
          style={{ minHeight: 0 }}
        >
          ✕
        </button>
      )}
    </label>
    </Tip>
  );

  return (
    <section aria-label="文件列表" className="mt-2 flex min-h-0 flex-1 flex-col md:mt-0">
      <div className="flex shrink-0 flex-wrap items-center gap-x-2 gap-y-1">
          <Tip
            label={title}
            text={
              category === HERMES_GROUP
                ? HERMES_NOTE
                : category === ALL
                  ? "全部记忆文件（不含脚本与守卫）。点文件打开预览/编辑，保存前自动备份；系统/派生/后台生成类文件可能被运行时或后台自动恢复或覆盖，改完请回读确认。"
                  : `「${category}」分类下的文件，点开预览/编辑，保存前自动备份。系统/派生/后台生成类文件${OVERWRITE_NOTE}`
            }
            mobileNote="none"
            bare
          >
            <h2 className="font-serif-cn hidden text-base font-semibold md:block">{title}</h2>
          </Tip>
          <button
            type="button"
            onClick={onOpenCategorySheet}
            aria-label={`选择记忆文件分类，当前${category === ALL ? "全部文件" : category === "__scripts__" ? "脚本与守卫" : category}`}
            aria-haspopup="dialog"
            className="flex min-h-11 min-w-0 max-w-[58%] items-center gap-1.5 rounded-md border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-sm font-medium md:hidden"
          >
            <span className="min-w-0 truncate">
              {category === ALL ? "全部文件" : category === "__scripts__" ? "脚本与守卫" : category}
            </span>
            <IconChevron open />
          </button>
          <Tip
            label="当前列表统计"
            text="当前列表的口径：文件数、总字数与大小、最近修改时间随分类与搜索条件变化；全部文件视图另带主题/每日流水/人物页构成。正文搜索时这里显示命中处数与叠加的文件名过滤。"
            mobileNote="none"
            bare
          >
            <span
              className={`order-3 min-w-0 basis-full text-xs leading-snug md:order-none md:mr-auto md:basis-auto md:truncate ${grepResult?.error && contentTrim ? "text-[var(--accent)]" : "text-[var(--dim)]"}`}
              role="status"
            >
              {statusText}
            </span>
          </Tip>
        <label className="ml-auto flex items-center gap-1.5 text-sm text-[var(--dim)] md:ml-0">
          <span className="sr-only">排序</span>
          <select
            aria-label="排序方式"
            value={sort}
            onChange={(e) => onSortChange(e.target.value as SortKey)}
            className="w-[7.25rem] rounded-md border border-[var(--border)] bg-[var(--surface)] px-2 py-2 text-base text-[var(--text)] md:w-auto md:py-1 md:text-sm"
          >
            <option value="default">默认（路由顺序）</option>
            <option value="name">文件名</option>
            <option value="modified">最近修改</option>
            <option value="size">大小</option>
            <option value="chars">字数</option>
          </select>
        </label>
      </div>

      {/* Dual search, same row, stacking: left filters by filename, right
          greps content and filters this same list to hit files only. */}
      <div className="mt-1.5 grid shrink-0 grid-cols-2 gap-2">
        {searchBox(
          "文件名",
          "按文件名搜索",
          nameQuery,
          onNameQueryChange,
          clearName,
          "文件名 / 路径",
          { maxLength: 100 },
          "左框按文件名、路径、场景与分类过滤，跨全部文件（不限当前分类）；多个词空格分隔、须全部匹配。只过滤列表，不查正文。",
        )}
        {searchBox(
          "文件内容",
          "按文件内容搜索",
          contentQuery,
          onContentQueryChange,
          clearContent,
          "正文关键词",
          { ...FIELDS.searchFiles.keyword },
          "右框全文检索文件正文：列表只保留命中的文件并标出命中处数，点开文件直接定位到命中行；可与左框文件名过滤叠加。输入后自动检索，Enter 立即检索。",
          () => {
            if (contentTrim && searchedRef.current !== contentTrim) {
              grepMutate(contentTrim);
            }
          },
        )}
      </div>

      {/* The only scrolling region on the home panel. Each file is its own
          fully bordered card (bottom edge included), so a short list ends
          right after the last card instead of a full-height container
          with a big empty interior. */}
      {files.length === 0 ? (
        <div
          className={`mt-2 flex min-h-0 flex-1 flex-col items-center justify-center ${CARD} px-4 py-6 text-center text-sm text-[var(--dim)]`}
        >
          <p>
            {activeGrep && searchingName
              ? `没有同时匹配文件名「${nameQuery.trim()}」与正文「${activeGrep.keyword}」的文件。`
              : activeGrep
                ? `正文没有命中「${activeGrep.keyword}」的文件。`
                : searchingName
                  ? `没有匹配「${nameQuery.trim()}」的文件。`
                  : category === HERMES_GROUP
                    ? "这台 VM 上没有 Hermes 的记忆文件（不存在 ~/.hermes/ 或其中没有记忆文件）。Hermes 是可选的另一套独立 agent，没有它不影响 Muse 的记忆，这个分类可以忽略，也不用新建。"
                    : "这个分类下暂无文件。"}
          </p>
          {(searchingName || activeGrep) && (
            <div className="mt-3 flex flex-wrap justify-center gap-2">
              {activeGrep && (
                <button type="button" onClick={clearContent} className={BTN_GHOST_SM}>
                  清除文件内容搜索
                </button>
              )}
              {searchingName && (
                <button type="button" onClick={clearName} className={BTN_GHOST_SM}>
                  清除文件名搜索
                </button>
              )}
            </div>
          )}
        </div>
      ) : (
        <ul
          ref={scrollRef}
          onScroll={handleScroll}
          aria-label="文件列表滚动区"
          className="scroll-thin mt-2 min-h-16 flex-1 space-y-1.5 overflow-y-auto pb-1 pr-1"
        >
          {files.map((f) => {
            const hit = activeGrep ? hitByPath.get(f.path) : undefined;
            return (
              <FileRow
                key={f.path}
                file={f}
                showGroup={searchingName || !!activeGrep || category === ALL}
                hit={hit}
                onOpen={() =>
                  onOpenFile(
                    f.path,
                    hit && activeGrep
                      ? { keyword: activeGrep.keyword, line: hit.firstLine }
                      : null,
                  )
                }
              />
            );
          })}
        </ul>
      )}
    </section>
  );
}

function FileRow({
  file,
  showGroup,
  hit,
  onOpen,
}: {
  file: MemFile;
  showGroup: boolean;
  hit?: { count: number; firstLine: number };
  onOpen: () => void;
}) {
  return (
    <li className={CARD}>
      <button
        type="button"
        onClick={onOpen}
        aria-label={`打开 ${file.path}${hit ? `，正文命中 ${hit.count} 处，首处第 ${hit.firstLine} 行` : ""}`}
        className="block w-full rounded-lg px-3 py-3 text-left transition-colors hover:bg-[var(--surface-alt)] md:py-2"
      >
        <span className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
          <span className="font-serif-cn break-all font-medium">{fileName(file.path)}</span>
          {hit && (
            <span
              className={CHIP}
              style={{ background: "var(--surface-alt)", color: "var(--accent)" }}
            >
              正文命中 {hit.count} 处 · 首行 {hit.firstLine}
            </span>
          )}
          {file.readonly && (
            <span className={CHIP} style={{ background: "var(--surface-alt)", color: "var(--dim)" }}>
              只读
            </span>
          )}
          {file.truncated && (
            <span className={CHIP} style={{ background: "var(--surface-alt)", color: "var(--warn)" }}>
              较大 · 快照已截断
            </span>
          )}
          {showGroup && <span className="text-xs text-[var(--dim)]">{file.group}</span>}
          <span className="w-full text-xs text-[var(--dim)] md:ml-auto md:w-auto">
            {fmtSize(file.sizeBytes)}
            {file.chars > 0 && ` · ${file.chars} 字`} · {fmtShanghaiTime(file.modifiedAt)}
          </span>
        </span>
        <span className="mt-0.5 block text-[13px] text-[var(--dim)] md:truncate">
          <span className="line-clamp-2 break-words md:inline md:line-clamp-none">{file.scene}</span>
          <span className="font-path block truncate text-xs md:inline md:break-normal" title={file.path}>
            <span className="hidden md:inline"> · </span>
            {file.path}
          </span>
        </span>
      </button>
    </li>
  );
}
