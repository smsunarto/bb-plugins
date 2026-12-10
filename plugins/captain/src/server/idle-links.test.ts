import { describe, expect, test } from "vitest";
import { asksTag, notesTag } from "../contract/rpc.ts";
import { createIdleLinker } from "./ship-links.ts";

/**
 * One Captain turn that ran from 100 to 200, its final message seq 9 naming
 * BBP-1, plus the stand-ins the linker reads and writes.
 */
function fixture() {
  const timelineCalls: string[] = [];
  const invalidated: string[][] = [];
  const askSeqs = new Map<string, number>();
  const noteSeqs = new Map<string, number>();
  const evicted: string[] = [];
  const shipAsk = {
    id: "a1",
    kind: "ship",
    answer: null,
    messageSeq: null,
    taskKey: "BBP-1",
    askedAt: 120,
  };
  const notes = [{ id: "n1", postedAt: 130 }];
  const warnings: string[] = [];
  const faults = { askWrite: 0, notesRead: 0 };
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const deps = {
    bb: {
      sdk: {
        threads: {
          timeline: async ({ threadId }: { threadId: string }) => {
            timelineCalls.push(threadId);
            await gate;
            return {
              rows: [
                {
                  id: "root:t1:turn",
                  kind: "turn",
                  turnId: "t1",
                  sourceSeqStart: 1,
                  sourceSeqEnd: 8,
                  startedAt: 100,
                  createdAt: 200,
                  status: "completed",
                  summaryCount: 1,
                  completedAt: 200,
                  children: null,
                },
                {
                  id: "root:msg_9",
                  kind: "conversation",
                  role: "assistant",
                  turnId: "t1",
                  messageSeq: 9,
                  sourceSeqStart: 9,
                  sourceSeqEnd: 9,
                  startedAt: 185,
                  createdAt: 190,
                  text: "Ready to ship BBP-1.",
                },
              ],
            };
          },
        },
      },
      rpc: { experimental_invalidate: (tags: string[]) => invalidated.push(tags) },
      log: { warn: (message: string) => warnings.push(message) },
    },
    store: {
      pendingAsksOf: () => (askSeqs.has("a1") ? [] : [shipAsk]),
      setAskMessageSeqOnce: (id: string, seq: number) => {
        if (faults.askWrite > 0) {
          faults.askWrite -= 1;
          throw new Error("SQLITE_BUSY");
        }
        askSeqs.set(id, seq);
        return true;
      },
    },
    notes: {
      unlinkedOf: () => {
        if (faults.notesRead > 0) {
          faults.notesRead -= 1;
          throw new Error("SQLITE_BUSY");
        }
        return notes.filter((note) => !noteSeqs.has(note.id));
      },
      setMessageSeqOnce: (id: string, seq: number) => {
        noteSeqs.set(id, seq);
        return true;
      },
    },
    ship: { evict: (id: string) => evicted.push(id) },
    now: () => 1_000,
  };
  return {
    deps,
    timelineCalls,
    invalidated,
    askSeqs,
    noteSeqs,
    evicted,
    notes,
    warnings,
    faults,
    release,
  };
}

describe("the Captain's idle link pass", () => {
  test("links a ship ask and a note from one timeline read, and coalesces idles", async () => {
    const f = fixture();
    const link = createIdleLinker(f.deps as never, new AbortController().signal);

    const first = link("thr_cap");
    const second = link("thr_cap");
    f.release();
    await Promise.all([first, second]);

    expect(f.timelineCalls).toEqual(["thr_cap"]);
    expect(f.askSeqs.get("a1")).toBe(9);
    expect(f.noteSeqs.get("n1")).toBe(9);
    expect(f.evicted).toEqual(["a1"]);
    expect(f.invalidated).toEqual([[asksTag("thr_cap"), notesTag("thr_cap")]]);
  });

  test("an idle during a pass runs one more, which links what arrived meanwhile", async () => {
    const f = fixture();
    const link = createIdleLinker(f.deps as never, new AbortController().signal);

    const first = link("thr_cap");
    // Posted while the first pass waits on the timeline, so only a rerun sees it.
    f.notes.push({ id: "n2", postedAt: 150 });
    const second = link("thr_cap");
    f.release();
    await Promise.all([first, second]);

    expect(f.timelineCalls).toEqual(["thr_cap", "thr_cap"]);
    expect(f.noteSeqs.get("n2")).toBe(9);
  });

  test("a failed ship-ask write still links the note", async () => {
    const f = fixture();
    f.faults.askWrite = 1;
    f.release();
    await createIdleLinker(f.deps as never, new AbortController().signal)("thr_cap");

    expect(f.askSeqs.has("a1")).toBe(false);
    expect(f.noteSeqs.get("n1")).toBe(9);
    expect(f.evicted).toEqual([]);
    expect(f.invalidated).toEqual([[notesTag("thr_cap")]]);
    expect(f.warnings).toEqual(["linking ship asks for thr_cap: SQLITE_BUSY"]);
  });

  test("a pass that throws still runs the one an idle asked for during it", async () => {
    const f = fixture();
    f.faults.notesRead = 1;
    f.release();
    const link = createIdleLinker(f.deps as never, new AbortController().signal);
    await Promise.all([link("thr_cap"), link("thr_cap")]);

    expect(f.warnings).toEqual(["linking for thr_cap: SQLITE_BUSY"]);
    expect(f.askSeqs.get("a1")).toBe(9);
    expect(f.noteSeqs.get("n1")).toBe(9);
  });

  test("reads no timeline when nothing is unlinked", async () => {
    const f = fixture();
    f.askSeqs.set("a1", 9);
    f.noteSeqs.set("n1", 9);
    f.release();
    await createIdleLinker(f.deps as never, new AbortController().signal)("thr_cap");
    expect(f.timelineCalls).toEqual([]);
  });
});
