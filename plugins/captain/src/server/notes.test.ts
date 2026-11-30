import { describe, expect, test } from "vitest";
import { NOTE_SEEN_TTL_MS, NOTE_TTL_MS, type NoteItem } from "../contract/queue.ts";
import { resolveNoteMessageFromTimeline } from "./notes.ts";
import { MESSAGE_SEQ_NONE } from "./store.ts";
import { captainHost, newCaptain } from "./test-host.ts";

const json = (stdout: string) =>
  JSON.parse(stdout) as {
    ok: boolean;
    results: ({ id: string; state: string } & Record<string, unknown>)[];
    blockers: { reason: string; fix: string }[];
  };

async function setup() {
  const host = await captainHost();
  const captainId = await newCaptain(host);
  const as = (argv: string[]) => host.runCli(argv, { threadId: captainId });
  const banner = async () =>
    ((await host.callRpc("notes", { captainId })) as { items: NoteItem[] }).items;
  return { host, captainId, as, banner };
}

const post = (kind: string, text: string, ...extra: string[]) => [
  "post",
  text,
  "--kind",
  kind,
  ...extra,
  "--json",
];

describe("bb captain post", () => {
  test("--help names the three kinds and needs no option or task", async () => {
    const { as } = await setup();
    const help = await as(["post", "--help"]);
    const text = `${help.stdout ?? ""}${help.stderr ?? ""}`;
    expect(text).toContain("answer");
    expect(text).toContain("result");
    expect(text).toContain("blocker");
    expect(text).toContain("--task");
    expect(text).not.toContain("--option");
  });

  test("posts one answer, one result and one blocker, with no --option and no --task", async () => {
    const { as, banner } = await setup();
    const answer = await as(post("answer", "Tasks reads use one index", "--detail", "**Why**: …"));
    const result = await as(post("result", "The share button shipped", "--task", "bbp-12"));
    const blocker = await as(post("blocker", "Dev Mac is offline"));

    for (const run of [answer, result, blocker]) expect(run.exitCode, run.stdout).toBe(0);
    expect(json(answer.stdout).results[0]).toMatchObject({ id: "n1", state: "posted" });
    expect(json(result.stdout).results[0]).toMatchObject({
      id: "n2",
      kind: "result",
      task: "BBP-12",
    });
    expect(json(blocker.stdout).results[0]).toMatchObject({
      id: "n3",
      kind: "blocker",
      expiresAt: null,
    });

    const items = await banner();
    expect(items.map((item) => [item.id, item.noteKind, item.task, item.text])).toEqual([
      ["n1", "answer", null, "Tasks reads use one index"],
      ["n2", "result", "BBP-12", "The share button shipped"],
      ["n3", "blocker", null, "Dev Mac is offline"],
    ]);
    expect(items[0]?.detail).toBe("**Why**: …");
    expect(items[0]?.expiresAt).toBe(items[0]!.since + NOTE_TTL_MS);
  });

  test("a rerun returns the note on show; a bad line or task key is refused", async () => {
    const { as, banner } = await setup();
    await as(post("answer", "Same line"));
    const again = await as(post("answer", "Same line"));
    expect(json(again.stdout).results[0]).toMatchObject({ id: "n1", state: "exists" });
    expect(await banner()).toHaveLength(1);

    const long = await as(post("result", "x".repeat(81)));
    expect(long.exitCode).not.toBe(0);
    expect(json(long.stdout).blockers[0]?.reason).toContain("1 to 80 characters");
    const task = await as(post("result", "Shipped", "--task", "not a key"));
    expect(json(task.stdout).blockers[0]?.reason).toContain("is not a task key");
  });

  test("post clear takes a blocker down from the Captain's side", async () => {
    const { as, banner } = await setup();
    await as(post("blocker", "Dev Mac is offline"));
    const cleared = await as(["post", "clear", "n1", "--json"]);
    expect(json(cleared.stdout).results[0]).toMatchObject({ id: "n1", state: "cleared" });
    expect(await banner()).toEqual([]);
  });
});

describe("the banner's notes", () => {
  test("a dismissed note stays gone after the plugin reloads", async () => {
    const { host, captainId, as, banner } = await setup();
    await as(post("answer", "One"));
    await as(post("result", "Two"));

    await host.callRpc("dismissNote", { captainId, noteId: "n1" });
    expect((await banner()).map((item) => item.id)).toEqual(["n2"]);

    await host.reload();
    expect((await banner()).map((item) => item.id)).toEqual(["n2"]);
    expect(host.server).toBeDefined();
  });

  test("answers expire 24h after posting or an hour after seen; blockers stay", async () => {
    const { host, captainId, as, banner } = await setup();
    const start = host.now();
    await as(post("answer", "Unseen answer"));
    await as(post("result", "Seen result"));
    await as(post("blocker", "Still blocked"));

    const seenAt = start + 10_000;
    host.setNow(seenAt);
    await host.callRpc("seeNote", { captainId, noteId: "n2" });
    // A second sight keeps the first.
    host.setNow(seenAt + 5_000);
    const second = (await host.callRpc("seeNote", { captainId, noteId: "n2" })) as {
      seenAt: number;
    };
    expect(second.seenAt).toBe(seenAt);

    host.setNow(seenAt + NOTE_SEEN_TTL_MS);
    expect((await banner()).map((item) => item.id)).toEqual(["n1", "n3"]);
    host.setNow(start + NOTE_TTL_MS);
    expect((await banner()).map((item) => item.id)).toEqual(["n3"]);
    host.setNow(start + 20 * NOTE_TTL_MS);
    expect((await banner()).map((item) => item.id)).toEqual(["n3"]);
  });

  test("notes are not counted as Needs you on the thread list", async () => {
    const { host, captainId, as } = await setup();
    await as(post("result", "Shipped"));
    expect(await host.callRpc("needsYou", { keys: [captainId] })).toEqual({ [captainId]: 0 });
  });

  test("on the Captain's idle a note links to the turn that posted it", async () => {
    const { host, captainId, as, banner } = await setup();
    const postedAt = host.now();
    await as(post("answer", "Tasks reads use one index"));
    host.timelines.set(captainId, {
      rows: [
        {
          id: "root:turn_1:turn",
          kind: "turn",
          turnId: "turn_1",
          sourceSeqStart: 1,
          sourceSeqEnd: 4,
          startedAt: postedAt - 100,
          createdAt: postedAt + 60,
          status: "completed",
          summaryCount: 1,
          completedAt: postedAt + 60,
          children: null,
        },
        {
          id: "root:msg_5",
          kind: "conversation",
          role: "assistant",
          turnId: "turn_1",
          messageSeq: 5,
          sourceSeqStart: 5,
          sourceSeqEnd: 5,
          startedAt: postedAt + 40,
          createdAt: postedAt + 50,
          text: "Answered in the banner.",
        },
      ],
    });
    await host.harness.behavior.emitThreadEvent("thread.idle", {
      thread: { id: captainId, parentThreadId: null },
      lastAssistantText: "Answered in the banner.",
    } as never);

    const [item] = await banner();
    expect(item?.messageSeq).toBe(5);
    expect(item?.captainProjectId).not.toBeNull();
  });
});

describe("resolveNoteMessageFromTimeline", () => {
  const completed = (startedAt: number, completedAt: number, seq: number | null, at: number) => [
    {
      turnId: "t",
      startedAt,
      completedAt,
      terminalMessage: seq === null ? null : { seq, createdAt: at, text: "Done." },
    },
  ];
  const empty = { rows: [] };

  test("waits while no turn has finished since the post", () => {
    expect(resolveNoteMessageFromTimeline(empty, { postedAt: 100 }, [])).toBeNull();
  });

  test("links the final message of the first turn to finish after the post", () => {
    expect(
      resolveNoteMessageFromTimeline(empty, { postedAt: 100 }, completed(50, 150, 9, 140)),
    ).toBe(9);
  });

  test("a turn with no message after the post means no link", () => {
    expect(
      resolveNoteMessageFromTimeline(empty, { postedAt: 100 }, completed(50, 150, 9, 90)),
    ).toBe(MESSAGE_SEQ_NONE);
    expect(
      resolveNoteMessageFromTimeline(empty, { postedAt: 100 }, completed(50, 150, null, 0)),
    ).toBe(MESSAGE_SEQ_NONE);
  });
});
