import { memo, useEffect, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { api } from "./api";

// Minimal, safe Markdown renderer for memory files and Muse replies.
// React text nodes only (no innerHTML). File paths mentioned in text
// (~/memory/topics/x.md, memory/.md, bare unique x.md, with an
// optional :line suffix) become clickable when they resolve to a managed
// file; clicking calls onOpenPath with the canonical path. Image paths
// (~/workspace/your_files/xxx.jpg and friends) are clickable too — they
// are not managed memory files, so they open an in-page image preview
// (server reads the owner's image bytes directly) instead of a file page.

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

/** Canonical ~/… path for an image reference, or null when the path is
    not an image under the owner's output/media folders (the only places
    the server will read image bytes from). Accepts ~/workspace/…,
    workspace/…, your_files/… and user/media_library/image/… forms. */
export function resolveImagePath(candidate: string): string | null {
  let c = candidate.trim().replace(/:\d+$/, "");
  if (c.startsWith("your_files/")) c = `workspace/${c}`;
  const rel = c.replace(/^~\//, "");
  if (rel.includes("..")) return null;
  if (
    /^(workspace\/your_files|workspace\/user|user\/media_library\/image)\/.+\.(jpe?g|png|gif|webp)$/i.test(
      rel,
    )
  ) {
    return `~/${rel}`;
  }
  return null;
}

const PATH_RE =
  /(~(?:\/[^\s`"'()\[\]<>|，。；：、]+)+\.(?:jpe?g|png|gif|webp)|(?:workspace|your_files|user)(?:\/[^\s`"'()\[\]<>|，。；：、]+)+\.(?:jpe?g|png|gif|webp)|~(?:\/[\w.-]+)+\.(?:md|sh|py|jsonl|json|txt)|(?:memory|workspace|hooks)(?:\/[\w.-]+)+\.(?:md|sh|py|jsonl|json|txt)|[\w-]+\.md)(?::(\d+))?/gi;

/** Search-hit highlighting inside the *rendered* preview: every
    keyword occurrence in rendered text (headings, paragraphs, lists,
    tables, quotes, code) is wrapped in <mark> in document order, the
    current occurrence solid accent. Preview stays preview — hits
    never switch the file into a plain-text/edit-looking view. The
    counter is created per Markdown render and incremented as blocks
    are built, so mark indexes line up with prev/next navigation. */
export interface MdHighlight {
  keyword: string;
  currentHit: number;
  registerHitRef: (index: number, el: HTMLElement | null) => void;
}

interface MdProps {
  resolvePath: PathResolver;
  onOpenPath: (path: string) => void;
  onOpenImage: (path: string) => void;
  highlight: (MdHighlight & { counter: { n: number } }) | null;
}

/** Split plain text by keyword occurrences, wrapping each in <mark>. */
function markText(text: string, props: MdProps, keyPrefix: string): ReactNode[] {
  const hl = props.highlight;
  if (!hl || !hl.keyword) return [text];
  const lower = text.toLowerCase();
  const needle = hl.keyword.toLowerCase();
  if (!lower.includes(needle)) return [text];
  const out: ReactNode[] = [];
  let from = 0;
  let k = 0;
  for (;;) {
    const at = lower.indexOf(needle, from);
    if (at === -1) break;
    const occ = hl.counter.n++;
    const isCurrent = occ === hl.currentHit;
    if (at > from) out.push(text.slice(from, at));
    out.push(
      <mark
        key={`${keyPrefix}-m${k++}`}
        ref={(el) => hl.registerHitRef(occ, el)}
        aria-current={isCurrent ? "true" : undefined}
        className={
          isCurrent
            ? "rounded-sm bg-[var(--accent)] px-0.5 font-semibold text-[var(--on-accent)] ring-2 ring-[var(--warn)]"
            : "rounded-sm bg-[color-mix(in_srgb,var(--accent)_28%,transparent)] px-0.5 text-[var(--text)]"
        }
      >
        {text.slice(at, at + hl.keyword.length)}
      </mark>,
    );
    from = at + hl.keyword.length;
  }
  if (from < text.length) out.push(text.slice(from));
  return out;
}

function PathLink({
  text,
  target,
  onOpenPath,
  code,
  props,
}: {
  text: string;
  target: string;
  onOpenPath: (path: string) => void;
  code?: boolean;
  props: MdProps;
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
      {markText(text, props, `pl-${target}`)}
    </button>
  );
}

function ImageLink({
  text,
  target,
  onOpenImage,
  code,
  props,
}: {
  text: string;
  target: string;
  onOpenImage: (path: string) => void;
  code?: boolean;
  props: MdProps;
}) {
  return (
    <button
      type="button"
      onClick={() => onOpenImage(target)}
      aria-label={`预览图片 ${target}`}
      title={`预览图片 ${target}`}
      className={`font-path break-all py-0.5 text-left text-[0.92em] text-[var(--accent)] underline decoration-dotted underline-offset-2 ${
        code ? "rounded bg-[var(--surface-alt)] px-1 py-0.5" : ""
      }`}
      style={{ minHeight: 0 }}
    >
      {markText(text, props, `il-${target}`)}
    </button>
  );
}

/** Split plain text, linkifying resolvable file paths and image paths. */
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
    const imageTarget = resolveImagePath(candidate);
    const target = imageTarget ?? props.resolvePath(candidate);
    if (!target) continue;
    if (start > last) out.push(...markText(text.slice(last, start), props, `${keyPrefix}-s${i}`));
    out.push(
      imageTarget ? (
        <ImageLink
          key={`${keyPrefix}-p${i++}`}
          text={m[0]}
          target={imageTarget}
          onOpenImage={props.onOpenImage}
          props={props}
        />
      ) : (
        <PathLink
          key={`${keyPrefix}-p${i++}`}
          text={m[0]}
          target={target}
          onOpenPath={props.onOpenPath}
          props={props}
        />
      ),
    );
    last = start + m[0].length;
  }
  if (last < text.length) out.push(...markText(text.slice(last), props, `${keyPrefix}-tail`));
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
      const imageTarget = resolveImagePath(code.trim());
      const target = imageTarget ?? props.resolvePath(code.trim());
      out.push(
        imageTarget ? (
          <ImageLink key={key} text={code} target={imageTarget} onOpenImage={props.onOpenImage} code props={props} />
        ) : target ? (
          <PathLink key={key} text={code} target={target} onOpenPath={props.onOpenPath} code props={props} />
        ) : (
          <code
            key={key}
            className="font-path break-all rounded bg-[var(--surface-alt)] px-1 py-0.5 text-[0.92em]"
          >
            {markText(code, props, key)}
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
      const imageTarget = resolveImagePath(url);
      const target = imageTarget ?? props.resolvePath(url);
      if (imageTarget) {
        out.push(
          <ImageLink key={key} text={label} target={imageTarget} onOpenImage={props.onOpenImage} props={props} />,
        );
      } else if (target) {
        out.push(
          <PathLink key={key} text={label} target={target} onOpenPath={props.onOpenPath} props={props} />,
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
            {markText(label, props, key)}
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

/** In-page preview for a path-referenced owner image. Cached images
    open instantly; a first-time image is fetched from the owner's
    home by Muse (the space runtime cannot read home files directly),
    so the dialog polls until the bytes land in the cache. Errors are
    shown honestly with a retry instead of a broken-image icon. */
function ImagePreview({ path, onClose }: { path: string; onClose: () => void }) {
  const [state, setState] = useState<
    | { kind: "loading" }
    | { kind: "pending" }
    | { kind: "ready"; src: string; sizeBytes: number }
    | { kind: "error"; error: string }
  >({ kind: "loading" });
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    setState({ kind: "loading" });
    const apply = (r: { status: string; url: string; sizeBytes: number; error: string }) => {
      if (cancelled) return;
      if (r.status === "ready" && r.url) {
        setState({ kind: "ready", src: r.url, sizeBytes: r.sizeBytes });
      } else if (r.status === "pending") {
        setState({ kind: "pending" });
        timer = setTimeout(poll, 2500);
      } else {
        setState({ kind: "error", error: r.error || "图片读取失败，请重试。" });
      }
    };
    const fail = (e: unknown) => {
      if (!cancelled) {
        setState({
          kind: "error",
          error: e instanceof Error ? e.message : "图片读取失败，请重试。",
        });
      }
    };
    const poll = () => {
      api.getImagePreview({ path }).then(apply).catch(fail);
    };
    api
      .readImageFile({ path, force: attempt > 0 })
      .then(apply)
      .catch(fail);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    document.addEventListener("keydown", onKey);
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
      document.removeEventListener("keydown", onKey);
    };
  }, [path, onClose, attempt]);
  return createPortal(
    <div
      className="fixed inset-0 z-[90] flex items-end justify-center bg-black/60 sm:items-center sm:p-4"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={`图片预览 ${path}`}
        className="scroll-thin max-h-[92dvh] w-full max-w-2xl overflow-y-auto overscroll-contain rounded-t-lg border border-[var(--border)] bg-[var(--bg)] px-4 py-4 shadow-xl sm:rounded-lg"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-start gap-2">
          <p className="font-path min-w-0 flex-1 break-all text-[13px] font-medium">
            {path}
            {state.kind === "ready" &&
              ` · ${(state.sizeBytes / 1024).toFixed(0)} KB`}
          </p>
          {state.kind === "ready" && (
            <button
              type="button"
              onClick={() => setAttempt((n) => n + 1)}
              aria-label="重新读取图片"
              className="shrink-0 rounded-md border border-[var(--border)] bg-[var(--surface)] px-3 py-1.5 text-sm"
            >
              重新读取
            </button>
          )}
          <button
            type="button"
            onClick={onClose}
            aria-label="关闭图片预览"
            className="flex h-11 w-11 shrink-0 items-center justify-center rounded-md border border-[var(--border)] bg-[var(--surface)] text-sm md:h-auto md:w-auto md:px-3 md:py-1.5"
          >
            关闭
          </button>
        </div>
        {state.kind === "loading" && (
          <p className="py-10 text-center text-sm text-[var(--dim)]">正在打开图片…</p>
        )}
        {state.kind === "pending" && (
          <p className="py-10 text-center text-sm text-[var(--dim)]">
            正在从本机读取图片…首次打开需要 Muse 把图片送进空间，之后直接打开。
          </p>
        )}
        {state.kind === "error" && (
          <div className="py-6 text-center">
            <p role="alert" className="text-sm text-[var(--accent)]">
              {state.error}
            </p>
            <button
              type="button"
              onClick={() => setAttempt((n) => n + 1)}
              aria-label="重试打开图片"
              className="mt-3 rounded-md border border-[var(--border)] bg-[var(--surface)] px-4 py-2 text-sm"
            >
              重试
            </button>
          </div>
        )}
        {state.kind === "ready" && (
          <img
            src={state.src}
            alt={path.split("/").pop() ?? path}
            className="mt-3 max-h-[70dvh] w-full rounded-md object-contain"
          />
        )}
        <div aria-hidden="true" className="pb-safe" />
      </div>
    </div>,
    document.body,
  );
}

export const Markdown = memo(function Markdown({
  text,
  resolvePath,
  onOpenPath,
  highlight = null,
}: { text: string; highlight?: MdHighlight | null } & Omit<
  MdProps,
  "onOpenImage" | "highlight"
>) {
  const [imagePath, setImagePath] = useState<string | null>(null);
  const props: MdProps = {
    resolvePath,
    onOpenPath,
    onOpenImage: setImagePath,
    highlight: highlight ? { ...highlight, counter: { n: 0 } } : null,
  };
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
          {markText(buf.join("\n"), props, `cb${k}`)}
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
      {imagePath && (
        <ImagePreview path={imagePath} onClose={() => setImagePath(null)} />
      )}
    </div>
  );
});
