import { useSyncExternalStore } from "react";

/**
 * Unsaved edits, by the page they were made on. They live outside React so a page bb unmounts
 * without asking keeps them, and the next visit asks what to do with them.
 */
export interface Draft {
  /** What the dialog calls it, such as `SKILL.md`. */
  label: string;
  /** The saved value it was typed over. */
  base: unknown;
  /** Whether that value was stored, so a later absence means it was deleted. */
  existed: boolean;
  value: unknown;
}

const drafts = new Map<string, Draft>();
const listeners = new Set<() => void>();
const notify = () => {
  for (const listener of listeners) listener();
};
export const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};

export const readDraft = (page: string): Draft | undefined => drafts.get(page);
export const useDraft = (page: string): Draft | undefined =>
  useSyncExternalStore(subscribe, () => drafts.get(page));

export function putDraft(page: string, draft: Draft | undefined): void {
  if (draft === drafts.get(page)) return;
  if (draft === undefined) drafts.delete(page);
  else drafts.set(page, draft);
  notify();
}

/** Someone wants to leave a page with unsaved edits; `leave` does what they asked for. */
export interface Leaving {
  page: string;
  label: string;
  leave: () => void;
  /** Goes back to the page, when it is no longer the one on screen. */
  stay?: () => void;
}

let leaving: Leaving | null = null;
export const useLeaving = (): Leaving | null => useSyncExternalStore(subscribe, () => leaving);

function setLeaving(next: Leaving | null): void {
  leaving = next;
  notify();
}

/** Runs `leave` now when `page` has nothing unsaved, else after the dialog's Discard. */
export function askToLeave(page: string, leave: () => void, stay?: () => void): void {
  const draft = drafts.get(page);
  if (draft === undefined) leave();
  else setLeaving({ page, label: draft.label, leave, ...(stay === undefined ? {} : { stay }) });
}

export function answerLeaving(discard: boolean): void {
  const asked = leaving;
  if (asked === null) return;
  leaving = null;
  if (discard) {
    drafts.delete(asked.page);
    notify();
    asked.leave();
  } else {
    notify();
    asked.stay?.();
  }
}

/** The pages on screen right now; a split can show two. */
const open = new Map<symbol, string>();

export function setOpenPage(owner: symbol, page: string | null): void {
  if (page === null) open.delete(owner);
  else open.set(owner, page);
}

/** A page with unsaved edits that no pane shows any more, such as after the browser's Back. */
export function strandedPage(): string | null {
  const shown = new Set(open.values());
  for (const page of drafts.keys()) if (!shown.has(page)) return page;
  return null;
}

/** No pane shows this plugin any more. */
export const nothingOpen = (): boolean => open.size === 0;

/** A page on screen with unsaved edits, if there is one. */
export function dirtyOpenPage(): string | null {
  for (const page of open.values()) if (drafts.has(page)) return page;
  return null;
}

export function resetDraftsForTest(): void {
  drafts.clear();
  open.clear();
  leaving = null;
  notify();
}
