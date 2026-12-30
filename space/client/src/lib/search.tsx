// lib/search.ts — moved verbatim from App.tsx (move-only refactor, stage 4).
import { type ReactNode } from "react";
import { type HitOccurrence } from "../types";

/** All non-overlapping case-insensitive occurrences, in document order.
    Preview marks and editor backdrop marks use the same order, so
    occurrence N here is mark N there; the editor jump uses the
    offset to select the text. */
export function findOccurrences(text: string, keyword: string): HitOccurrence[] {
  if (!keyword) return [];
  const lower = text.toLowerCase();
  const needle = keyword.toLowerCase();
  const hits: HitOccurrence[] = [];
  let from = 0;
  let line = 1;
  let scannedTo = 0;
  for (;;) {
    const at = lower.indexOf(needle, from);
    if (at === -1) break;
    for (let i = scannedTo; i < at; i++) if (text[i] === "\n") line++;
    scannedTo = at;
    hits.push({ offset: at, line });
    from = at + keyword.length;
  }
  return hits;
}

/** Wrap every keyword occurrence in <mark>, in document order.
    variant=preview: rendered-text marks (current solid accent).
    variant=editor: backdrop marks behind the transparent textarea —
    background only, no padding/weight change, so glyphs align
    exactly with the editor text above them. */
export function markOccurrences(
  text: string,
  keyword: string,
  currentHit: number,
  variant: "preview" | "editor",
  registerHitRef?: (index: number, el: HTMLElement | null) => void,
): ReactNode[] {
  if (!keyword) return [text];
  const lower = text.toLowerCase();
  const needle = keyword.toLowerCase();
  const out: ReactNode[] = [];
  let from = 0;
  let occ = -1;
  let k = 0;
  for (;;) {
    const at = lower.indexOf(needle, from);
    if (at === -1) break;
    occ++;
    const index = occ;
    const isCurrent = index === currentHit;
    if (at > from) out.push(text.slice(from, at));
    out.push(
      <mark
        key={k++}
        ref={registerHitRef ? (el) => registerHitRef(index, el) : undefined}
        aria-current={isCurrent ? "true" : undefined}
        className={
          variant === "editor"
            ? isCurrent
              ? "rounded-sm bg-[color-mix(in_srgb,var(--accent)_55%,transparent)] text-transparent ring-2 ring-[var(--warn)]"
              : "rounded-sm bg-[color-mix(in_srgb,var(--accent)_28%,transparent)] text-transparent"
            : isCurrent
              ? "rounded-sm bg-[var(--accent)] px-0.5 font-semibold text-[var(--on-accent)] ring-2 ring-[var(--warn)]"
              : "rounded-sm bg-[color-mix(in_srgb,var(--accent)_28%,transparent)] px-0.5 text-[var(--text)]"
        }
      >
        {text.slice(at, at + keyword.length)}
      </mark>,
    );
    from = at + keyword.length;
  }
  if (from < text.length) out.push(text.slice(from));
  return out.length > 0 ? out : [text];
}
