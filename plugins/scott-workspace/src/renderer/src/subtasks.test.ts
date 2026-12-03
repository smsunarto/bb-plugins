// Ported from yoji (https://github.com/firecrawl/yoji) at 62f6881, src/renderer/src/subtasks.test.ts.
// Copyright 2026 Firecrawl. Licensed under the Apache License 2.0; see LICENSE and NOTICE.
// Changed for bb; PORTING.md says how.
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { Model } from "../../shared/model";
import type { ChecklistItem, Task } from "../../shared/types";
import { Detail } from "./Detail";
import { useModel } from "./data";
import { useUI } from "./store";

vi.mock("./actions", () => ({ pick: vi.fn() }));
vi.mock("./data", () => ({
  act: vi.fn(),
  errorText: vi.fn(),
  run: vi.fn(),
  uploadImage: vi.fn(),
  useModel: vi.fn(),
  useLocked: () => false,
  // The title and description capture what they show (saver.ts shownOf) from the page's model.
  getModel: () => ({ task: () => undefined }),
  // Workspace: the task page reads the connection for its loading and offline states.
  useConn: () => ({ ready: true, error: null }),
}));
vi.mock("./store", () => ({ setUI: vi.fn(), toast: vi.fn(), useUI: vi.fn() }));

function render(checklist: ChecklistItem[]) {
  const task: Task = {
    _id: "task",
    _creationTime: 1,
    num: 12,
    title: "Prepare release",
    notes: "",
    status: "todo",
    priority: 0,
    tags: [],
    length: 60,
    link: "",
    checklist,
    createdAt: 1,
    updatedAt: 1,
  };
  vi.mocked(useModel).mockReturnValue(
    new Model({ tasks: [task], sessions: [], tags: [], nextNum: 13 }),
  );
  vi.mocked(useUI).mockReturnValue({ detail: task._id } as ReturnType<typeof useUI>);
  return renderToStaticMarkup(createElement(Detail));
}

beforeEach(() => vi.clearAllMocks());

describe("subtask detail controls", () => {
  it("uses Subtasks and Add subtask labels for an empty checklist", () => {
    const html = render([]);
    expect(html).toContain('aria-label="Subtasks"');
    expect(html).toContain('aria-label="Add subtask"');
    expect(html).toContain('placeholder="Add subtask…"');
    expect(html).not.toContain("Checklist");
    expect(html).not.toContain("Add item");
  });

  it("renders an accessible date picker for a legacy undated item", () => {
    const html = render([{ text: "Review", done: false }]);
    expect(html).toMatch(
      /<button[^>]*role="checkbox"[^>]*aria-checked="false"[^>]*aria-label="Subtask 1: Review"/,
    );
    expect(html).toMatch(/<button[^>]*aria-label="Date for subtask 1: Review"[^>]*data-value=""/);
    expect(html).not.toContain('type="date"');
  });

  it("keeps a completed item date editable and shows its date", () => {
    const html = render([{ text: "Review", done: true, date: "2026-10-14" }]);
    expect(html).toContain('aria-checked="true"');
    expect(html).toMatch(
      /<button[^>]*aria-label="Date for subtask 1: Review"[^>]*data-value="2026-10-14"/,
    );
    expect(html).not.toContain("disabled");
  });

  it("lays the task out as a page with progress and a properties column", () => {
    const html = render([
      { text: "Draft", done: true },
      { text: "Ship", done: false },
    ]);
    expect(html).toContain('class="view tp"');
    expect(html).toContain(">Tasks</button>");
    expect(html).toMatch(/class="tp-progress[^"]*"><svg[^>]*class="sring "[^>]*>.*?<\/svg>1\/2</);
    for (const label of ["Properties", "Labels", "Project"])
      expect(html).toContain(`<div class="tp-lab">${label}</div>`);
    expect(html).toContain("Add description…");
  });

  it("distinguishes date inputs for identically named subtasks", () => {
    const html = render([
      { text: "Review", done: false },
      { text: "Review", done: false },
    ]);
    expect(html).toContain('aria-label="Date for subtask 1: Review"');
    expect(html).toContain('aria-label="Date for subtask 2: Review"');
  });
});
