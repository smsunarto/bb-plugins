import { describe, expect, test } from "vitest";
import { NOTE_SEEN_TTL_MS, NOTE_TTL_MS, type NoteItem } from "../contract/queue.ts";
import { asksTag, notesTag } from "../contract/rpc.ts";
import { DRIVE_FILE_MAX_BYTES } from "./drive.ts";
import { NOTE_KEEP_MS, resolveNoteMessageFromTimeline } from "./notes.ts";
import type { TimelineTurn } from "./ship-links.ts";
import { MESSAGE_SEQ_NONE } from "./store.ts";
import { captainHost, newCaptain } from "../../test/test-host.ts";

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
  const ids = async () => (await banner()).map((item) => item.id);
  return { host, captainId, as, banner, ids };
}

const post = (kind: string, text: string, ...extra: string[]) => [
  "post",
  text,
  "--kind",
  kind,
  ...extra,
  "--json",
];

/** A top-level turn row and its final assistant message, as `threads.timeline` serves them. */
function turnRows(
  turnId: string,
  opts: {
    status: "completed" | "interrupted" | "error";
    startedAt: number;
    endedAt: number;
    seq: number;
    text?: string;
  },
) {
  const completed = opts.status === "completed";
  return [
    {
      id: `root:${turnId}:turn`,
      kind: "turn",
      turnId,
      sourceSeqStart: opts.seq - 3,
      sourceSeqEnd: opts.seq - 1,
      startedAt: opts.startedAt,
      createdAt: opts.endedAt,
      status: opts.status,
      summaryCount: 1,
      completedAt: completed ? opts.endedAt : null,
      children: null,
    },
    {
      id: `root:msg_${opts.seq}`,
      kind: "conversation",
      role: "assistant",
      turnId,
      messageSeq: opts.seq,
      sourceSeqStart: opts.seq,
      sourceSeqEnd: opts.seq,
      startedAt: opts.endedAt - 15,
      createdAt: opts.endedAt - 10,
      text: opts.text ?? "Answered in the banner.",
    },
  ];
}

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
    const { as, ids } = await setup();
    await as(post("answer", "Same line"));
    const again = await as(post("answer", "Same line"));
    expect(json(again.stdout).results[0]).toMatchObject({ id: "n1", state: "exists" });
    expect(await ids()).toEqual(["n1"]);

    const long = await as(post("result", "x".repeat(81)));
    expect(long.exitCode).not.toBe(0);
    expect(json(long.stdout).blockers[0]?.reason).toContain("1 to 80 characters");
    const task = await as(post("result", "Shipped", "--task", "not a key"));
    expect(json(task.stdout).blockers[0]?.reason).toContain("is not a task key");
  });

  test("the same line after the note expired posts a new note with the new detail", async () => {
    const { host, as, banner } = await setup();
    await as(post("result", "Nightly sweep done", "--detail", "Monday"));
    host.setNow(host.now() + NOTE_TTL_MS);
    expect(await banner()).toEqual([]);

    const again = await as(post("result", "Nightly sweep done", "--detail", "Tuesday"));
    expect(json(again.stdout).results[0]).toMatchObject({ id: "n2", state: "posted" });
    expect((await banner()).map((item) => [item.id, item.detail])).toEqual([["n2", "Tuesday"]]);
  });

  test("the same line an hour after the user saw the note posts a new note", async () => {
    const { host, captainId, as, ids } = await setup();
    await as(post("answer", "Same line"));
    await host.callRpc("seeNote", { captainId, noteId: "n1" });
    host.setNow(host.now() + NOTE_SEEN_TTL_MS);
    const again = await as(post("answer", "Same line"));
    expect(json(again.stdout).results[0]).toMatchObject({ id: "n2", state: "posted" });
    expect(await ids()).toEqual(["n2"]);
  });

  test("the same line after a dismiss posts a new note", async () => {
    const { host, captainId, as, ids } = await setup();
    await as(post("answer", "Same line"));
    await host.callRpc("dismissNote", { captainId, noteId: "n1" });
    const again = await as(post("answer", "Same line"));
    expect(json(again.stdout).results[0]).toMatchObject({ id: "n2", state: "posted" });
    expect(await ids()).toEqual(["n2"]);
  });

  test("an open blocker posted again with new detail keeps its id and takes the detail", async () => {
    const { as, banner } = await setup();
    await as(post("blocker", "Dev Mac is offline", "--detail", "Since 09:00."));
    const again = await as(
      post("blocker", "Dev Mac is offline", "--detail", "Since 09:00; rebooting."),
    );
    expect(json(again.stdout).results[0]).toMatchObject({
      id: "n1",
      state: "updated",
      detail: "Since 09:00; rebooting.",
    });
    expect((await banner()).map((item) => [item.id, item.detail])).toEqual([
      ["n1", "Since 09:00; rebooting."],
    ]);
  });

  test("a detail over the file cap is refused, for post and for ask", async () => {
    const { as } = await setup();
    const big = "x".repeat(DRIVE_FILE_MAX_BYTES + 1);
    const posted = await as(post("answer", "Too long", "--detail", big));
    expect(posted.exitCode).not.toBe(0);
    expect(json(posted.stdout).blockers[0]?.reason).toContain(`over ${DRIVE_FILE_MAX_BYTES} bytes`);
    const asked = await as([
      "ask",
      "Pick one",
      "--kind",
      "improve",
      "--option",
      "A",
      "--option",
      "B",
      "--detail",
      big,
      "--json",
    ]);
    expect(asked.exitCode).not.toBe(0);
    expect(json(asked.stdout).blockers.map((b) => b.reason)).toContainEqual(
      expect.stringContaining(`over ${DRIVE_FILE_MAX_BYTES} bytes`),
    );
  });

  test("post clear takes a blocker down; a second clear says it is already gone", async () => {
    const { as, banner } = await setup();
    await as(post("blocker", "Dev Mac is offline"));
    const cleared = await as(["post", "clear", "n1", "--json"]);
    expect(json(cleared.stdout).results[0]).toMatchObject({ id: "n1", state: "cleared" });
    expect(await banner()).toEqual([]);
    const again = await as(["post", "clear", "n1", "--json"]);
    expect(json(again.stdout).results[0]).toMatchObject({ id: "n1", state: "already-gone" });
  });

  test("post clear refuses another Captain's note", async () => {
    const { host, as } = await setup();
    const other = await newCaptain(host, ["--name", "Other", "--repo", "bb-plugins"]);
    await host.runCli(post("blocker", "Other's blocker"), { threadId: other });
    const refused = await as(["post", "clear", "n1", "--json"]);
    expect(refused.exitCode).not.toBe(0);
    expect(json(refused.stdout).blockers[0]?.reason).toBe("no note n1 on this Captain");
    const banner = (await host.callRpc("notes", { captainId: other })) as { items: NoteItem[] };
    expect(banner.items.map((item) => item.id)).toEqual(["n1"]);
  });
});

describe("the banner's notes", () => {
  test("a dismissed note stays gone after the plugin reloads", async () => {
    const { host, captainId, as, ids } = await setup();
    await as(post("answer", "One"));
    await as(post("result", "Two"));

    await host.callRpc("dismissNote", { captainId, noteId: "n1" });
    expect(await ids()).toEqual(["n2"]);

    await host.reload();
    expect(await ids()).toEqual(["n2"]);
  });

  test("only the user's client dismisses or sees a note; another plugin is refused", async () => {
    const { host, captainId, as, ids } = await setup();
    await as(post("answer", "One"));
    const caller = { experimental_caller: { kind: "plugin", pluginId: "other" } } as never;
    await expect(
      host.harness.behavior.callRpc("dismissNote", { captainId, noteId: "n1" }, caller),
    ).rejects.toThrow("only the user can dismiss a note");
    await expect(
      host.harness.behavior.callRpc("seeNote", { captainId, noteId: "n1" }, caller),
    ).rejects.toThrow("only the user can see a note");
    expect(await ids()).toEqual(["n1"]);
  });

  test("answers expire 24h after posting or an hour after seen; blockers stay", async () => {
    const { host, captainId, as, ids } = await setup();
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

    host.setNow(seenAt + NOTE_SEEN_TTL_MS - 1);
    expect(await ids()).toEqual(["n1", "n2", "n3"]);
    host.setNow(seenAt + NOTE_SEEN_TTL_MS);
    expect(await ids()).toEqual(["n1", "n3"]);
    host.setNow(start + NOTE_TTL_MS);
    expect(await ids()).toEqual(["n3"]);
    host.setNow(start + 20 * NOTE_TTL_MS);
    expect(await ids()).toEqual(["n3"]);
  });

  test("an open blocker survives the 30-day prune; closed notes are pruned", async () => {
    const { host, captainId, as, ids } = await setup();
    await as(post("blocker", "Old blocker"));
    await as(post("answer", "Old answer"));
    await host.callRpc("dismissNote", { captainId, noteId: "n2" });
    host.setNow(host.now() + NOTE_KEEP_MS + 1);
    await as(post("result", "New result"));

    expect(await ids()).toEqual(["n1", "n3"]);
    const rows = host.bb.storage
      .database()
      .prepare<[], { id: string }>("SELECT id FROM notes ORDER BY id")
      .all()
      .map((row) => row.id);
    expect(rows).toEqual(["n1", "n3"]);
  });

  test("a blocker's post, update, dismiss and clear refresh the thread list's count", async () => {
    const { host, captainId, as } = await setup();
    const tags = () => host.rpcInvalidations().flat();
    const after = async (run: () => Promise<unknown>) => {
      const before = tags().length;
      await run();
      return tags().slice(before);
    };
    const needsYou = asksTag(captainId);

    expect(await after(() => as(post("answer", "Yes")))).toEqual([notesTag(captainId)]);
    expect(await after(() => host.callRpc("dismissNote", { captainId, noteId: "n1" }))).toEqual([
      notesTag(captainId),
    ]);
    expect(await after(() => as(post("blocker", "Dev Mac is offline")))).toContain(needsYou);
    expect(
      await after(() => as(post("blocker", "Dev Mac is offline", "--detail", "Rebooting."))),
    ).toContain(needsYou);
    expect(await after(() => host.callRpc("dismissNote", { captainId, noteId: "n2" }))).toContain(
      needsYou,
    );
    await as(post("blocker", "Tasks DB locked"));
    expect(await after(() => as(["post", "clear", "n3", "--json"]))).toContain(needsYou);
  });

  test("a blocker's sight is not recorded; it never expires", async () => {
    const { host, captainId, as, banner } = await setup();
    await as(post("blocker", "Dev Mac is offline"));
    const before = host.rpcInvalidations().length;
    const seen = (await host.callRpc("seeNote", { captainId, noteId: "n1" })) as {
      seenAt: number | null;
    };
    expect(seen.seenAt).toBeNull();
    expect(host.rpcInvalidations().length).toBe(before);
    expect((await banner())[0]?.seenAt).toBeNull();
  });

  test("open blockers count as Needs you on the thread list; answers and results do not", async () => {
    const { host, captainId, as } = await setup();
    await as(post("result", "Shipped"));
    await as(post("answer", "Yes"));
    expect(await host.callRpc("needsYou", { keys: [captainId] })).toEqual({ [captainId]: 0 });
    await as(post("blocker", "Dev Mac is offline"));
    expect(await host.callRpc("needsYou", { keys: [captainId] })).toEqual({ [captainId]: 1 });
  });

  test("on the Captain's idle a note links to the turn that posted it, in one timeline read", async () => {
    const { host, captainId, as, banner } = await setup();
    const postedAt = host.now();
    await as(post("answer", "Tasks reads use one index"));
    await as(post("result", "Shipped"));
    host.timelines.set(captainId, {
      rows: turnRows("turn_1", {
        status: "completed",
        startedAt: postedAt - 100,
        endedAt: postedAt + 60,
        seq: 5,
      }),
    });
    const before = host.timelineCalls.length;
    await host.harness.behavior.emitThreadEvent("thread.idle", {
      thread: { id: captainId, parentThreadId: null },
      lastAssistantText: "Answered in the banner.",
    } as never);

    expect(host.timelineCalls.length - before).toBe(1);
    const items = await banner();
    expect(items.map((item) => item.messageSeq)).toEqual([5, 5]);
    expect(items[0]?.captainProjectId).not.toBeNull();
  });

  test("a note whose turn was interrupted never links to a later turn's answer", async () => {
    const { host, captainId, as, banner } = await setup();
    const postedAt = host.now();
    await as(post("answer", "Tasks reads use one index"));
    host.timelines.set(captainId, {
      rows: [
        ...turnRows("turn_1", {
          status: "interrupted",
          startedAt: postedAt - 100,
          endedAt: postedAt + 30,
          seq: 5,
          text: "Posting the answer",
        }),
        ...turnRows("turn_2", {
          status: "completed",
          startedAt: postedAt + 1_000,
          endedAt: postedAt + 2_000,
          seq: 12,
          text: "Something else entirely.",
        }),
      ],
    });
    await host.harness.behavior.emitThreadEvent("thread.idle", {
      thread: { id: captainId, parentThreadId: null },
      lastAssistantText: "Something else entirely.",
    } as never);

    expect((await banner())[0]?.messageSeq).toBeNull();
    const stored = host.bb.storage
      .database()
      .prepare<[], { message_seq: number | null }>("SELECT message_seq FROM notes WHERE id = 'n1'")
      .get();
    expect(stored?.message_seq).toBe(MESSAGE_SEQ_NONE);
  });
});

describe("resolveNoteMessageFromTimeline", () => {
  const turn = (
    status: TimelineTurn["status"],
    startedAt: number,
    completedAt: number,
    seq: number | null,
    at = completedAt - 10,
  ): TimelineTurn => ({
    turnId: `t${startedAt}`,
    status,
    startedAt,
    completedAt,
    terminalMessage: seq === null ? null : { seq, createdAt: at, text: "Done." },
  });
  const empty = { rows: [] };
  const at100 = { postedAt: 100 };

  test("links the final message of the completed turn that was running at the post", () => {
    expect(resolveNoteMessageFromTimeline(empty, at100, [turn("completed", 50, 150, 9)])).toBe(9);
  });

  test("waits while that turn still runs, or while no turn has started since a post between turns", () => {
    expect(
      resolveNoteMessageFromTimeline(empty, at100, [turn("pending", 50, 90, null)]),
    ).toBeNull();
    expect(resolveNoteMessageFromTimeline(empty, at100, [turn("completed", 10, 50, 3)])).toBeNull();
    expect(resolveNoteMessageFromTimeline(empty, at100, [])).toBeNull();
  });

  test("an interrupted or failed turn means no link, even when a later turn completed", () => {
    for (const status of ["interrupted", "error"] as const) {
      const turns = [turn(status, 50, 150, 7), turn("completed", 200, 300, 12)];
      expect(resolveNoteMessageFromTimeline(empty, at100, turns)).toBe(MESSAGE_SEQ_NONE);
    }
  });

  test("a post between turns never links the next turn", () => {
    const turns = [turn("completed", 10, 50, 3), turn("completed", 200, 300, 12)];
    expect(resolveNoteMessageFromTimeline(empty, at100, turns)).toBe(MESSAGE_SEQ_NONE);
  });

  test("a turn with no message after the post means no link", () => {
    expect(resolveNoteMessageFromTimeline(empty, at100, [turn("completed", 50, 150, 9, 90)])).toBe(
      MESSAGE_SEQ_NONE,
    );
    expect(resolveNoteMessageFromTimeline(empty, at100, [turn("completed", 50, 150, null)])).toBe(
      MESSAGE_SEQ_NONE,
    );
  });
});
