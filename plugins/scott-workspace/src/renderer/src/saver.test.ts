// One window's saver: a title or description stays a draft until the server confirms it, a failed save keeps it and
// says so, Retry and a reconnect send it again, the latest text wins, and a draft found later is sent, dropped or
// asked about. Two or more windows on one task: saverWindows.test.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fakeLocks } from "./testing/fakeLocks";

type Held = {
  title: string;
  notes: string;
  _v: { title: string; notes: string };
};
const { run, refresh, reached, tasks, toasts, ownDeleted, server, results } = vi.hoisted(() => ({
  /** The server's revision: each write the test makes, and each save it answers, moves it on. */
  server: { rev: 0 },
  /** Each applied write id's result, which a resend of it gets back. */
  results: new Map<string, unknown>(),
  toasts: [] as unknown[][],
  run: vi.fn<
    (op: { id: string; patch: Record<string, string> }, wid?: string) => Promise<unknown>
  >(),
  /** A read of the server; a test makes it bring in another window's save. */
  refresh: vi.fn<() => Promise<void>>(),
  reached: [] as (() => void)[],
  /** What the page's model and the server's confirmed snapshot hold: the task's text and versions. */
  tasks: new Map<string, Held>(),
  /** Tasks this page deleted, as data.ts's deletedBy tells them apart. */
  ownDeleted: new Set<string>(),
}));
let wids = 0;
vi.mock("./data", () => ({
  // The server, as server.ts runs a save: a write id it has seen gets its first result back; a save over a revision the
  // field has moved past is refused; otherwise `run` (the test's) says whether the request gets there, and an applied save
  // raises the field's revision and answers with it. The page reads at once, so `tasks` holds what was saved.
  run: async (
    op: { id: string; patch: Record<string, string>; from?: Record<string, string[]> },
    wid: string,
  ) => {
    const seen = results.get(wid);
    if (seen) return seen;
    const r = await run(op, wid);
    const t = tasks.get(op.id);
    if (!t) throw Object.assign(new Error("gone"), { code: "not_found" });
    const field = op.patch.title !== undefined ? "title" : "notes";
    if (op.from && !op.from[field]?.includes(t._v[field]))
      throw Object.assign(new Error("changed in another window"), { code: "conflict" });
    const revision = ++server.rev;
    tasks.set(op.id, { ...t, [field]: op.patch[field], _v: { ...t._v, [field]: `r${revision}` } });
    const out = {
      revision,
      versions: {
        [op.id]: {
          title: Number(tasks.get(op.id)!._v.title.slice(1)),
          notes: Number(tasks.get(op.id)!._v.notes.slice(1)),
        },
      },
      ...(r as object),
    };
    results.set(wid, out);
    return out;
  },
  answerOf: () => undefined,
  refusalOf: (e: { code?: string } | undefined) =>
    ["conflict", "not_found", "invalid", "forbidden"].includes(e?.code ?? "") ? e!.code : undefined,
  submission: () => ({
    promise: new Promise(() => undefined),
    follow: () => undefined,
    fail: () => undefined,
  }),
  landed: () => undefined,
  whenWritten: () => false,
  step: () => undefined,
  refresh,
  errorText: (e: unknown) => (e instanceof Error ? e.message : String(e)),
  onServerReached: (fn: () => void) => reached.push(fn),
  getConn: () => ({ ready: true, error: null }),
  getModel: () => ({ task: (id: string) => tasks.get(id) }),
  confirmedTask: (id: string) => tasks.get(id),
  deletedBy: (id: string) => (tasks.has(id) ? null : ownDeleted.has(id) ? "here" : "elsewhere"),
  newWid: () => `w_${++wids}`,
  clearRedo: () => undefined,
  guardUndo: () => undefined,
}));
vi.mock("./store", () => ({ toast: (...a: unknown[]) => toasts.push(a) }));
/**
 * The task as the model and the server's snapshot hold it now, written elsewhere: each text gets a new version, as the
 * server gives every write.
 */
const holds = (title: string, notes = "") => {
  const at = `r${++server.rev}`;
  tasks.set("t1", { title, notes, _v: { title: at, notes: at } });
};
/** The version a field is at now. */
const versionOf = (field: "title" | "notes") => tasks.get("t1")!._v[field];

type Shown = import("./saver").Shown;
/** Each field's editor: what it showed when it opened, then what each change left. */
const editors = new Map<string, Shown>();
/** Opens a field's editor on what the field shows now. */
const open = (field: "title" | "notes") => void editors.set(field, saver.shownOf("t1", field));
/** Types `value` into a field's editor, opening it first if it isn't. */
const type = (field: "title" | "notes", value: string) => {
  if (!editors.has(field)) open(field);
  const next = saver.edit("t1", field, value, editors.get(field)!);
  if (next) editors.set(field, next);
};

/** One origin's Web Locks; a reload releases the old page's lock, as the browser does. */
const locks = fakeLocks();
const clipboard = { writeText: vi.fn(async (_text: string) => undefined) };
vi.stubGlobal("navigator", { locks, clipboard });

/** localStorage for the node test environment. */
const stored = new Map<string, string>();
vi.stubGlobal("localStorage", {
  getItem: (k: string) => stored.get(k) ?? null,
  setItem: (k: string, v: string) => void stored.set(k, v),
  removeItem: (k: string) => void stored.delete(k),
  key: (i: number) => [...stored.keys()][i] ?? null,
  get length() {
    return stored.size;
  },
});

type Saver = typeof import("./saver");
let saver: Saver;
/** Loads the page again: a new saver, which takes over the drafts the last one left. */
const load = async () => {
  if (saver) locks.release(`scott-workspace.tab:${saver.tabId}`);
  vi.resetModules();
  editors.clear();
  saver = await import("./saver");
  saver.startSaver();
  await vi.advanceTimersByTimeAsync(0);
};

/** A promise the test settles by hand. */
function later() {
  let resolve!: () => void, reject!: (e: Error) => void;
  const promise = new Promise<void>((y, n) => ((resolve = y), (reject = n)));
  return { promise, resolve, reject };
}
/** The write id of the nth save sent. */
const widOf = (n: number) => run.mock.calls[n]![1]!;
const sent = () => run.mock.calls.map(([op]) => op.patch.title ?? op.patch.notes);
const settle = () => vi.advanceTimersByTimeAsync(0);

beforeEach(async () => {
  vi.useFakeTimers();
  run.mockReset();
  refresh.mockReset().mockResolvedValue(undefined);
  stored.clear();
  toasts.length = 0;
  reached.length = 0;
  tasks.clear();
  ownDeleted.clear();
  server.rev = 0;
  results.clear();
  holds("", "");
  await load();
});
afterEach(() => void vi.useRealTimers());

describe("saving the title and description", () => {
  it("sends after a pause in typing and drops the draft once the server confirms it", async () => {
    run.mockResolvedValue({});
    type("title", "N");
    type("title", "Ne");
    expect(sent()).toEqual([]);
    await vi.advanceTimersByTimeAsync(saver.SAVE_PAUSE_MS);
    expect(sent()).toEqual(["Ne"]);
    expect(saver.draftOf("t1", "title")).toBeUndefined();
  });

  it("keeps the text when the save fails, says why, and drops it once Retry succeeds", async () => {
    run.mockRejectedValueOnce(new Error("Server unreachable"));
    holds("Old title");
    type("title", "New title");
    await vi.advanceTimersByTimeAsync(saver.SAVE_PAUSE_MS);
    expect(saver.draftOf("t1", "title")).toMatchObject({
      notes: "New title",
      failed: "Server unreachable",
    });
    run.mockResolvedValueOnce({});
    saver.retryField("t1", "title");
    await settle();
    expect(sent()).toEqual(["New title", "New title"]);
    expect(saver.draftOf("t1", "title")).toBeUndefined();
  });

  it("sends a failed draft again when the server is reachable again", async () => {
    run.mockRejectedValueOnce(new Error("offline")).mockResolvedValue({});
    type("notes", "Body");
    await vi.advanceTimersByTimeAsync(saver.SAVE_PAUSE_MS);
    expect(saver.draftOf("t1", "notes")?.failed).toBe("offline");
    for (const fn of reached) fn();
    await settle();
    expect(saver.draftOf("t1", "notes")).toBeUndefined();
  });

  it("sends one save per field at a time, and the latest text last", async () => {
    const first = later();
    run.mockReturnValueOnce(first.promise).mockResolvedValue({});
    type("title", "A");
    await vi.advanceTimersByTimeAsync(saver.SAVE_PAUSE_MS);
    type("title", "AB");
    saver.flush("t1", "title");
    expect(sent()).toEqual(["A"]);
    first.resolve();
    await settle();
    expect(sent()).toEqual(["A", "AB"]);
    expect(saver.draftOf("t1", "title")).toBeUndefined();
  });

  it("keeps a draft typed over a failed save; Retry sends the unanswered save again under its id, then the newer text", async () => {
    const first = later();
    run.mockReturnValueOnce(first.promise).mockResolvedValue({});
    type("title", "A");
    await vi.advanceTimersByTimeAsync(saver.SAVE_PAUSE_MS);
    type("title", "AB");
    first.reject(new Error("refused"));
    await settle();
    expect(saver.draftOf("t1", "title")).toMatchObject({ notes: "AB", failed: "refused" });
    saver.retryField("t1", "title");
    await vi.advanceTimersByTimeAsync(saver.SAVE_PAUSE_MS);
    expect(sent()).toEqual(["A", "A", "AB"]);
    expect(widOf(1)).toBe(widOf(0));
    expect(saver.draftOf("t1", "title")).toBeUndefined();
  });
});

describe("sending a failed draft again", () => {
  it("asks when the unanswered save, sent again, finds another window's change", async () => {
    run.mockRejectedValueOnce(new Error("offline")).mockResolvedValue({});
    type("title", "Mine");
    await vi.advanceTimersByTimeAsync(saver.SAVE_PAUSE_MS);
    holds("Theirs");
    for (const fn of reached) fn();
    saver.retryField("t1", "title");
    saver.flush("t1", "title");
    await settle();
    expect(sent()).toEqual(["Mine", "Mine"]);
    expect(versionOf("title")).not.toBe(undefined);
    expect(tasks.get("t1")!.title).toBe("Theirs");
    expect(saver.draftOf("t1", "title")).toMatchObject({ notes: "Mine", conflict: true });
  });

  it("keeps the draft of a task deleted elsewhere, and offers to copy it", async () => {
    run.mockRejectedValueOnce(new Error("offline"));
    type("title", "Mine");
    await vi.advanceTimersByTimeAsync(saver.SAVE_PAUSE_MS);
    tasks.clear();
    saver.retry();
    await settle();
    expect(sent()).toEqual(["Mine"]);
    expect(saver.draftOf("t1", "title")?.notes).toBe("Mine");
    const [, , tone, action] = toasts.at(-1) as [
      string,
      boolean,
      string,
      { label: string; run: () => void },
    ];
    expect([tone, action.label]).toEqual(["error", "Copy text"]);
    action.run();
    await settle();
    expect(clipboard.writeText).toHaveBeenCalledWith("Mine");
    expect(saver.draftOf("t1", "title")).toBeUndefined();
  });

  it("keeps a draft for a task deleted on this page stored, as for one deleted elsewhere, and brings it back if the delete is undone", async () => {
    run.mockRejectedValueOnce(new Error("offline"));
    type("notes", "Mine");
    await vi.advanceTimersByTimeAsync(saver.SAVE_PAUSE_MS);
    ownDeleted.add("t1");
    tasks.clear(); // deleted here, and the server says so
    saver.retry();
    await settle();
    expect(saver.draftOf("t1", "notes")?.notes).toBe("Mine");
    // Stored, so a reload keeps it too (round 19); this page's own deletion makes no "deleted" toast.
    expect([...stored.keys()].filter((k) => k.includes("t1:notes"))).toHaveLength(1);
    expect(toasts).toEqual([]);
    holds("", ""); // undo brings the task back, at a new version
    run.mockResolvedValue({});
    saver.retry();
    await settle();
    expect(saver.draftOf("t1", "notes")).toMatchObject({ notes: "Mine", conflict: true });
    await saver.keepMine("t1", "notes");
    await settle();
    expect(sent().at(-1)).toBe("Mine");
  });
});

describe("a draft found when the task opens again", () => {
  /** Leaves a failed draft of "Mine" typed over "Base", then reloads the page. */
  async function leftOver() {
    run.mockRejectedValue(new Error("offline"));
    holds("", "Base");
    type("notes", "Mine");
    await vi.advanceTimersByTimeAsync(saver.SAVE_PAUSE_MS);
    await load(); // still offline: the new page's attempt fails too
    run.mockReset().mockResolvedValue({});
  }

  it("keeps text typed just before a reload, inside the pause, and the new page sends it", async () => {
    run.mockResolvedValue({});
    type("title", "Typed");
    await load();
    expect(sent()).toEqual(["Typed"]);
    expect(saver.draftOf("t1", "title")).toBeUndefined();
  });

  it("survives a reload", async () => {
    await leftOver();
    expect(saver.draftOf("t1", "notes")?.notes).toBe("Mine");
  });

  it("is sent when the task is still at the version it was typed over", async () => {
    await leftOver();
    expect(saver.reopen("t1", "notes")).toBe("apply");
    await settle();
    expect(sent().at(-1)).toBe("Mine");
    expect(saver.draftOf("t1", "notes")).toBeUndefined();
  });

  it("asks, even when another window saved the same text: only its own save's revision confirms a draft", async () => {
    await leftOver();
    holds("", "Mine");
    expect(saver.reopen("t1", "notes")).toBe("apply");
    await settle();
    expect(saver.draftOf("t1", "notes")).toMatchObject({ notes: "Mine", conflict: true });
  });

  it("waits for Keep mine when the task changed elsewhere too, and sends nothing more until then", async () => {
    await leftOver();
    holds("", "Theirs");
    // Its unanswered save goes again first, and is refused.
    expect(saver.reopen("t1", "notes")).toBe("apply");
    await settle();
    expect(saver.draftOf("t1", "notes")?.conflict).toBe(true);
    expect(tasks.get("t1")!.notes).toBe("Theirs");
    const before = run.mock.calls.length;
    saver.retry();
    await settle();
    expect(run.mock.calls.length).toBe(before);
    await saver.keepMine("t1", "notes");
    await settle();
    expect(sent().at(-1)).toBe("Mine");
    expect(saver.draftOf("t1", "notes")).toBeUndefined();
  });

  it("is dropped by Use theirs", async () => {
    await leftOver();
    holds("", "Theirs");
    saver.reopen("t1", "notes");
    saver.discard("t1", "notes");
    expect(saver.draftOf("t1", "notes")).toBeUndefined();
    await load();
    expect(saver.draftOf("t1", "notes")).toBeUndefined();
  });
});

describe("drafts an earlier version stored", () => {
  it("asks about a draft stored before versions instead of sending it", async () => {
    holds("", "Base");
    stored.set(
      "scott-workspace.draft:w_gone0000:t1:notes",
      JSON.stringify({ notes: "Pre-version draft", from: ["Base"], at: 1 }),
    );
    run.mockResolvedValue({});
    await load();
    for (const fn of reached) fn();
    await settle();
    expect(run).not.toHaveBeenCalled();
    expect(saver.draftOf("t1", "notes")).toMatchObject({
      notes: "Pre-version draft",
      conflict: true,
    });
    const now = versionOf("notes");
    await saver.keepMine("t1", "notes");
    await settle();
    expect(run.mock.calls[0]![0]).toMatchObject({
      patch: { notes: "Pre-version draft" },
      from: { notes: [now] },
    });
  });

  it("asks about a draft stored before versions even when the task holds its text: only versions confirm", async () => {
    holds("", "Same");
    stored.set(
      "scott-workspace.draft:w_gone0000:t1:notes",
      JSON.stringify({ notes: "Same", from: ["Base"], at: 1 }),
    );
    await load();
    expect(saver.reopen("t1", "notes")).toBe("conflict");
    expect(saver.draftOf("t1", "notes")?.notes).toBe("Same");
  });

  it("moves drafts an earlier version kept under one key", async () => {
    stored.set(
      "scott-workspace.drafts",
      JSON.stringify({ "t1:notes": { notes: "Old draft", from: [""], at: 1 } }),
    );
    run.mockRejectedValue(new Error("offline"));
    await load();
    expect(saver.draftOf("t1", "notes")?.notes).toBe("Old draft");
    expect(stored.has("scott-workspace.drafts")).toBe(false);
  });
});

describe("a save from another window while this field is focused", () => {
  it("asks instead of sending when the page already holds the other save", async () => {
    run.mockResolvedValue({});
    holds("", "base");
    open("notes");
    holds("", "B's text"); // saved in window B; this editor still shows "base"
    type("notes", "base-local");
    await vi.advanceTimersByTimeAsync(saver.SAVE_PAUSE_MS);
    expect(sent()).toEqual([]);
    expect(saver.draftOf("t1", "notes")).toMatchObject({ notes: "base-local", conflict: true });
  });

  it("sends with what the editor showed, and keeps the draft as a conflict when the server refuses", async () => {
    holds("", "base"); // B's save hasn't reached this page yet
    run.mockRejectedValueOnce(Object.assign(new Error("changed"), { code: "conflict" }));
    type("notes", "base-local");
    await vi.advanceTimersByTimeAsync(saver.SAVE_PAUSE_MS);
    expect(run.mock.calls[0]![0]).toMatchObject({ from: { notes: [versionOf("notes")] } });
    expect(saver.draftOf("t1", "notes")).toMatchObject({ notes: "base-local", conflict: true });
    expect(saver.draftOf("t1", "notes")?.failed).toBeUndefined();
    type("notes", "base-local!");
    saver.retry();
    await vi.advanceTimersByTimeAsync(saver.SAVE_PAUSE_MS);
    expect(run).toHaveBeenCalledTimes(1);
    expect(saver.draftOf("t1", "notes")?.conflict).toBe(true);
  });

  it("reads the other save on a conflict refusal, so Keep mine replaces it", async () => {
    holds("", "base"); // B's save hasn't reached this page yet
    run.mockRejectedValueOnce(Object.assign(new Error("changed"), { code: "conflict" }));
    refresh.mockImplementationOnce(async () => holds("", "B's text"));
    type("notes", "base-local");
    await vi.advanceTimersByTimeAsync(saver.SAVE_PAUSE_MS);
    expect(refresh).toHaveBeenCalled();
    run.mockResolvedValue({});
    const now = versionOf("notes");
    await saver.keepMine("t1", "notes");
    await settle();
    expect(run.mock.calls[1]![0]).toMatchObject({
      patch: { notes: "base-local" },
      from: { notes: [now] },
    });
  });

  it("Keep mine sends over the other save once asked", async () => {
    holds("", "base");
    open("notes");
    holds("", "B's text");
    run.mockResolvedValue({});
    type("notes", "base-local");
    await vi.advanceTimersByTimeAsync(saver.SAVE_PAUSE_MS);
    const now = versionOf("notes");
    await saver.keepMine("t1", "notes");
    await settle();
    expect(run.mock.calls[0]![0]).toMatchObject({
      patch: { notes: "base-local" },
      from: { notes: [now] },
    });
  });
});

describe("typing on while saves keep failing", () => {
  it("lands once the server is back, with no conflict, however many failed sends came first", async () => {
    holds("", "base");
    run.mockRejectedValue(new Error("Server unreachable"));
    for (const text of ["a", "ab", "abc", "abcd", "abcde"]) {
      type("notes", text);
      await vi.advanceTimersByTimeAsync(saver.SAVE_PAUSE_MS);
    }
    run.mockReset().mockResolvedValue({});
    saver.retry();
    await settle();
    await settle();
    // The first unanswered save goes again under its id, then the newest text over the revision it left.
    expect(sent()).toEqual(["a", "abcde"]);
    expect(tasks.get("t1")!.notes).toBe("abcde");
    expect(saver.draftOf("t1", "notes")).toBeUndefined();
  });
});
