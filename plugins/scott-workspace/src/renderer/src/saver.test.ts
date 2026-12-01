// A title or description typed on the task page stays a draft until the server confirms it: a failed save keeps it
// and says so, Retry and a reconnect send it again, the latest text wins, and a draft found later is sent, dropped or
// asked about.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { run, refresh, reached, tasks } = vi.hoisted(() => ({
  run: vi.fn<(op: { id: string; patch: Record<string, string> }) => Promise<unknown>>(),
  /** A read of the server; a test makes it bring in another window's save. */
  refresh: vi.fn<() => Promise<void>>(),
  reached: [] as (() => void)[],
  /** What the page's model holds: the task's title and notes, as another window may change them. */
  tasks: new Map<string, { title: string; notes: string }>(),
}));
vi.mock("./data", () => ({
  run,
  refresh,
  errorText: (e: unknown) => (e instanceof Error ? e.message : String(e)),
  onServerReached: (fn: () => void) => reached.push(fn),
  getConn: () => ({ ready: true, error: null }),
  getModel: () => ({ task: (id: string) => tasks.get(id) }),
}));
/** The task as the model holds it now. */
const holds = (title: string, notes = "") => void tasks.set("t1", { title, notes });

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
const load = async () => {
  vi.resetModules();
  saver = await import("./saver");
};

/** A promise the test settles by hand. */
function later() {
  let resolve!: () => void, reject!: (e: Error) => void;
  const promise = new Promise<void>((y, n) => ((resolve = y), (reject = n)));
  return { promise, resolve, reject };
}
const sent = () => run.mock.calls.map(([op]) => op.patch.title ?? op.patch.notes);
const settle = () => vi.advanceTimersByTimeAsync(0);

beforeEach(async () => {
  vi.useFakeTimers();
  run.mockReset();
  refresh.mockReset().mockResolvedValue(undefined);
  stored.clear();
  reached.length = 0;
  tasks.clear();
  holds("", "");
  await load();
});
afterEach(() => void vi.useRealTimers());

describe("saving the title and description", () => {
  it("sends after a pause in typing and drops the draft once the server confirms it", async () => {
    run.mockResolvedValue({});
    saver.edit("t1", "title", "N", "");
    saver.edit("t1", "title", "Ne", "");
    expect(sent()).toEqual([]);
    await vi.advanceTimersByTimeAsync(saver.SAVE_PAUSE_MS);
    expect(sent()).toEqual(["Ne"]);
    expect(saver.draftOf("t1", "title")).toBeUndefined();
  });

  it("keeps the text when the save fails, says why, and drops it once Retry succeeds", async () => {
    run.mockRejectedValueOnce(new Error("Server unreachable"));
    holds("Old title");
    saver.edit("t1", "title", "New title", "Old title");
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
    saver.edit("t1", "notes", "Body", "");
    await vi.advanceTimersByTimeAsync(saver.SAVE_PAUSE_MS);
    expect(saver.draftOf("t1", "notes")?.failed).toBe("offline");
    for (const fn of reached) fn();
    await settle();
    expect(saver.draftOf("t1", "notes")).toBeUndefined();
  });

  it("sends one save per field at a time, and the latest text last", async () => {
    const first = later();
    run.mockReturnValueOnce(first.promise).mockResolvedValue({});
    saver.edit("t1", "title", "A", "");
    await vi.advanceTimersByTimeAsync(saver.SAVE_PAUSE_MS);
    saver.edit("t1", "title", "AB", "A");
    saver.flush("t1", "title");
    expect(sent()).toEqual(["A"]);
    first.resolve();
    await settle();
    expect(sent()).toEqual(["A", "AB"]);
    expect(saver.draftOf("t1", "title")).toBeUndefined();
  });

  it("keeps a draft typed over a failed save, sending the newer text on Retry", async () => {
    const first = later();
    run.mockReturnValueOnce(first.promise).mockResolvedValue({});
    saver.edit("t1", "title", "A", "");
    await vi.advanceTimersByTimeAsync(saver.SAVE_PAUSE_MS);
    saver.edit("t1", "title", "AB", "A");
    first.reject(new Error("refused"));
    await settle();
    expect(saver.draftOf("t1", "title")).toMatchObject({ notes: "AB", failed: "refused" });
    saver.retryField("t1", "title");
    await settle();
    expect(sent()).toEqual(["A", "AB"]);
  });
});

describe("sending a failed draft again", () => {
  it("asks instead of writing over a change another window made meanwhile", async () => {
    run.mockRejectedValueOnce(new Error("offline")).mockResolvedValue({});
    saver.edit("t1", "title", "Mine", "");
    await vi.advanceTimersByTimeAsync(saver.SAVE_PAUSE_MS);
    holds("Theirs");
    for (const fn of reached) fn();
    saver.retryField("t1", "title");
    saver.flush("t1", "title");
    await settle();
    expect(sent()).toEqual(["Mine"]);
    expect(saver.draftOf("t1", "title")).toMatchObject({ notes: "Mine", conflict: true });
  });

  it("drops the draft of a task deleted meanwhile", async () => {
    run.mockRejectedValueOnce(new Error("offline"));
    saver.edit("t1", "title", "Mine", "");
    await vi.advanceTimersByTimeAsync(saver.SAVE_PAUSE_MS);
    tasks.clear();
    saver.retry();
    await settle();
    expect(sent()).toEqual(["Mine"]);
    expect(saver.draftOf("t1", "title")).toBeUndefined();
  });
});

describe("a draft found when the task opens again", () => {
  /** Leaves a failed draft of "Mine" typed over "Base", then reloads the page. */
  async function leftOver() {
    run.mockRejectedValueOnce(new Error("offline"));
    holds("", "Base");
    saver.edit("t1", "notes", "Mine", "Base");
    await vi.advanceTimersByTimeAsync(saver.SAVE_PAUSE_MS);
    await load();
    run.mockResolvedValue({});
  }

  it("keeps text typed just before a reload, inside the pause", async () => {
    saver.edit("t1", "title", "Typed", "");
    await load();
    expect(saver.draftOf("t1", "title")?.notes).toBe("Typed");
    expect(run).not.toHaveBeenCalled();
  });

  it("survives a reload", async () => {
    await leftOver();
    expect(saver.draftOf("t1", "notes")?.notes).toBe("Mine");
  });

  it("is sent when the task still holds what it was typed over", async () => {
    await leftOver();
    holds("", "Base");
    expect(saver.reopen("t1", "notes")).toBe("apply");
    await settle();
    expect(sent().at(-1)).toBe("Mine");
    expect(saver.draftOf("t1", "notes")).toBeUndefined();
  });

  it("is dropped when the task already holds it", async () => {
    await leftOver();
    holds("", "Mine");
    expect(saver.reopen("t1", "notes")).toBe("none");
    expect(saver.draftOf("t1", "notes")).toBeUndefined();
  });

  it("waits for Keep mine when the task changed elsewhere too, and sends nothing until then", async () => {
    await leftOver();
    const before = run.mock.calls.length;
    holds("", "Theirs");
    expect(saver.reopen("t1", "notes")).toBe("conflict");
    expect(saver.draftOf("t1", "notes")?.conflict).toBe(true);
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

describe("drafts in two tabs", () => {
  it("keeps each tab's draft when both type offline", async () => {
    run.mockRejectedValue(new Error("Server unreachable"));
    tasks.set("t2", { title: "Two", notes: "" });
    holds("One");
    // Both tabs open before either types, sharing localStorage.
    const a = saver;
    await load();
    const b = saver;
    a.edit("t1", "title", "One, from A", "One");
    b.edit("t2", "title", "Two, from B", "Two");
    a.edit("t1", "title", "One, from A again", "One");
    await vi.advanceTimersByTimeAsync(saver.SAVE_PAUSE_MS);
    await load(); // either tab reloaded
    expect(saver.draftOf("t1", "title")?.notes).toBe("One, from A again");
    expect(saver.draftOf("t2", "title")?.notes).toBe("Two, from B");
  });

  it("moves drafts an earlier version kept under one key", async () => {
    stored.set(
      "scott-workspace.drafts",
      JSON.stringify({ "t1:notes": { notes: "Old draft", from: [""], at: 1 } }),
    );
    await load();
    expect(saver.draftOf("t1", "notes")?.notes).toBe("Old draft");
    expect(stored.has("scott-workspace.drafts")).toBe(false);
  });
});

describe("a save from another window while this field is focused", () => {
  it("asks instead of sending when the page already holds the other save", async () => {
    run.mockResolvedValue({});
    holds("", "B's text"); // saved in window B; this editor still shows "base"
    saver.edit("t1", "notes", "base-local", "base");
    await vi.advanceTimersByTimeAsync(saver.SAVE_PAUSE_MS);
    expect(sent()).toEqual([]);
    expect(saver.draftOf("t1", "notes")).toMatchObject({ notes: "base-local", conflict: true });
  });

  it("sends with what the editor showed, and keeps the draft as a conflict when the server refuses", async () => {
    holds("", "base"); // B's save hasn't reached this page yet
    run.mockRejectedValueOnce(Object.assign(new Error("changed"), { code: "conflict" }));
    saver.edit("t1", "notes", "base-local", "base");
    await vi.advanceTimersByTimeAsync(saver.SAVE_PAUSE_MS);
    expect(run.mock.calls[0]![0]).toMatchObject({ from: { notes: ["base"] } });
    expect(saver.draftOf("t1", "notes")).toMatchObject({ notes: "base-local", conflict: true });
    expect(saver.draftOf("t1", "notes")?.failed).toBeUndefined();
    saver.edit("t1", "notes", "base-local!", "base-local");
    saver.retry();
    await vi.advanceTimersByTimeAsync(saver.SAVE_PAUSE_MS);
    expect(run).toHaveBeenCalledTimes(1);
    expect(saver.draftOf("t1", "notes")?.conflict).toBe(true);
  });

  it("reads the other save on a conflict refusal, so Keep mine replaces it", async () => {
    holds("", "base"); // B's save hasn't reached this page yet
    run.mockRejectedValueOnce(Object.assign(new Error("changed"), { code: "conflict" }));
    refresh.mockImplementation(async () => holds("", "B's text"));
    saver.edit("t1", "notes", "base-local", "base");
    await vi.advanceTimersByTimeAsync(saver.SAVE_PAUSE_MS);
    expect(refresh).toHaveBeenCalled();
    run.mockResolvedValue({});
    await saver.keepMine("t1", "notes");
    await settle();
    expect(run.mock.calls[1]![0]).toMatchObject({
      patch: { notes: "base-local" },
      from: { notes: expect.arrayContaining(["B's text"]) },
    });
  });

  it("Keep mine sends over the other save once asked", async () => {
    holds("", "B's text");
    run.mockResolvedValue({});
    saver.edit("t1", "notes", "base-local", "base");
    await vi.advanceTimersByTimeAsync(saver.SAVE_PAUSE_MS);
    await saver.keepMine("t1", "notes");
    await settle();
    expect(run.mock.calls[0]![0]).toMatchObject({
      patch: { notes: "base-local" },
      from: { notes: expect.arrayContaining(["B's text"]) },
    });
  });
});

describe("typing on while saves keep failing", () => {
  it("sends once the server is back, with no conflict, however many failed sends came first", async () => {
    holds("", "base");
    run.mockRejectedValue(new Error("Server unreachable"));
    for (const text of ["a", "ab", "abc", "abcd", "abcde"]) {
      saver.edit("t1", "notes", text, "base");
      await vi.advanceTimersByTimeAsync(saver.SAVE_PAUSE_MS);
    }
    run.mockReset().mockResolvedValue({});
    saver.retry();
    await settle();
    expect(sent()).toEqual(["abcde"]);
    expect(saver.draftOf("t1", "notes")).toBeUndefined();
  });
});
