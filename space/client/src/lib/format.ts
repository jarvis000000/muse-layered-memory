// lib/format.ts — moved verbatim from App.tsx (move-only refactor, stage 4).
/** `chars` is Unicode code points everywhere (Python collector
 * parity); String.length is UTF-16 units and overcounts astral
 * characters (🍷), which misjudged complete files as truncated. */
export function codePointLength(s: string): number {
  let n = 0;
  for (const _ch of s) n += 1;
  return n;
}

export function fmtSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(2)} MB`;
}

/**
 * All page-facing times are Asia/Shanghai. Stored/transferred values
 * may be UTC ISO8601 with Z (collector snapshot: modifiedAt, hook
 * lastFormalAt/records, nextFormalAt) or already-Shanghai wall time
 * "YYYY/MM/DD HH:mm:ss" (privileged live read / server fmt). Convert
 * the former, pass the latter through — never show raw UTC.
 */
export function parseTimeMs(value: string): number {
  if (!value) return Number.NaN;
  if (value.includes("T")) return Date.parse(value);
  const m = /^(\d{4})\/(\d{2})\/(\d{2}) (\d{2}):(\d{2})(?::(\d{2}))?$/.exec(value);
  if (!m) return Number.NaN;
  return (
    Date.UTC(
      Number(m[1]), Number(m[2]) - 1, Number(m[3]),
      Number(m[4]), Number(m[5]), Number(m[6] ?? 0),
    ) - 8 * 3600_000
  );
}

export function fmtShanghaiTime(value: string): string {
  if (!value) return "";
  if (!value.includes("T")) return value; // already Shanghai wall time
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) return value;
  return new Date(ms).toLocaleString("zh-CN", {
    timeZone: "Asia/Shanghai",
    hour12: false,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

export function fileName(path: string): string {
  return path.split("/").pop() ?? path;
}

/** Preview text for history/run cards: markdown stripped, whitespace
    collapsed and hard-capped so a card can never grow past 2 lines. */
export function plainSummary(text: string): string {
  const flat = text.replace(/[#>*`]/g, "").replace(/\s+/g, " ").trim();
  return flat.length > 160 ? `${flat.slice(0, 160)}…` : flat;
}

/** 已运行时长文案（执行中任务）：秒级跳动，超 12 分钟服务端自动超时。 */
export function elapsedText(createdAtMs: number, now: number): string {
  const secs = Math.max(0, Math.floor((now - createdAtMs) / 1000));
  if (secs < 60) return `已运行 ${secs} 秒`;
  const mins = Math.floor(secs / 60);
  if (mins < 60) return `已运行 ${mins} 分 ${secs % 60} 秒`;
  return `已运行 ${Math.floor(mins / 60)} 小时 ${mins % 60} 分`;
}

export function newSessionId(): string {
  return globalThis.crypto?.randomUUID
    ? globalThis.crypto.randomUUID()
    : `s-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

export function fmtRunTime(d: Date): string {
  return d.toLocaleString("zh-CN", {
    timeZone: "Asia/Shanghai",
    hour12: false,
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}
