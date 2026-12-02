// The page's connection: ids for new tasks, writes waiting on the create they name, one batch per bulk step, and the
// task limit checked before anything is sent.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { TASK_LIMIT } from "../../shared/limits";
import type { Op } from "../../shared/ops";

const { toast } = vi.hoisted(() => ({ toast: vi.fn() }));
vi.mock("./store", () => ({
  getUI: () => ({ sel: null, detail: null, project: null }),
  setUI: vi.fn(),
  toast,
  invalidateToastUndo: vi.fn(),
}));

import {
  act,
  actMany,
  connect,
  getModel,
  guardUndo,
  onOwnDelete,
  refresh,
  run,
  undo,
  type Client,
} from "./data";

const newTask = {
  title: "New",
  status: "todo" as const,
  priority: 0,
  tags: [],
  length: 60,
  notes: "",
  link: "",
};

/** A promise the test settles by hand. */
function later<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

let revision = 0;
const writes = (c: { calls: { kind: string; input: unknown }[] }) =>
  c.calls.filter((x) => x.kind !== "snapshot" && x.kind !== "changes");
function fakeClient(): Client & { calls: { kind: string; input: unknown }[] } {
  const calls: { kind: string; input: unknown }[] = [];
  const answer = () => Promise.resolve({ undo: [], revision: ++revision });
  return {
    calls,
    snapshot: () => {
      calls.push({ kind: "snapshot", input: null });
      return Promise.resolve({
        tasks: [],
        sessions: [],
        tags: [],
        projects: [],
        nextNum: 1,
        revision: 0,
      });
    },
    changes: (since) => {
      calls.push({ kind: "changes", input: since });
      return Promise.resolve({
        since,
        revision: since,
        tasks: [],
        tags: [],
        projects: [],
        deleted: [],
        nextNum: 1,
      });
    },
    run: (op) => (calls.push({ kind: "run", input: op }), answer()),
    batch: (ops) => (calls.push({ kind: "batch", input: ops }), answer()),
    restore: () => Promise.resolve({ revision: ++revision }),
    project: () => answer(),
    tag: () => answer(),
  };
}

beforeEach(async () => {
  toast.mockClear();
  revision = 0;
});

describe("creates", () => {
  it("gives two creates in flight ids of their own", async () => {
    const c = fakeClient();
    const held = later<{ undo: []; revision: number }>();
    c.run = (op) => (c.calls.push({ kind: "run", input: op }), held.promise);
    connect(c);
    await refresh();
    const a = run({ kind: "createTask", task: { ...newTask, title: "One" } });
    const b = run({ kind: "createTask", task: { ...newTask, title: "Two" } });
    const titles = getModel().tasks.map((t) => t.title);
    expect(titles).toEqual(expect.arrayContaining(["One", "Two"]));
    const ids = writes(c).map((x) => (x.input as { id?: string }).id);
    expect(ids[0]).toMatch(/^t_[0-9a-f]{20}$/);
    expect(new Set(ids).size).toBe(2);
    held.resolve({ undo: [], revision: 5 });
    await Promise.all([a, b]);
  });

  it("holds an edit to a new task until its create is answered", async () => {
    const c = fakeClient();
    const held = later<{ undo: []; revision: number }>();
    let first = true;
    const run0 = c.run;
    c.run = (op) => {
      if (first) {
        first = false;
        c.calls.push({ kind: "run", input: op });
        return held.promise;
      }
      return run0(op);
    };
    connect(c);
    await refresh();
    void run({ kind: "createTask", task: newTask });
    const id = (writes(c)[0]!.input as { id: string }).id;
    const edit = run({ kind: "updateTask", id, patch: { title: "Renamed" } });
    await Promise.resolve();
    expect(writes(c)).toHaveLength(1);
    expect(getModel().task(id)?.title).toBe("Renamed");
    held.resolve({ undo: [], revision: 1 });
    await edit;
    expect(writes(c).map((x) => (x.input as Op).kind)).toEqual(["createTask", "updateTask"]);
  });
});

describe("bulk steps", () => {
  it("sends a drag's rank and status as one batch", async () => {
    const c = fakeClient();
    connect(c);
    await refresh();
    await actMany([
      { kind: "updateTask", id: "t_aaaaaaaaaaaaaaaaaaaa", patch: { rank: 5 } },
      { kind: "setStatus", ids: ["t_aaaaaaaaaaaaaaaaaaaa"], status: "progress" },
    ]);
    expect(writes(c).map((x) => x.kind)).toEqual(["batch"]);
  });

  it("refuses a step over the task limit before sending it, whatever its shape", async () => {
    const c = fakeClient();
    connect(c);
    await refresh();
    const ids = Array.from(
      { length: TASK_LIMIT + 1 },
      (_, i) => `t_${String(i).padStart(20, "0")}`,
    );
    await actMany(ids.map((id) => ({ kind: "updateTask" as const, id, patch: { priority: 1 } })));
    await expect(run({ kind: "setPriority", ids, priority: 1 })).rejects.toThrow(
      String(TASK_LIMIT),
    );
    expect(writes(c)).toEqual([]);
    expect(toast).toHaveBeenCalledWith(expect.stringContaining(String(TASK_LIMIT)), false, "error");
  });
});

describe("reads", () => {
  it("asks only for what changed once it holds a snapshot", async () => {
    const c = fakeClient();
    connect(c);
    await refresh();
    await refresh();
    const reads = c.calls.filter((x) => x.kind === "snapshot" || x.kind === "changes");
    expect(reads.at(-1)?.kind).toBe("changes");
  });
});

describe("undo", () => {
  it("shows the server's refusal and leaves the page as the server has it", async () => {
    const c = fakeClient();
    connect(c);
    await refresh();
    const id = "t_00000000000000000001";
    const entry = { table: "tasks" as const, id, before: null, after: null };
    c.run = (op) => (
      c.calls.push({ kind: "run", input: op }),
      Promise.resolve({ undo: [entry], revision: ++revision })
    );
    await act({ kind: "createTask", task: newTask, id });
    c.restore = () => Promise.reject(new Error("Can't undo: changed since"));
    const shown = getModel().tasks.map((t) => t._id);
    expect(await undo()).toBe(false);
    expect(toast).toHaveBeenLastCalledWith("Can't undo: changed since", false, "error");
    expect(getModel().tasks.map((t) => t._id)).toEqual(shown);
  });

  it("asks the guard first: a refused undo changes nothing, sends nothing, and stays on the stack", async () => {
    const c = fakeClient();
    connect(c);
    await refresh();
    const id = "t_00000000000000000002";
    const entry = { table: "tasks" as const, id, before: null, after: null };
    c.run = (op) => (
      c.calls.push({ kind: "run", input: op }),
      Promise.resolve({ undo: [entry], revision: ++revision })
    );
    await act({ kind: "createTask", task: newTask, id });
    const restore = vi.fn(() => Promise.resolve({ revision: ++revision }));
    c.restore = restore;
    guardUndo(() => "Can't undo: this task has text that isn't saved yet");
    expect(await undo()).toBe(false);
    expect(restore).not.toHaveBeenCalled();
    expect(getModel().task(id)).toBeDefined();
    expect(toast).toHaveBeenLastCalledWith(
      "Can't undo: this task has text that isn't saved yet",
      false,
      "error",
    );
    guardUndo(() => null);
    expect(await undo()).toBe(true);
    expect(restore).toHaveBeenCalledTimes(1);
  });

  it("tells the saver of each task this page deletes, before the delete is sent", async () => {
    const c = fakeClient();
    connect(c);
    await refresh();
    const told: string[] = [];
    onOwnDelete((id) => told.push(`${id} with ${writes(c).length} writes sent`));
    await run({ kind: "deleteTask", id: "t_00000000000000000003" });
    expect(told).toEqual(["t_00000000000000000003 with 0 writes sent"]);
  });
});
