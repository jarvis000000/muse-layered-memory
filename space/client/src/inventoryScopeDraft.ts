/**
 * Inventory-scope （盘点范围） draft arithmetic, extracted from
 * App.tsx so the dirty/save consistency rules are behaviour-
 * tested instead of pinned by source text.
 *
 * Two inconsistencies this fixes:
 * - dirty was "a draft array exists", so editing an entry and
 *   reverting it (or removing a default then restoring it)
 *   stayed dirty forever: the save button stayed enabled and
 *   saving re-enqueued an identical scope. Dirty is now a
 *   content comparison against the server state.
 * - typed-but-not-added input and an in-progress inline edit
 *   counted as dirty but were NOT part of what requestSave
 *   submitted: clicking 保存 saved the old list, announced
 *   success, and left the typed entry unsaved. The effective
 *   list a save submits now folds both in.
 */

export interface ScopeDraftState {
  /** Server-saved custom entries (display form, dirs end /). */
  serverAdded: string[];
  /** Server-saved removed default ids. */
  serverRemoved: string[];
  /** Draft custom entries, null = following server state. */
  draftAdded: string[] | null;
  /** Draft removed default ids, null = following server. */
  draftRemoved: string[] | null;
  /** Typed-but-not-added entry input. */
  newEntry: string;
  /** Inline edit row index, -1 = none. */
  editIndex: number;
  /** Inline edit input value. */
  editValue: string;
}

const sameList = (a: string[], b: string[]): boolean =>
  a.length === b.length && a.every((x, i) => x === b[i]);

/** Custom entries as currently displayed (draft or server). */
export function scopeAddedView(state: ScopeDraftState): string[] {
  return state.draftAdded ?? state.serverAdded;
}

/** Removed defaults as currently displayed (draft or server). */
export function scopeRemovedView(state: ScopeDraftState): string[] {
  return state.draftRemoved ?? state.serverRemoved;
}

/**
 * Apply an inline edit to the displayed list. Clearing the
 * edit box removes the entry — the same outcome as its 删除
 * button and the only saveable reading of an empty row: the
 * server rejects empty entries, so folding a cleared edit
 * back to the old value (the old behaviour) made dirty flip
 * false and the save/放弃 buttons vanish mid-edit, while
 * committing "" submitted a row validation always refused.
 */
export function applyScopeEdit(
  added: string[],
  editIndex: number,
  editValue: string,
): string[] {
  if (editIndex < 0 || editIndex >= added.length) return [...added];
  const edited = editValue.trim();
  if (!edited) return added.filter((_, i) => i !== editIndex);
  const next = [...added];
  next[editIndex] = edited;
  return next;
}

/**
 * The custom-entry list a save must submit: displayed list
 * with the in-progress inline edit applied (a cleared edit
 * removes its entry, see applyScopeEdit) and the typed entry
 * appended (trimmed; an exact duplicate of an existing entry
 * is not appended twice — the server would dedupe it anyway,
 * and appending it made the post-save draft compare unequal
 * to the saved state).
 */
export function effectiveScopeAdded(state: ScopeDraftState): string[] {
  const next = applyScopeEdit(
    scopeAddedView(state),
    state.editIndex,
    state.editValue,
  );
  const typed = state.newEntry.trim();
  if (typed && !next.includes(typed)) next.push(typed);
  return next;
}

/**
 * Dirty = the effective save payload differs from the server
 * state. Uncommitted input that folds back to the server
 * state (typed entry already present, edit reverted) is not
 * dirty; a draft identical to the server is not dirty.
 */
export function isScopeDraftDirty(state: ScopeDraftState): boolean {
  return (
    !sameList(effectiveScopeAdded(state), state.serverAdded) ||
    !sameList(scopeRemovedView(state), state.serverRemoved)
  );
}

/**
 * Unsaved-draft preservation across in-app navigation. The
 * scope manager unmounts when the owner switches category /
 * view, and its draft lived only in component state — leaving
 * silently discarded unsaved scope edits (the file editor
 * confirms discard; this panel had no guard at all). The
 * manager now mirrors every dirty draft here and re-seeds
 * from it on remount, so switching away and back restores
 * the exact draft (including typed/inline-edit input) for
 * save or explicit 放弃； a clean/save/discard state clears
 * it. Page unload is guarded separately by the manager's
 * beforeunload prompt while dirty. Module state only: a
 * reload starts clean, matching the file editor's draft.
 */
export interface PreservedScopeDraft {
  draftAdded: string[] | null;
  draftRemoved: string[] | null;
  newEntry: string;
  editIndex: number;
  editValue: string;
}

let preservedScopeDraft: PreservedScopeDraft | null = null;

const copyPreserved = (
  draft: PreservedScopeDraft,
): PreservedScopeDraft => ({
  draftAdded: draft.draftAdded ? [...draft.draftAdded] : null,
  draftRemoved: draft.draftRemoved ? [...draft.draftRemoved] : null,
  newEntry: draft.newEntry,
  editIndex: draft.editIndex,
  editValue: draft.editValue,
});

/** Mirror the current dirty draft (copied; later mutation of
 *  the component arrays must not rewrite the preserved one). */
export function preserveScopeDraft(draft: PreservedScopeDraft): void {
  preservedScopeDraft = copyPreserved(draft);
}

/** The preserved draft to re-seed a remounted manager with. */
export function peekPreservedScopeDraft(): PreservedScopeDraft | null {
  return preservedScopeDraft ? copyPreserved(preservedScopeDraft) : null;
}

/** Drop the preserved draft (saved, discarded, or clean). */
export function clearPreservedScopeDraft(): void {
  preservedScopeDraft = null;
}
