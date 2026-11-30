// Counts the role-file reads behind one rendered annotation batch.
//
// `@bb-plugins/instructions` imports `readFileSync` by name, so a spy on the
// `node:fs` object never sees its calls. The module mock below wraps the real
// function and delegates every call unchanged, because bun applies it to every
// test file in this process. It only counts, and replaces one file's contents
// while `edited` is set.

import { afterEach, expect, mock, test } from "bun:test";
import * as fs from "node:fs";

import type { StoredAnnotation } from "../lib/afs.ts";

const realReadFileSync = fs.readFileSync;
const reads = new Map<string, number>();
let edited: { suffix: string; text: string } | null = null;

mock.module("node:fs", () => ({
  ...fs,
  readFileSync: (...args: Parameters<typeof realReadFileSync>) => {
    const [path] = args;
    if (typeof path === "string") {
      reads.set(path, (reads.get(path) ?? 0) + 1);
      if (edited && path.endsWith(edited.suffix)) return edited.text;
    }
    return realReadFileSync(...args);
  },
}));

const { renderAnnotations } = await import("../lib/markdown.ts");

const HEADER_ROW = "instructions/plugin-ui/thread-header-row.md";
const HEADER_TITLE = "instructions/plugin-ui/thread-header-title.md";

function readsOf(suffix: string): number {
  let count = 0;
  for (const [path, n] of reads) if (path.endsWith(suffix)) count += n;
  return count;
}

function annotation(index: number, surface: string): StoredAnnotation {
  return {
    id: `ann_${index}`,
    comment: "Too tight",
    elementPath: "body > div",
    timestamp: 1_760_000_000_000,
    x: 0,
    y: 0,
    element: "div",
    sessionId: "ses_1",
    status: "pending",
    kind: "feedback",
    thread: [],
    bb: {
      route: "/",
      pluginId: "github",
      surface,
      surfaceId: null,
      threadId: null,
      projectId: null,
      routeLabel: null,
    },
    createdAt: "2026-08-09T00:00:00.000Z",
    updatedAt: "2026-08-09T00:00:00.000Z",
    resolution: null,
    seq: index,
  } as StoredAnnotation;
}

function batch(count: number, surface: string, from = 0): StoredAnnotation[] {
  return Array.from({ length: count }, (_, i) => annotation(from + i, surface));
}

afterEach(() => {
  reads.clear();
  edited = null;
});

test("a batch of header-row annotations reads the role file once", () => {
  const output = renderAnnotations(batch(10, "experimental_threadHeaderRow"));
  expect(readsOf(HEADER_ROW)).toBe(1);
  expect(output.split("a plugin row beneath the thread header").length - 1).toBe(10);
});

test("each distinct role file is read once per batch", () => {
  renderAnnotations([
    ...batch(3, "experimental_threadHeaderRow"),
    ...batch(3, "experimental_threadHeaderTitle", 3),
    ...batch(2, "navPanel", 6),
  ]);
  expect(readsOf(HEADER_ROW)).toBe(1);
  expect(readsOf(HEADER_TITLE)).toBe(1);
  expect(readsOf("instructions/plugin-ui/nav-panel.md")).toBe(0);
});

test("the next batch rereads the role file and shows its edit", () => {
  renderAnnotations(batch(4, "experimental_threadHeaderRow"));
  edited = { suffix: HEADER_ROW, text: "an edited header row role\n" };
  const output = renderAnnotations(batch(4, "experimental_threadHeaderRow"));
  expect(readsOf(HEADER_ROW)).toBe(2);
  expect(output.split("an edited header row role").length - 1).toBe(4);
});
