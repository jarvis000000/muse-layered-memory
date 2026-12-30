// lib/constants.ts — moved verbatim from App.tsx (move-only refactor, stage 4).
import { type WakeKind } from "../types";

export const ALL = "__all__";

export const HOOKS = "__hooks__";

export const RUNS = "__runs__";

export const BACKUPS = "__backups__";

export const INVENTORY = "__inventory__";

export const RESTRICT = "__restrict__";

export const WHITELIST = "__whitelist__";

export const ABOUT = "__about__";

/* Small-radius button system (6px), used everywhere. */
/* Phone-first touch targets: >=44px tall below md, compact on desktop. */
export const BTN_PRIMARY =
  "rounded-md bg-[var(--accent)] px-3.5 py-2.5 text-sm font-medium text-[var(--on-accent)] transition-opacity hover:opacity-90 disabled:opacity-50 md:px-3 md:py-1.5";

export const BTN_GHOST =
  "rounded-md border border-[var(--border)] bg-[var(--surface)] px-3.5 py-2.5 text-sm transition-colors hover:bg-[var(--surface-alt)] disabled:opacity-50 md:px-3 md:py-1.5";

export const BTN_GHOST_SM =
  "rounded-md border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-sm transition-colors hover:bg-[var(--surface-alt)] disabled:opacity-50 md:px-2.5 md:py-1";

export const BTN_ICON =
  "flex min-w-11 shrink-0 items-center justify-center rounded-md border border-[var(--border)] bg-[var(--surface)] px-3 py-2.5 text-sm transition-colors hover:bg-[var(--surface-alt)] disabled:opacity-50 md:min-w-0 md:px-2.5 md:py-1.5";

export const CHIP = "rounded px-1.5 py-0.5 text-xs font-medium";

export const CARD = "rounded-lg border border-[var(--border)] bg-[var(--surface)]";

export const WAKE: Record<
  WakeKind,
  {
    label: string;
    desc: string;
    needsInput: boolean;
    /** 可选补充提示词输入框（整理/审计）：不填按默认指令执行。 */
    optionalInput: boolean;
    placeholder: string;
    ask: string;
  }
> = {
  organize: {
    label: "整理记忆",
    desc: "通读 MEMORY.md 路由与全部主题文件：合并重复内容、把索引里的正文迁回主题文件、补齐缺失路由、修正失效引用，最后跑审计验证。内置重复/冲突/过时整理：逐文件查重复条目（同事实多处）、冲突条目（数值/规则矛盾、与你当前要求冲突）与过时条目（状态快照超 7 天未复核、已完成/已取消仍写进行中、被取代的旧结论、过期提醒、与当前日期不符的「最新/目前」），明确重复合并为一份正本，过时能核实的原地更新标注日期，冲突与无法核实/需删除的过时编号列出并给选项（如 1A 保留新版删旧版 / 1B 都保留），你回复编号（如「1A 2B」）后才删/改，不静默删除；历史流水不因旧而删。回复结论先行、按重复/冲突待决/过时/其他变更分节，每条带文件与行号，可逐条审核。可在弹窗里补充提示词指定重点，也可勾选「结论推送到主聊天」在主聊天回复编号决策。改动前自动备份。",
    needsInput: false,
    optionalInput: true,
    placeholder: "补充要求（可选），如：重点看某主题 / 只查某类冲突 / 只查过时条目",
    ask: "请整理全部记忆，相关内容合并到一起，MEMORY.md 只留路由索引，并整理重复/冲突/过时条目。",
  },
  modify: {
    label: "修改记忆",
    desc: "说清要改什么，Muse 会按 MEMORY.md 路由找到对应主题文件修改，备份原文件并跑审计。回复结论先行、变更逐条带文件与行号；可勾选「结论推送到主聊天」。",
    needsInput: true,
    optionalInput: false,
    placeholder: "例如：把新信息记到对应主题里",
    ask: "",
  },
  search: {
    label: "检索记忆",
    desc: "跨 MEMORY.md、主题文件、每日流水、人物页检索，Muse 按相关性整理命中并注明出处；发送后还会立刻给出全文即时命中。回复结论先行、命中逐条带文件与行号；可勾选「结论推送到主聊天」。",
    needsInput: true,
    optionalInput: false,
    placeholder: "关键词或问题，例如：ExampleCorp",
    ask: "",
  },
  audit: {
    label: "运行记忆审计",
    desc: "执行记忆架构审计脚本：机械性问题（路由缺失、引用写错）直接修复，涉及拆分/移动内容的编号列出并给选项等你回复编号决策。回复结论先行、告警逐条带文件与行号，可逐条审核。可在弹窗里补充提示词重点核查，也可勾选「结论推送到主聊天」在主聊天回复编号决策。",
    needsInput: false,
    optionalInput: true,
    placeholder: "补充要求（可选），如：重点看某主题 / 只查某类冲突",
    ask: "请运行记忆架构审计并汇报结果。",
  },
  cleanup: {
    label: "立即旁聊清理扫描",
    desc: "立即正式运行一次旁聊每日清理钩子（不是 dry-run）：核实候选授权，未授权的清理、已授权的登记。回复结论先行、只写数量与位置；可勾选「结论推送到主聊天」。",
    needsInput: false,
    optionalInput: false,
    placeholder: "",
    ask: "请立即运行一次旁聊清理扫描。",
  },
};

/** 脚本与守卫不是记忆正文：左侧单独成卡，不进「全部文件」，只读展示、不可保存。 */
export function isScriptGroup(group: string): boolean {
  return group.startsWith("脚本与守卫");
}

/* 盘点分类（ 补齐）：VM 上可读的记忆相关文件逐类单独成组，
   记忆文本可编辑；执行类脚本只读展示、不可保存，修改走宿主机/运维通道。
   系统/派生/后台生成类文件可能被运行时或后台任务自动恢复或覆盖——页面标注风险、保存前自动备份。密钥凭据
   永不纳入，其余未收录项（后台转储、运营文件等）在盘点面板逐条列明原因。L0 含 ~/workspace/system/system_prompt.md（系统基础
   提示词快照）与 TOOLS.md；此前漏掉是因为白名单只收 MEMORY.md 路由里
   的 L0 四件套。 */
export const OVERWRITE_NOTE =
  "可能被运行时/后台自动恢复或覆盖，修改前已自动备份；改完请回读确认是否生效。";

/* Hermes 说明（）：Hermes 是这台 VM 上另外运行的一套
   独立 agent（自己的网关与记忆目录 ~/.hermes/），不是 Muse 记忆方案的
   一层，也不是每台 VM 都有。空间盘点时顺带收录它自己的记忆文件
   （memories/MEMORY.md、USER.md、SOUL.md 与 pending 待确认记忆），方便
   一处查看；没有装 Hermes 的 VM 上不存在 ~/.hermes/，这个分类不会
   出现，也不需要为凑分类去新建。它的凭据（.env、auth.json 等）永不
   纳入。改这里的文件只影响 Hermes，不影响 Muse 的逐层记忆，反之亦然；
   Hermes 自己运行时也可能覆盖这些文件。 */
export const HERMES_GROUP = "Hermes 记忆";

export const HERMES_NOTE =
  "Hermes 是这台 VM 上另外运行的一套独立 agent，不是 Muse 记忆的一层，也不是每台 VM 都有；这里收的是它自己的记忆文件（~/.hermes/memories/、SOUL.md 与 pending 待确认记忆），方便一处查看。没有 Hermes 的 VM 上不存在 ~/.hermes/，这个分类不会出现，也不用新建。改这里只影响 Hermes、不影响 Muse 的逐层记忆；Hermes 运行时也可能覆盖这些文件，修改前已自动备份。它的凭据文件（.env、auth.json 等）永不纳入空间。";

/* 分类分两组（）：「方案内置」是记忆方案结构自带、
   每套部署必有的分类（L0 常驻、L1 路由索引、记忆系统本身、L3 每日
   流水、常驻偏好与心跳、钩子/定时定义、记忆方案与采集工具、脚本与
   守卫），导航里展示在上面；其余都是「我的记忆」——用户自有内容
   （MEMORY.md 路由的业务/生活主题分组、人物页、系统文档、对齐证据、
   自我改进、自定义技能、目标定义、Hermes、配置与状态、遗留草稿、
   未路由主题等），展示在下面。未知的新分类默认归「我的记忆」（多半是
   新加的路由主题）。两组内都保持 groupOrder 原有顺序与计数。脚本与
   守卫、定时任务、任务记录、记忆备份、盘点范围是方案内置的管理入口，
   在桌面侧栏里是滚动区之外的独立卡片、始终完整可见。 */
const BUILTIN_GROUPS = new Set([
  "路由索引",
  "记忆系统本身",
  "每日流水",
  "常驻偏好与心跳",
  "钩子定义与状态",
  "定时任务定义（记忆相关）",
  "记忆方案与采集工具",
]);

function isBuiltinGroup(group: string): boolean {
  return (
    BUILTIN_GROUPS.has(group) ||
    group.startsWith("常驻身份与守则") ||
    isScriptGroup(group)
  );
}

/** Split categories into 方案内置 (top) / 我的记忆 (below), order kept. */
export function splitCategoryGroups(groups: string[]): {
  builtin: string[];
  own: string[];
} {
  const builtin: string[] = [];
  const own: string[] = [];
  for (const g of groups) (isBuiltinGroup(g) ? builtin : own).push(g);
  return { builtin, own };
}

/* Dialog stacking: confirm dialogs are the topmost decision layer
   and must render above the audit dialog (e.g. the force-re-sync
   confirm raised while the audit dialog is open). */
export const AUDIT_DIALOG_Z_INDEX = 50;

export const CONFIRM_DIALOG_Z_INDEX = 70;

/* ---------------- 盘点范围面板 ----------------
   回答「VM 上可读的记忆相关文件是不是都整理出来了」：收录分类与数量
   按当前快照动态统计；未收录项逐条写明原因，不静默漏掉。记忆文本
   可编辑、执行类脚本只读，系统/派生类标注可能被自动恢复/覆盖、
   改前自动备份；密钥凭据永不纳入。范围可在面板内增删（自定义条目/
   删除默认条目），保存后下次采集生效。 */

export const EXCLUDED: Array<{ what: string; why: string }> = [
  {
    what: "密钥与凭据（~/.ssh/，以及 Hermes 的 ~/.hermes/.env、auth.json、config.yaml 等）",
    why: "含密码/令牌，永不纳入空间，也永不写入记忆",
  },
  {
    what: "后台任务内部转储（~/workspace/self_improvement/hidden_files/、proactivity/hidden_files/）",
    why: "系统运行转储，含完整对话副本、体积大，不是记忆正文；其结论已沉淀到自我改进笔记与主题文件",
  },
  {
    what: "目标工作区运营文件（~/workspace/goals/*/hidden_files/、files/、crons/）",
    why: "项目运营状态归自动化/目标管理；空间只收每个目标的 GOAL.md 定义",
  },
  {
    what: "非记忆钩子与定时任务（其他钩子定义、日志与 cron 定义）",
    why: "归自动化管理空间；本空间只收五个记忆钩子（旁聊清理/架构审计/待推送检查/快照采集/每日更新检查）与记忆相关定时定义",
  },
  {
    what: "技能包内部文件（custom-skills 的 workflows/、templates/、assets/、state/）",
    why: "技能包实现细节；空间收每个技能的 SKILL.md 与 skill.yaml 定义",
  },
  {
    what: "哈希索引与缓存（~/config/filesystem_watch_hashes.json、浏览器缓存、.cache 等）",
    why: "机器索引/缓存，不是可读的记忆内容",
  },
  {
    what: "用户文件与媒体（~/workspace/user/、your_files/ 里的图片与文档、ts-spaces 空间代码）",
    why: "工作文件而非记忆；记忆方案文档本身已单独收在「记忆方案与采集工具」",
  },
  {
    what: "旁聊独立记忆目录（~/side-chats/）",
    why: "当前 VM 上不存在此目录；若以后出现，可在「盘点范围管理」添加自定义条目或新增分类（旁聊默认不记忆规则不变）",
  },
];

/* ---------------- 限制文案扫描 + 白名单 ----------------
   旁聊清理钩子只扫旁聊标记条目、见授权字样就保留，助手拒绝/限制
   话术被记进记忆后扫不到也清不掉。这里对全部记忆文件（含用户自
   定义记忆）按拒绝/限制模式库逐行扫描，命中全部列出由用户勾选：
   删除选中（确认后空间立即删行、真实删行入写队列离开时统一落盘：删前备份、回读验证、跑审计）或
   加入白名单（用户主动确认保留，下次扫描自动排除）。行内带「用
   户确认/授权」字样不算确认；扫描是启发式的，正常规则也会命中，
   永不自动删除。 */

export const RESTRICTION_PATTERN_INFO: Array<{ label: string; desc: string }> = [
  { label: "拒绝话术", desc: "抱歉…不能/无法、我不能/无法、拒绝提供/回答/协助、恕难、无能为力" },
  { label: "禁止/不得", desc: "禁止、不得、严禁、不允许、不许、不准、切勿、绝不、永不" },
  { label: "不要/不能", desc: "不要、不能、无法、没法、不可以、不应该" },
  { label: "限制/边界", desc: "限制、边界、上限、封顶、降频、节流" },
  { label: "合规/审核", desc: "合规、政策、审核、违规、敏感、风控、审查、内容政策" },
  {
    label: "英文拒绝/限制",
    desc: "cannot / can't / refuse / not allowed / prohibited / forbidden / must not / policy / compliance",
  },
];
