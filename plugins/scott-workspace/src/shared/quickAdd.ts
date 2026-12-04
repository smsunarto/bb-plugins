// Ported from yoji (https://github.com/firecrawl/yoji) at 62f6881, src/shared/quickAdd.ts.
// Copyright 2026 Firecrawl. Licensed under the Apache License 2.0; see LICENSE and NOTICE.
// Unchanged apart from this header and formatting.
// Quick add: resolves typed text plus picked overrides into the task to create, shared by desktop and phone.
import type { Model } from "./model";
import { newSubtaskId, type Op } from "./ops";
import { parseQuick, type Parsed } from "./parse";
import type { ChecklistItem, Status, TaskOwner } from "./types";

export interface QuickAddChoices {
  status?: Status;
  priority?: number;
  tags?: string[];
  length?: number;
  when?: Pick<Parsed, "sessionId" | "day" | "time">;
  project?: string | null;
  owner?: TaskOwner | null;
}

export type QuickAddValues = Parsed & { status: Status; project?: string; owner?: TaskOwner };

/** A task has one date: a typed deadline ("due fri") becomes its day when nothing else dates it. */
export function resolveQuickAdd(
  text: string,
  model: Model,
  choices: QuickAddChoices,
  initialStatus: Status,
): QuickAddValues {
  const parsed = parseQuick(text, model);
  const value: QuickAddValues = {
    ...parsed,
    ...choices.when,
    status: choices.status ?? initialStatus,
    priority: choices.priority ?? parsed.priority,
    tags: choices.tags ?? parsed.tags,
    length: choices.length ?? parsed.length,
    due: null,
    time: null,
    project: choices.project ?? undefined,
    owner: choices.owner ?? undefined,
  };
  if (!choices.when && !value.sessionId && !value.day && parsed.due) value.day = parsed.due;
  if (model.session(value.sessionId) && value.status === "backlog") value.status = "todo";
  return value;
}

/** A drafted date (an AI draft's deadline) as the task's one date, unless a date was already chosen. */
export function withDraftDate(choices: QuickAddChoices, day: string | undefined): QuickAddChoices {
  return day && choices.when === undefined
    ? { ...choices, when: { sessionId: null, day, time: null } }
    : choices;
}

/** A suggested subtask in the New task modal: its text as edited, and whether it's kept. */
export interface SuggestedSubtask {
  text: string;
  on: boolean;
}

/** The kept, non-empty suggestions as the new task's subtasks. */
export const keptSubtasks = (list: readonly SuggestedSubtask[]): ChecklistItem[] =>
  list
    .filter((x) => x.on && x.text.trim())
    .map((x) => ({ id: newSubtaskId(), text: x.text.trim(), done: false }));

export function quickAddOperation(
  value: QuickAddValues,
  notes: string,
): Extract<Op, { kind: "createTask" }> {
  return {
    kind: "createTask",
    task: {
      title: value.title,
      status: value.status,
      priority: value.priority,
      tags: value.tags,
      length: value.length || 60,
      notes,
      link: value.link,
      ...(value.project ? { project: value.project } : {}),
      ...(value.owner ? { owner: value.owner } : {}),
    },
    sessionId: value.sessionId ?? undefined,
    day: value.day ?? undefined,
    time: value.time ?? undefined,
  };
}
