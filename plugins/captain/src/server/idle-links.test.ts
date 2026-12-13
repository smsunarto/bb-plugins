import { describe, expect, test } from "vitest";
import { asksTag, notesTag } from "../contract/rpc.ts";
import { createIdleLinker } from "./ship-links.ts";
import { deferred } from "../../test/test-host.ts";

const TIMELINE_ROWS = [
  {
    id: "root:t1:turn",
    kind: "turn",
    turnId: "t1",
    sourceSeqStart: 1,
    sourceSeqEnd: 8,
    startedAt: 100,
    createdAt: 200,
    status: "completed",
    completedAt: 200,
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
];
const SHIP_ASK = {
  id: "a1",
  kind: "ship",
  answer: null,
  messageSeq: null,
  taskKey: "BBP-1",
  askedAt: 120,
};

/**
 * One Captain turn that ran from 100 to 200, its final message seq 9 naming
 * BBP-1, plus the stand-ins the linker reads and writes.
 */
function fixture() {
  const gate = deferred();
  const f = {
    timelineCalls: [] as string[],
    invalidated: [] as string[][],
    askSeqs: new Map<string, number>(),
    noteSeqs: new Map<string, number>(),
    evicted: [] as string[],
    notes: [{ id: "n1", postedAt: 130 }],
    warnings: [] as string[],
    faults: { askWrite: 0, notesRead: 0 },
    release: gate.resolve,
    link: null as unknown as (threadId: string) => Promise<void>,
  };
  const fail = (key: keyof typeof f.faults) => {
    if (f.faults[key] > 0) {
      f.faults[key] -= 1;
      throw new Error("SQLITE_BUSY");
    }
  };
  f.link = createIdleLinker(
    {
      bb: {
        sdk: {
          threads: {
            timeline: async ({ threadId }: { threadId: string }) => {
              f.timelineCalls.push(threadId);
              await gate.promise;
              return { rows: TIMELINE_ROWS };
            },
          },
        },
        rpc: { experimental_invalidate: (tags: string[]) => f.invalidated.push(tags) },
        log: { warn: (message: string) => f.warnings.push(message) },
      },
      store: {
        pendingAsksOf: () => (f.askSeqs.has("a1") ? [] : [SHIP_ASK]),
        setAskMessageSeqOnce: (id: string, seq: number) => (
          fail("askWrite"),
          f.askSeqs.set(id, seq),
          true
        ),
      },
      notes: {
        unlinkedOf: () => (fail("notesRead"), f.notes.filter((n) => !f.noteSeqs.has(n.id))),
        setMessageSeqOnce: (id: string, seq: number) => (f.noteSeqs.set(id, seq), true),
      },
      ship: { evict: (id: string) => f.evicted.push(id) },
      now: () => 1_000,
    } as never,
    new AbortController().signal,
  );
  const run = (times = 1) => {
    const pending = Promise.all(Array.from({ length: times }, () => f.link("thr_cap")));
    f.release();
    return pending;
  };
  return { ...f, run };
}

describe("the Captain's idle link pass", () => {
  test("links a ship ask and a note from one timeline read, and coalesces idles", async () => {
    const f = fixture();
    await f.run(2);

    expect(f.timelineCalls).toEqual(["thr_cap"]);
    expect(f.askSeqs.get("a1")).toBe(9);
    expect(f.noteSeqs.get("n1")).toBe(9);
    expect(f.evicted).toEqual(["a1"]);
    expect(f.invalidated).toEqual([[asksTag("thr_cap"), notesTag("thr_cap")]]);
  });

  test("an idle during a pass runs one more, which links what arrived meanwhile", async () => {
    const f = fixture();
    const first = f.link("thr_cap");
    // Posted while the first pass waits on the timeline, so only a rerun sees it.
    f.notes.push({ id: "n2", postedAt: 150 });
    const second = f.link("thr_cap");
    f.release();
    await Promise.all([first, second]);

    expect(f.timelineCalls).toEqual(["thr_cap", "thr_cap"]);
    expect(f.noteSeqs.get("n2")).toBe(9);
  });

  test("a failed ship-ask write still links the note", async () => {
    const f = fixture();
    f.faults.askWrite = 1;
    await f.run();

    expect(f.askSeqs.has("a1")).toBe(false);
    expect(f.noteSeqs.get("n1")).toBe(9);
    expect(f.evicted).toEqual([]);
    expect(f.invalidated).toEqual([[notesTag("thr_cap")]]);
    expect(f.warnings).toEqual(["linking ship asks for thr_cap: SQLITE_BUSY"]);
  });

  test("a pass that throws still runs the one an idle asked for during it", async () => {
    const f = fixture();
    f.faults.notesRead = 1;
    await f.run(2);

    expect(f.warnings).toEqual(["linking for thr_cap: SQLITE_BUSY"]);
    expect(f.askSeqs.get("a1")).toBe(9);
    expect(f.noteSeqs.get("n1")).toBe(9);
  });

  test("reads no timeline when nothing is unlinked", async () => {
    const f = fixture();
    f.askSeqs.set("a1", 9);
    f.noteSeqs.set("n1", 9);
    await f.run();
    expect(f.timelineCalls).toEqual([]);
  });
});
