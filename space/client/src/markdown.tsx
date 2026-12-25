import type { ReactNode } from "react";

// Minimal, safe Markdown renderer for memory files and Muse replies.
// React text nodes only (no innerHTML). File paths mentioned in text
// (~/memory/topics/x.md, memory/.md, bare unique x.md, with an
// optional :line suffix) become clickable when they resolve to a managed
// file; clicking calls onOpenPath with the canonical path.

export type PathResolver = (candidate: string) => string | null;

export function makePathResolver(paths: string[]): PathResolver {
  const byPath = new Map<string, string>();
  const byBase = new Map<string, string | null>();
  for (const p of paths) {
    byPath.set(p, p);
    const base = p.split("/").pop() ?? p;
    byBase.set(base, byBase.has(base) ? null : p);
  }
  return (candidate: string) => {
    const c = candidate.trim().replace(/:\d+$/, "");
    if (byPath.has(c)) return byPath.get(c) ?? null;
    if (!c.startsWith("~/") && c.includes("/")) {
      const withTilde = `~/${c}`;
      if (byPath.has(withTilde)) return withTilde;
    }
    if (!c.includes("/")) {
      return byBase.get(c) ?? null;
    }
    return null;
  };
}

const PATH_RE =
  /(~(?:\/[\w.-]+)+\.(?:md|sh|py|jsonl|json|txt)|(?:memory|workspace|hooks)(?:\/[\w.-]+)+\.(?:md|sh|py|jsonl|json|txt)|[\w-]+\.md)(?::(\d+))?/g;

interface MdProps {
  resolvePath: PathResolver;
  onOpenPath: (path: string) => void;
}

function PathLink({
  text,
  target,
  onOpenPath,
  code,
}: {
  text: string;
  target: string;
  onOpenPath: (path: string) => void;
  code?: boolean;
}) {
  return (
    <button
      type="button"
      onClick={() => onOpenPath(target)}
      aria-label={`打开文件 ${target}`}
      title={`打开 ${target}`}
      className={`font-path break-all py-0.5 text-left text-[0.92em] text-[var(--accent)] underline decoration-dotted underline-offset-2 ${
        code ? "rounded bg-[var(--surface-alt)] px-1 py-0.5" : ""
      }`}
      style={{ minHeight: 0 }}
    >
      {text}
    </button>
  );
}

/** Split plain text, linkifying resolvable file paths. */
function linkify(text: string, props: MdProps, keyPrefix: string): ReactNode[] {
  const out: ReactNode[] = [];
  let last = 0;
  let i = 0;
  PATH_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = PATH_RE.exec(text)) !== null) {
    const start = m.index;
    const before = start > 0 ? text[start - 1] : "";
    // Part of a longer path/word (e.g. inside a URL): leave as plain text.
    if (before && /[\w/.-]/.test(before)) continue;
    const candidate = m[1] ?? "";
    const target = props.resolvePath(candidate);
    if (!target) continue;
    if (start > last) out.push(text.slice(last, start));
    out.push(
      <PathLink
        key={`${keyPrefix}-p${i++}`}
        text={m[0]}
        target={target}
        onOpenPath={props.onOpenPath}
      />,
    );
    last = start + m[0].length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out.length > 0 ? out : [text];
}

const INLINE_RE =
  /(`[^`\n]+`)|(\*\*\S(?:[^*]*\S)?\*\*)|(\*\S(?:[^*\n]*\S)?\*)|(~~[^~\n]+~~)|(\[([^\]\n]+)\]\(([^)\s]+)\))/;

function renderInline(text: string, props: MdProps, keyPrefix: string): ReactNode[] {
  const out: ReactNode[] = [];
  let rest = text;
  let i = 0;
  while (rest.length > 0) {
    const m = INLINE_RE.exec(rest);
    if (!m || m.index === undefined) {
      out.push(...linkify(rest, props, `${keyPrefix}-t${i}`));
      break;
    }
    if (m.index > 0) {
      out.push(...linkify(rest.slice(0, m.index), props, `${keyPrefix}-t${i}`));
    }
    const token = m[0];
    const key = `${keyPrefix}-i${i++}`;
    if (m[1]) {
      const code = token.slice(1, -1);
      const target = props.resolvePath(code.trim());
      out.push(
        target ? (
          <PathLink key={key} text={code} target={target} onOpenPath={props.onOpenPath} code />
        ) : (
          <code
            key={key}
            className="font-path break-all rounded bg-[var(--surface-alt)] px-1 py-0.5 text-[0.92em]"
          >
            {code}
          </code>
        ),
      );
    } else if (m[2]) {
      out.push(
        <strong key={key} className="font-semibold">
          {renderInline(token.slice(2, -2), props, key)}
        </strong>,
      );
    } else if (m[3]) {
      out.push(<em key={key}>{renderInline(token.slice(1, -1), props, key)}</em>);
    } else if (m[4]) {
      out.push(<del key={key}>{renderInline(token.slice(2, -2), props, key)}</del>);
    } else if (m[5]) {
      const label = m[6] ?? "";
      const url = m[7] ?? "";
      const target = props.resolvePath(url);
      if (target) {
        out.push(
          <PathLink key={key} text={label} target={target} onOpenPath={props.onOpenPath} />,
        );
      } else if (/^https?:\/\//.test(url)) {
        out.push(
          <a
            key={key}
            href={url}
            target="_blank"
            rel="noreferrer"
            className="break-all text-[var(--accent)] underline underline-offset-2"
          >
            {label}
          </a>,
        );
      } else {
        out.push(...linkify(label, props, key));
      }
    }
    rest = rest.slice(m.index + token.length);
  }
  return out;
}

function splitTableRow(line: string): string[] {
  return line
    .trim()
    .replace(/^\|/, "")
    .replace(/\|$/, "")
    .split("|")
    .map((c) => c.trim());
}

const HEADING_CLS = [
  "font-serif-cn mt-5 text-lg font-semibold md:text-xl",
  "font-serif-cn mt-5 text-base font-semibold md:text-lg",
  "font-serif-cn mt-4 text-[15px] font-semibold md:text-base",
  "mt-3 text-sm font-semibold",
  "mt-3 text-sm font-semibold",
  "mt-3 text-sm font-semibold",
];

export function Markdown({
  text,
  resolvePath,
  onOpenPath,
}: { text: string } & MdProps) {
  const props: MdProps = { resolvePath, onOpenPath };
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const blocks: ReactNode[] = [];
  let i = 0;
  let k = 0;

  while (i < lines.length) {
    const line = lines[i] ?? "";
    const trimmed = line.trim();

    if (!trimmed) {
      i++;
      continue;
    }

    // Fenced code block: plain, no linkify.
    if (/^```/.test(trimmed)) {
      const buf: string[] = [];
      i++;
      while (i < lines.length && !/^```/.test((lines[i] ?? "").trim())) {
        buf.push(lines[i] ?? "");
        i++;
      }
      i++; // closing fence
      blocks.push(
        <pre
          key={k++}
          className="font-path scroll-thin mt-3 max-w-full overflow-x-auto rounded-[var(--radius)] bg-[var(--surface-alt)] px-3 py-2.5 text-xs leading-relaxed md:text-[13px]"
        >
          {buf.join("\n")}
        </pre>,
      );
      continue;
    }

    const heading = /^(#{1,6})\s+(.*)$/.exec(trimmed);
    if (heading) {
      const level = Math.min((heading[1] ?? "#").length, 6);
      const Tag = `h${level}` as "h1" | "h2" | "h3" | "h4" | "h5" | "h6";
      blocks.push(
        <Tag key={k++} className={HEADING_CLS[level - 1]}>
          {renderInline(heading[2] ?? "", props, `h${k}`)}
        </Tag>,
      );
      i++;
      continue;
    }

    if (/^(-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
      blocks.push(<hr key={k++} className="mt-4 border-[var(--border)]" />);
      i++;
      continue;
    }

    // Table: header row + separator row + body rows.
    const next = (lines[i + 1] ?? "").trim();
    if (
      trimmed.startsWith("|") &&
      /^\|?[\s:|-]+\|?$/.test(next) &&
      next.includes("-")
    ) {
      const header = splitTableRow(trimmed);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && (lines[i] ?? "").trim().startsWith("|")) {
        rows.push(splitTableRow(lines[i] ?? ""));
        i++;
      }
      blocks.push(
        <div key={k++} className="scroll-thin mt-3 max-w-full overflow-x-auto overscroll-contain rounded-[var(--radius)] border border-[var(--border)]">
          <table className="w-full border-collapse text-xs sm:text-[13px] md:text-sm">
            <thead>
              <tr className="bg-[var(--surface-alt)]">
                {header.map((c, ci) => (
                  <th key={ci} className="break-words px-2 py-1.5 text-left font-semibold [overflow-wrap:anywhere] md:px-3 md:py-2">
                    {renderInline(c, props, `th${k}-${ci}`)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((row, ri) => (
                <tr key={ri} className="border-t border-[var(--border)] align-top">
                  {header.map((_, ci) => (
                    <td key={ci} className="break-words px-2 py-1.5 [overflow-wrap:anywhere] md:px-3 md:py-2">
                      {renderInline(row[ci] ?? "", props, `td${k}-${ri}-${ci}`)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>,
      );
      continue;
    }

    // Blockquote.
    if (trimmed.startsWith(">")) {
      const buf: string[] = [];
      while (i < lines.length && (lines[i] ?? "").trim().startsWith(">")) {
        buf.push((lines[i] ?? "").trim().replace(/^>\s?/, ""));
        i++;
      }
      blocks.push(
        <blockquote
          key={k++}
          className="mt-3 border-l-2 border-[var(--border)] pl-3 text-[var(--dim)]"
        >
          {buf.map((b, bi) => (
            <p key={bi} className={bi > 0 ? "mt-1" : undefined}>
              {renderInline(b, props, `q${k}-${bi}`)}
            </p>
          ))}
        </blockquote>,
      );
      continue;
    }

    // List (flat rows, indent by level).
    if (/^\s*([-*+]|\d+[.)])\s+/.test(line)) {
      const items: Array<{ level: number; marker: string; body: string }> = [];
      while (i < lines.length) {
        const m = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/.exec(lines[i] ?? "");
        if (!m) break;
        const level = Math.floor((m[1] ?? "").length / 2);
        const rawMarker = m[2] ?? "-";
        const marker = /^\d/.test(rawMarker) ? rawMarker : "•";
        let body = m[3] ?? "";
        const check = /^\[([ xX])\]\s+(.*)$/.exec(body);
        if (check) body = `${check[1]?.toLowerCase() === "x" ? "☑" : "☐"} ${check[2] ?? ""}`;
        items.push({ level, marker, body });
        i++;
      }
      blocks.push(
        <div key={k++} className="mt-2 space-y-1">
          {items.map((item, ii) => (
            <div
              key={ii}
              className="flex gap-2"
              style={{ paddingLeft: `${Math.min(item.level, 4) * 1.1}rem` }}
            >
              <span className="shrink-0 text-[var(--dim)]">{item.marker}</span>
              <span className="min-w-0">{renderInline(item.body, props, `li${k}-${ii}`)}</span>
            </div>
          ))}
        </div>,
      );
      continue;
    }

    // Paragraph: consecutive plain lines.
    const buf: string[] = [trimmed];
    i++;
    while (i < lines.length) {
      const l = lines[i] ?? "";
      const t = l.trim();
      if (
        !t ||
        /^```/.test(t) ||
        /^#{1,6}\s+/.test(t) ||
        /^(-{3,}|\*{3,}|_{3,})$/.test(t) ||
        t.startsWith(">") ||
        t.startsWith("|") ||
        /^\s*([-*+]|\d+[.)])\s+/.test(l)
      ) {
        break;
      }
      buf.push(t);
      i++;
    }
    blocks.push(
      <p key={k++} className="mt-2 leading-relaxed">
        {renderInline(buf.join(" "), props, `p${k}`)}
      </p>,
    );
  }

  return (
    <div className="break-words text-[15px] leading-relaxed md:text-sm [&>*:first-child]:mt-0">
      {blocks}
    </div>
  );
}
