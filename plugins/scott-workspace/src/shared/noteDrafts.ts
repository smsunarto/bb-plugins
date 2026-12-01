// Ported from yoji (https://github.com/firecrawl/yoji) at 62f6881, src/shared/noteDrafts.ts.
// Copyright 2026 Firecrawl. Licensed under the Apache License 2.0; see LICENSE and NOTICE.
// Unchanged apart from this header and formatting.
// A task description typed on the phone stays on the phone until Convex confirms it, so an edit made offline, or one
// the server refused, survives the app being ended. `from` holds every description the draft may have been typed
// over: the last one Convex confirmed and any sent since. Opening the task again decides what to do with it.
export interface NoteDraft {
  notes: string;
  from: string[];
  at: number;
}
export type NoteRestore = "clear" | "apply" | "conflict";

/** Keeps the last confirmed description and what was sent after it, without growing while a save keeps failing. */
export const noteBases = (from: readonly string[], sent: string): string[] =>
  from.includes(sent) ? [...from] : [...from, sent].slice(-4);

/** What a draft found on open should do, given the task's description now: nothing left to save, save it, or ask because it changed elsewhere too. */
export function restoreNote(draft: NoteDraft, current: string): NoteRestore {
  if (draft.notes === current) return "clear";
  return draft.from.includes(current) ? "apply" : "conflict";
}
