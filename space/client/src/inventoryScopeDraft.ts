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
 * The custom-entry list a save must submit: displayed list
 * with the in-progress inline edit applied and the typed
 * entry appended (trimmed; an exact duplicate of an existing
 * entry is not appended twice — the server would dedupe it
 * anyway, and appending it made the post-save draft compare
 * unequal to the saved state).
 */
export function effectiveScopeAdded(state: ScopeDraftState): string[] {
  const next = [...scopeAddedView(state)];
  if (state.editIndex >= 0 && state.editIndex < next.length) {
    const edited = state.editValue.trim();
    if (edited && edited !== next[state.editIndex]) {
      next[state.editIndex] = edited;
    }
  }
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
