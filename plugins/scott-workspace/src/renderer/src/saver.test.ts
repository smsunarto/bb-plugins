// A title or description typed on the task page stays a draft until the server confirms it: a failed save keeps it
// and says so, Retry and a reconnect send it again, the latest text wins, and a draft found later is sent, dropped or
// asked about.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { run, reconnected } = vi.hoisted(() => ({
  run: vi.fn<(op: { id: string; patch: Record<string, string> }) => Promise<unknown>>(),
  reconnected: [] as (() => void)[],
}));
vi.mock("./data", () => ({
  run,
  errorText: (e: unknown) => (e instanceof Error ? e.message : String(e)),
  onReconnected: (fn: () => void) => reconnected.push(fn),
}));

/** localStorage for the node test environment. */
const stored = new Map<string, string>();
vi.stubGlobal("localStorage", {
  getItem: (k: string) => stored.get(k) ?? null,
  setItem: (k: string, v: string) => void stored.set(k, v),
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
  stored.clear();
  reconnected.length = 0;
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
    for (const fn of reconnected) fn();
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

describe("a draft found when the task opens again", () => {
  /** Leaves a failed draft of "Mine" typed over "Base", then reloads the page. */
  async function leftOver() {
    run.mockRejectedValueOnce(new Error("offline"));
    saver.edit("t1", "notes", "Mine", "Base");
    await vi.advanceTimersByTimeAsync(saver.SAVE_PAUSE_MS);
    await load();
    run.mockResolvedValue({});
  }

  it("survives a reload", async () => {
    await leftOver();
    expect(saver.draftOf("t1", "notes")?.notes).toBe("Mine");
  });

  it("is sent when the task still holds what it was typed over", async () => {
    await leftOver();
    expect(saver.reopen("t1", "notes", "Base")).toBe("apply");
    await settle();
    expect(sent().at(-1)).toBe("Mine");
    expect(saver.draftOf("t1", "notes")).toBeUndefined();
  });

  it("is dropped when the task already holds it", async () => {
    await leftOver();
    expect(saver.reopen("t1", "notes", "Mine")).toBe("none");
    expect(saver.draftOf("t1", "notes")).toBeUndefined();
  });

  it("waits for Keep mine when the task changed elsewhere too, and sends nothing until then", async () => {
    await leftOver();
    const before = run.mock.calls.length;
    expect(saver.reopen("t1", "notes", "Theirs")).toBe("conflict");
    expect(saver.draftOf("t1", "notes")?.conflict).toBe(true);
    saver.retry();
    await settle();
    expect(run.mock.calls.length).toBe(before);
    saver.keepMine("t1", "notes", "Theirs");
    await settle();
    expect(sent().at(-1)).toBe("Mine");
    expect(saver.draftOf("t1", "notes")).toBeUndefined();
  });

  it("is dropped by Use theirs", async () => {
    await leftOver();
    saver.reopen("t1", "notes", "Theirs");
    saver.discard("t1", "notes");
    expect(saver.draftOf("t1", "notes")).toBeUndefined();
    await load();
    expect(saver.draftOf("t1", "notes")).toBeUndefined();
  });
});
