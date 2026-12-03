// BBP-291 review 2, #2: subtasks have no ids, so a page's subtask write names the subtask it saw (its place and what it
// read) and lands on that one wherever it is now, or is refused: never on another subtask that took its place. Through
// bb's RPC semantics, as the page calls it, so the schema can't drop what names the subtask.
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { describe, expect, it } from "vitest";
import type { WorkspaceSnapshot } from "./contract";
import type { ChecklistItem } from "../shared/types";
import plugin from "./server";

const alpha = { text: "Alpha", done: false },
  bravo = { text: "Bravo", done: false },
  charlie = { text: "Charlie", done: false };

async function withList(list: ChecklistItem[]) {
  const { bb, harness } = createFakePluginHost({ pluginId: "scott-workspace-test" });
  plugin(bb);
  const { taskId: id } = (await harness.callRpc("run", {
    op: {
      kind: "createTask",
      task: {
        title: "Card",
        status: "todo",
        priority: 0,
        tags: [],
        length: 60,
        notes: "",
        link: "",
        checklist: list,
      },
    },
  })) as { taskId: string };
  const batch = (patch: object) =>
    harness.callRpc("batch", { ops: [{ kind: "updateTask", id, patch }] });
  const run = (patch: object) => harness.callRpc("run", { op: { kind: "updateTask", id, patch } });
  const items = async () =>
    ((await harness.callRpc("snapshot", null)) as WorkspaceSnapshot).tasks.find(
      (t) => t._id === id,
    )!.checklist;
  return { run, batch, items };
}

const rename = (at: number, was: object, text: string) => ({
  subtasks: [{ at, was, set: { text } }],
});

describe("a subtask write lands on the subtask it saw, or nowhere", () => {
  it.each([
    ["moved to the front", [bravo, alpha, charlie], ["Renamed", "Alpha", "Charlie"]],
    ["the one before it deleted", [bravo, charlie], ["Renamed", "Charlie"]],
    [
      "one inserted before it",
      [{ text: "Delta", done: false }, alpha, bravo, charlie],
      ["Delta", "Alpha", "Renamed", "Charlie"],
    ],
  ])("a rename of Bravo after a peer's change (%s)", async (_, peer, after) => {
    const { run, items } = await withList([alpha, bravo, charlie]);
    await run({ checklist: peer });
    await run(rename(1, bravo, "Renamed"));
    expect((await items()).map((x) => x.text)).toEqual(after);
  });

  it("is refused as a conflict when its subtask was deleted, writing nothing", async () => {
    const { run, items } = await withList([alpha, bravo, charlie]);
    await run({ checklist: [alpha, charlie] });
    await expect(run(rename(1, bravo, "Renamed"))).rejects.toMatchObject({ code: "conflict" });
    expect(await items()).toEqual([alpha, charlie]);
  });

  it("tells same-text subtasks apart by the rest of what it saw", async () => {
    const open = { text: "Repeat", done: false },
      done = { text: "Repeat", done: true };
    const { run, items } = await withList([open, done, charlie]);
    await run({ checklist: [done, open, charlie] });
    await run(rename(1, done, "Renamed"));
    expect(await items()).toEqual([{ text: "Renamed", done: true }, open, charlie]);
  });

  it("refuses an older page's write that saw only a text several subtasks share", async () => {
    const open = { text: "Repeat", done: false },
      done = { text: "Repeat", done: true };
    const { run, items } = await withList([open, done]);
    await expect(run(rename(1, { text: "Repeat" }, "Renamed"))).rejects.toMatchObject({
      code: "conflict",
    });
    expect(await items()).toEqual([open, done]);
  });

  it("places every edit of a bulk write before any applies, and adds after the rest", async () => {
    const { run, items } = await withList([alpha, bravo, charlie]);
    await run({
      subtasks: [
        { at: 0, was: alpha, remove: true },
        { at: 2, was: charlie, set: { done: true, date: "2026-12-04" } },
        { add: { text: "Echo", done: false } },
      ],
    });
    expect(await items()).toEqual([
      bravo,
      { ...charlie, done: true, date: "2026-12-04" },
      { text: "Echo", done: false },
    ]);
  });

  it("toggles, duplicates and moves the subtask it saw, after a peer's reorder", async () => {
    const { run, items } = await withList([alpha, bravo, charlie]);
    await run({ checklist: [charlie, alpha, bravo] });
    await run({ subtasks: [{ at: 1, was: bravo, set: { done: true } }] });
    await run({ subtasks: [{ at: 0, was: alpha, copy: true }] });
    expect((await items()).map((x) => `${x.text}${x.done ? "✓" : ""}`)).toEqual([
      "Charlie",
      "Alpha",
      "Alpha",
      "Bravo✓",
    ]);
    await run({ subtasks: [{ at: 2, was: { ...bravo, done: true }, move: 0 }] });
    expect((await items())[0]).toEqual({ ...bravo, done: true });
  });

  it("lands a bulk action's subtask writes through the batch call, or refuses them all", async () => {
    const { run, batch, items } = await withList([alpha, bravo, charlie]);
    await run({ checklist: [charlie, alpha, bravo] });
    await batch({
      subtasks: [
        { at: 0, was: alpha, set: { done: true } },
        { at: 2, was: charlie, set: { status: "progress" } },
      ],
    });
    expect(await items()).toEqual([
      { ...charlie, status: "progress" },
      { ...alpha, done: true },
      bravo,
    ]);
    await expect(
      batch({
        subtasks: [
          { at: 1, was: bravo, remove: true },
          { at: 1, was: { text: "Gone", done: false }, remove: true },
        ],
      }),
    ).rejects.toMatchObject({ code: "conflict" });
    expect((await items()).map((x) => x.text)).toEqual(["Charlie", "Alpha", "Bravo"]);
  });

  it("refuses a change that writes both the whole list and single subtasks", async () => {
    const { run } = await withList([alpha]);
    await expect(
      run({ checklist: [alpha], subtasks: [{ add: { text: "Echo", done: false } }] }),
    ).rejects.toThrow();
  });
});
