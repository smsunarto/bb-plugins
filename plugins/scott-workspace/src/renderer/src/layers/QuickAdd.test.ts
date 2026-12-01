// Ported from yoji (https://github.com/firecrawl/yoji) at 62f6881, src/renderer/src/layers/QuickAdd.test.ts.
// Copyright 2026 Firecrawl. Licensed under the Apache License 2.0; see LICENSE and NOTICE.
// Unchanged apart from this header and formatting.
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { Model } from "../../../shared/model";
import { applyOp, Draft } from "../../../shared/ops";
import { highlight, parseQuick } from "../../../shared/parse";
import { DEFAULT_TAGS, STATUSES, type Snapshot } from "../../../shared/types";
import {
  quickAddOperation,
  resolveQuickAdd,
  withDraftDate,
  type QuickAddChoices,
} from "../../../shared/quickAdd";

const snapshot: Snapshot = {
  tasks: [],
  sessions: [
    {
      _id: "planning",
      _creationTime: 0,
      day: "2026-10-14",
      start: 600,
      end: 720,
      title: "Planning",
      tag: "website",
    },
  ],
  tags: DEFAULT_TAGS.map((tag, i) => ({ ...tag, _id: `tag-${i}`, _creationTime: 0 })),
  nextNum: 27,
};
const model = new Model(snapshot);
const text = "Polish hero tomorrow 2pm 45m #website p2 due fri https://example.com";

beforeAll(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(2026, 9, 13, 10, 0));
});
afterAll(() => vi.useRealTimers());

function create(input: string, choices: QuickAddChoices = {}) {
  const value = resolveQuickAdd(input, model, choices, "todo");
  const op = quickAddOperation(value, "Notes");
  const draft = new Draft(snapshot.tasks, snapshot.sessions);
  const result = applyOp(draft, op, { now: Date.now(), num: snapshot.nextNum });
  const task = draft.task(result.taskId)!;
  return { value, op, draft, task, session: draft.session(task.sessionId) };
}

describe("Quick Add property choices", () => {
  it("preserves natural-language parsing, title cleanup, and highlights when nothing is chosen", () => {
    const value = resolveQuickAdd(text, model, {}, "todo");
    expect(value).toEqual({ ...parseQuick(text, model), status: "todo", time: null, due: null });
    expect(value).toMatchObject({
      title: "Polish hero https://example.com",
      priority: 2,
      tags: ["website"],
      length: 45,
      day: "2026-10-14",
      time: null,
      due: null,
      link: "https://example.com",
    });
    expect(
      highlight(text, value.marks)
        .map((part) => part.text)
        .join(""),
    ).toBe(text);
  });

  it("applies every chosen property to the create operation and stored task, dated without a time", () => {
    const { op, task, session } = create(text, {
      status: "review",
      priority: 1,
      tags: ["brand"],
      length: 90,
      project: "site",
      owner: { id: "U1", name: "Theo" },
      when: { sessionId: null, day: "2026-10-20", time: 900 },
    });
    expect(op).toEqual({
      kind: "createTask",
      task: {
        title: "Polish hero https://example.com",
        status: "review",
        priority: 1,
        tags: ["brand"],
        length: 90,
        notes: "Notes",
        link: "https://example.com",
        project: "site",
        owner: { id: "U1", name: "Theo" },
      },
      sessionId: undefined,
      day: "2026-10-20",
      time: undefined,
    });
    expect(task).toMatchObject({ ...op.task, day: "2026-10-20" });
    expect(session).toBeUndefined();
  });

  it("lets explicit empty choices suppress parsed priority, tags, schedule, and deadline", () => {
    const { task, op, draft } = create(`${text} @planning`, {
      priority: 0,
      tags: [],
      when: { sessionId: null, day: null, time: null },
    });
    expect(task).toMatchObject({ title: "Polish hero https://example.com", priority: 0, tags: [] });
    expect(task.due).toBeUndefined();
    expect(task.sessionId).toBeUndefined();
    expect(task.day).toBeUndefined();
    expect(op).toMatchObject({ sessionId: undefined, day: undefined, time: undefined });
    expect(draft.sessions.size).toBe(1);
  });

  it("keeps manual values while continuing to parse unchosen fields as the title changes", () => {
    const choices: QuickAddChoices = { priority: 4, tags: ["brand"] };
    const value = resolveQuickAdd(
      "Updated tomorrow 10am 2h p1 #website due mon",
      model,
      choices,
      "todo",
    );
    expect(value).toMatchObject({
      title: "Updated",
      priority: 4,
      tags: ["brand"],
      due: null,
      time: null,
      length: 120,
    });
  });

  it("restores the latest typed values when overrides are reset to undefined", () => {
    const value = resolveQuickAdd(
      text,
      model,
      {
        status: undefined,
        priority: undefined,
        tags: undefined,
        length: undefined,
        project: undefined,
        owner: undefined,
        when: undefined,
      },
      "review",
    );
    expect(value).toEqual({ ...parseQuick(text, model), status: "review", time: null, due: null });
  });

  it("replaces parsed tags as a set rather than silently re-adding unchecked tags", () => {
    expect(create("Polish #website #brand", { tags: ["brand"] }).task.tags).toEqual(["brand"]);
    expect(create("Polish #website #brand", { tags: [] }).task.tags).toEqual([]);
  });

  it.each(STATUSES)("creates the chosen %s status without a session", (status) => {
    const { task } = create("Polish", { status });
    expect(task.status).toBe(status);
    expect(task.completedAt).toBe(status === "done" ? Date.now() : undefined);
  });

  it("uses the initial status until the status picker overrides it", () => {
    expect(resolveQuickAdd("Polish", model, {}, "review").status).toBe("review");
    expect(resolveQuickAdd("Polish", model, { status: "done" }, "review").status).toBe("done");
  });

  it("defaults to sixty minutes and preserves notes and links", () => {
    const { task } = create("Polish https://example.com");
    expect(task).toMatchObject({ length: 60, notes: "Notes", link: "https://example.com" });
    expect(quickAddOperation(resolveQuickAdd("Polish", model, {}, "todo"), "").task.notes).toBe("");
  });
});

describe("Quick Add one date", () => {
  it("makes a typed deadline the task date when nothing else dates it, and never sets a deadline", () => {
    const { task, op } = create("Polish due fri");
    expect(task.day).toBe("2026-10-16");
    expect(task.due).toBeUndefined();
    expect(op.task).not.toHaveProperty("due");
    expect(create("Polish tomorrow due fri").task.day).toBe("2026-10-14");
    expect(
      create("Polish due fri", { when: { sessionId: null, day: null, time: null } }).task.day,
    ).toBeUndefined();
  });

  it("puts an AI draft's deadline into the date unless a date was already chosen", () => {
    expect(create("Polish", withDraftDate({}, "2026-10-20")).task.day).toBe("2026-10-20");
    const chosen: QuickAddChoices = { when: { sessionId: null, day: "2026-10-22", time: null } };
    expect(withDraftDate(chosen, "2026-10-20")).toBe(chosen);
    expect(withDraftDate({ project: "site" }, undefined)).toEqual({ project: "site" });
  });

  it("leaves project and owner off when none is picked", () => {
    const { task } = create("Polish", { project: null, owner: null });
    expect(task.project).toBeUndefined();
    expect(task.owner).toBeUndefined();
  });
});

describe("Quick Add scheduling choices", () => {
  it("a date-only choice removes a parsed time and session without creating a block", () => {
    const { task, draft } = create("Polish @planning tomorrow 2pm", {
      when: { sessionId: null, day: "2026-10-22", time: null },
    });
    expect(task.day).toBe("2026-10-22");
    expect(task.sessionId).toBeUndefined();
    expect(draft.sessions.size).toBe(1);
  });

  it("never schedules a time: typed and chosen times leave the task on its day, off the calendar", () => {
    const chosen = create("Polish @planning 45m", {
      length: 90,
      when: { sessionId: null, day: "2026-10-22", time: 600 },
    });
    expect(chosen.task).toMatchObject({ day: "2026-10-22", length: 90 });
    expect(chosen.task.sessionId).toBeUndefined();
    expect(chosen.draft.sessions.size).toBe(1);
    const midnight = create("Polish", { when: { sessionId: null, day: "2026-10-22", time: 0 } });
    expect(midnight.session).toBeUndefined();
    expect(midnight.task.day).toBe("2026-10-22");
  });

  it("attaches to a chosen session instead of also scheduling parsed dates and times", () => {
    const { task, op, draft } = create(text, {
      when: { sessionId: "planning", day: null, time: null },
      length: 30,
    });
    expect(op).toMatchObject({ sessionId: "planning", day: undefined, time: undefined });
    expect(task).toMatchObject({ sessionId: "planning", length: 30 });
    expect(task.day).toBeUndefined();
    expect(draft.sessions.size).toBe(1);
    expect(draft.session("planning")).toMatchObject({ start: 600, end: 720 });
  });

  it("keeps parser session precedence when no schedule is selected", () => {
    const { task, draft } = create("Polish @planning tomorrow 2pm");
    expect(task.sessionId).toBe("planning");
    expect(draft.sessions.size).toBe(1);
  });

  it("shows the same Backlog-to-Todo promotion that session attachment stores", () => {
    const { value, task } = create("Polish", {
      status: "backlog",
      when: { sessionId: "planning", day: null, time: null },
    });
    expect(value.status).toBe("todo");
    expect(task.status).toBe(value.status);
    expect(resolveQuickAdd("Polish @planning", model, {}, "backlog").status).toBe("todo");
  });

  it("retains a missing explicit session for validation instead of falling back to a parsed time", () => {
    const value = resolveQuickAdd(
      text,
      Model.empty(),
      {
        when: { sessionId: "deleted", day: null, time: null },
      },
      "todo",
    );
    expect(value).toMatchObject({ sessionId: "deleted", day: null, time: null });
  });

  it("uses parsed scheduling again after a manual schedule is reset", () => {
    const choices: QuickAddChoices = { when: { sessionId: null, day: null, time: null } };
    const { task, session } = create("Polish tomorrow 10-11am", { ...choices, when: undefined });
    expect(task.day).toBe("2026-10-14");
    expect(session).toBeUndefined();
  });
});
