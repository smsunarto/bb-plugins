// BBP-291: every subtask has an id of its own, and every subtask write names the subtask by it. A write lands on that
// subtask wherever another window moved it, or is refused as a conflict: never on another subtask, whatever its text.
// Through bb's RPC semantics, as the page calls it, so the schema can't drop what names the subtask.
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { describe, expect, it } from "vitest";
import type { WorkspaceSnapshot } from "./contract";
import type { ChecklistItem } from "../shared/types";
import { TASK_LIMIT } from "../shared/limits";
import { subtaskEdit } from "../shared/ops";
import { STALE_PAGE } from "./lib";
import plugin from "./server";

const alpha = { id: "s_alpha", text: "Alpha", done: false },
  bravo = { id: "s_bravo", text: "Bravo", done: false },
  charlie = { id: "s_charlie", text: "Charlie", done: false },
  delta = { id: "s_delta", text: "Delta", done: false };

const newTask = {
  title: "Card",
  status: "todo",
  priority: 0,
  tags: [],
  length: 60,
  notes: "",
  link: "",
};

async function withList(list: ChecklistItem[]) {
  const { bb, harness } = createFakePluginHost({ pluginId: "scott-workspace-test" });
  plugin(bb);
  const { taskId: id } = (await harness.callRpc("run", {
    op: { kind: "createTask", task: { ...newTask, checklist: list } },
  })) as { taskId: string };
  const run = (patch: object) =>
    harness.callRpc("run", { op: { kind: "updateTask", id, patch } }) as Promise<{
      undo: unknown[];
    }>;
  const batch = (patch: object) =>
    harness.callRpc("batch", { ops: [{ kind: "updateTask", id, patch }] });
  const items = async () =>
    ((await harness.callRpc("snapshot", null)) as WorkspaceSnapshot).tasks.find(
      (t) => t._id === id,
    )!.checklist;
  /** Another window turns the list into `after` by id, as a page does: removes, adds and field writes, then moves. */
  const peer = async (after: ChecklistItem[]) => {
    const now = await items();
    const edits = [
      ...now.filter((x) => !after.some((y) => y.id === x.id)).map((x) => subtaskEdit(x, null)),
      ...after.filter((y) => !now.some((x) => x.id === y.id)).map((y) => ({ add: y })),
      ...now.flatMap((x) => {
        const y = after.find((z) => z.id === x.id);
        const e = y && subtaskEdit(x, y);
        return e && "set" in e && Object.keys(e.set).length ? [e] : [];
      }),
    ];
    if (edits.length) await run({ subtasks: edits });
    for (let i = after.length - 1; i >= 0; i--)
      await run({ subtasks: [{ id: after[i]!.id, move: true, before: after[i + 1]?.id ?? null }] });
  };
  return { harness, id, run, batch, items, peer };
}

const texts = (list: ChecklistItem[]) => list.map((x) => `${x.text}${x.done ? "✓" : ""}`);

/** Each peer change the reviewers drove: the list another window leaves before the write lands. */
const PEERS: [string, ChecklistItem[]][] = [
  ["moved to the front", [bravo, alpha, charlie]],
  ["the one before it deleted", [bravo, charlie]],
  ["one inserted before it", [delta, alpha, bravo, charlie]],
  ["moved to the end", [alpha, charlie, bravo]],
];

/** Every single-subtask write the page makes, aimed at Bravo, and what Bravo should become. */
const WRITERS: [string, object, (b: ChecklistItem) => Partial<ChecklistItem> | null][] = [
  ["rename", { set: { text: "Renamed" } }, () => ({ text: "Renamed" })],
  ["toggle", { set: { done: true } }, () => ({ done: true })],
  ["status", { set: { status: "blocked" } }, () => ({ status: "blocked" })],
  [
    "owner",
    { set: { owner: { id: "u1", name: "Ann" } } },
    () => ({ owner: { id: "u1", name: "Ann" } }),
  ],
  ["date", { set: { date: "2026-12-04" } }, () => ({ date: "2026-12-04" })],
  ["delete", { remove: true }, () => null],
];

describe("a subtask write lands on the subtask it names, or nowhere", () => {
  for (const [peer, after] of PEERS)
    for (const [writer, edit, expectBravo] of WRITERS)
      it(`${writer} of Bravo after a peer's change (${peer})`, async () => {
        const { run, items, peer } = await withList([alpha, bravo, charlie]);
        await peer(after);
        await run({ subtasks: [{ id: bravo.id, ...edit }] });
        const want = after.flatMap((x) => {
          if (x.id !== bravo.id) return [x];
          const b = expectBravo(x);
          return b ? [{ ...x, ...b }] : [];
        });
        expect(await items()).toEqual(want);
      });

  for (const [writer, edit] of WRITERS)
    it(`${writer} of a subtask a peer deleted is refused as a conflict, writing nothing`, async () => {
      const { run, items, peer } = await withList([alpha, bravo, charlie]);
      await peer([alpha, charlie]);
      await expect(run({ subtasks: [{ id: bravo.id, ...edit }] })).rejects.toMatchObject({
        code: "conflict",
      });
      expect(await items()).toEqual([alpha, charlie]);
    });

  it("never reaches a same-title sibling: round 3, #1", async () => {
    const open = { id: "s_open", text: "Same", done: false },
      done = { id: "s_done", text: "Same", done: true };
    const { run, items, peer } = await withList([open, done]);
    // A peer deletes the completed one; a rename made for it arrives after.
    await peer([open]);
    await expect(
      run({ subtasks: [{ id: done.id, set: { text: "Renamed" } }] }),
    ).rejects.toMatchObject({ code: "conflict" });
    expect(await items()).toEqual([open]);
    // And the open one is renamed only by a write naming it.
    await run({ subtasks: [{ id: open.id, set: { text: "Renamed" } }] });
    expect(texts(await items())).toEqual(["Renamed"]);
  });

  it("adds a subtask under the id the page made, and later writes find it by that id", async () => {
    const { run, items, peer } = await withList([alpha]);
    await run({ subtasks: [{ add: { id: "s_new", text: "New", done: false } }] });
    await peer([{ id: "s_new", text: "New", done: false }, alpha]);
    await run({ subtasks: [{ id: "s_new", set: { done: true } }] });
    expect(await items()).toEqual([{ id: "s_new", text: "New", done: true }, alpha]);
    // An add naming an id the task already has is refused.
    await expect(
      run({ subtasks: [{ add: { id: "s_new", text: "Again", done: false } }] }),
    ).rejects.toMatchObject({ code: "conflict" });
  });

  it("duplicates and moves the subtask it names, after a peer's reorder", async () => {
    const { run, items, peer } = await withList([alpha, bravo, charlie]);
    await peer([charlie, alpha, bravo]);
    await run({ subtasks: [{ id: alpha.id, copy: "s_copy" }] });
    expect((await items()).map((x) => x.id)).toEqual(["s_charlie", "s_alpha", "s_copy", "s_bravo"]);
    // The dragged subtask goes before the one shown below the drop line, by their ids.
    await run({ subtasks: [{ id: bravo.id, move: true, before: charlie.id }] });
    expect(texts(await items())).toEqual(["Bravo", "Charlie", "Alpha", "Alpha"]);
    await run({ subtasks: [{ id: charlie.id, move: true, before: null }] });
    expect(texts(await items())).toEqual(["Bravo", "Alpha", "Alpha", "Charlie"]);
    // A drop line under a subtask a peer deleted since is refused rather than guessed.
    await peer((await items()).filter((x) => x.id !== "s_copy"));
    await expect(
      run({ subtasks: [{ id: bravo.id, move: true, before: "s_copy" }] }),
    ).rejects.toMatchObject({ code: "conflict" });
  });

  it("a bulk delete removes exactly the picked subtasks after a peer's insert: round 3, #2", async () => {
    const { batch, items, peer } = await withList([alpha, bravo, charlie]);
    await peer([delta, alpha, bravo, charlie]);
    await batch({
      subtasks: [
        { id: bravo.id, remove: true },
        { id: charlie.id, remove: true },
      ],
    });
    expect(await items()).toEqual([delta, alpha]);
  });

  it("lands a bulk action's writes through the batch call, or refuses them all", async () => {
    const { batch, items, peer } = await withList([alpha, bravo, charlie]);
    await peer([charlie, alpha, bravo]);
    await batch({
      subtasks: [
        { id: alpha.id, set: { done: true } },
        { id: charlie.id, set: { status: "progress" } },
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
          { id: bravo.id, remove: true },
          { id: "s_gone", remove: true },
        ],
      }),
    ).rejects.toMatchObject({ code: "conflict" });
    expect(texts(await items())).toEqual(["Charlie", "Alpha✓", "Bravo"]);
  });

  it("bulk Done on 401 subtasks of one task lands: the limit counts tasks (round 3, #5)", async () => {
    const many = Array.from({ length: TASK_LIMIT + 1 }, (_, i) => ({
      id: `s_${i}`,
      text: `Item ${i}`,
      done: false,
    }));
    const { batch, items } = await withList(many);
    await batch({ subtasks: many.map((x) => ({ id: x.id, set: { done: true } })) });
    expect((await items()).every((x) => x.done)).toBe(true);
  });

  it("still refuses one change over more than TASK_LIMIT tasks", async () => {
    const { harness } = await withList([]);
    const ids = Array.from(
      { length: TASK_LIMIT + 1 },
      (_, i) => `t_${String(i).padStart(20, "0")}`,
    );
    await expect(
      harness.callRpc("batch", { ops: [{ kind: "setStatus", ids, status: "done" }] }),
    ).rejects.toThrow();
  });

  it("refuses a change carrying the whole list and single subtask writes, by either call (round 3, #7)", async () => {
    const { run, batch, items } = await withList([alpha]);
    const both = {
      checklist: [bravo],
      subtasks: [{ add: { id: "s_c", text: "Charlie", done: false } }],
    };
    await expect(run(both)).rejects.toThrow();
    await expect(batch(both)).rejects.toThrow();
    expect(await items()).toEqual([alpha]);
  });

  it("refuses a write in the form pages used before ids (place and text)", async () => {
    const { run, items } = await withList([alpha, bravo]);
    await expect(
      run({ subtasks: [{ at: 1, was: { text: "Bravo" }, set: { text: "X" } }] }),
    ).rejects.toThrow();
    expect(await items()).toEqual([alpha, bravo]);
  });
});

describe("whole lists from pages loaded before ids", () => {
  it("are refused on a task with subtasks, writing nothing: no subtask's id is guessed (round 4, #1)", async () => {
    const open = { id: "s_open", text: "Same", done: false },
      done = { id: "s_done", text: "Same", done: true };
    const { run, items } = await withList([open, done]);
    // An older page checks the open one and sends the list it shows, without ids.
    await expect(
      run({
        checklist: [
          { text: "Same", done: true },
          { text: "Same", done: true },
        ],
      }),
    ).rejects.toMatchObject({ code: "conflict", message: STALE_PAGE });
    expect(await items()).toEqual([open, done]);
    // A current page's rename of the done one lands on it, not on the first row.
    await run({ subtasks: [{ id: done.id, set: { text: "Renamed" } }] });
    expect(await items()).toEqual([open, { ...done, text: "Renamed" }]);
  });

  it("are refused for a rename too, so a write naming the subtask's id still finds it", async () => {
    const { run, items } = await withList([alpha, bravo]);
    await expect(
      run({
        checklist: [
          { text: "Alpha", done: false },
          { text: "Bravo renamed", done: false },
        ],
      }),
    ).rejects.toMatchObject({ code: "conflict" });
    await run({ subtasks: [{ id: bravo.id, set: { done: true } }] });
    expect(await items()).toEqual([alpha, { ...bravo, done: true }]);
  });

  it("are taken by a task with no subtasks yet, each subtask given a new id", async () => {
    const { run, items } = await withList([]);
    await run({
      checklist: [
        { text: "Echo", done: false },
        { id: "s_kept", text: "Kept", done: false },
        { id: "s_kept", text: "Twice", done: false },
      ],
    });
    const after = await items();
    expect(after.map((x) => x.text)).toEqual(["Echo", "Kept", "Twice"]);
    expect(after[0]!.id).toMatch(/^s_[0-9a-f]{16}$/);
    expect(after[1]!.id).toBe("s_kept");
    expect(after[2]!.id).toMatch(/^s_[0-9a-f]{16}$/);
  });

  it("cost no guessing on long lists: 4,000 long labels in well under a second", async () => {
    const long = Array.from({ length: 4000 }, (_, i) => ({
      text: `${"label ".repeat(40)}${i}`,
      done: false,
    }));
    const { run, items } = await withList([]);
    const t0 = performance.now();
    await run({ checklist: long });
    await expect(run({ checklist: long })).rejects.toMatchObject({ code: "conflict" });
    expect(performance.now() - t0).toBeLessThan(1000);
    expect(new Set((await items()).map((x) => x.id)).size).toBe(4000);
  });

  it("an undo of a subtask delete brings the subtask back under its id", async () => {
    const { harness, run, items } = await withList([alpha, bravo]);
    const r = await run({ subtasks: [{ id: bravo.id, remove: true }] });
    await harness.callRpc("restore", { entries: r.undo });
    expect(await items()).toEqual([alpha, bravo]);
  });
});
