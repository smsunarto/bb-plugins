import { describe, expect, test } from "vitest";
import { NOTE_SEEN_TTL_MS, NOTE_TTL_MS, type NoteItem } from "../contract/queue.ts";
import { asksTag, notesTag } from "../contract/rpc.ts";
import { DRIVE_FILE_MAX_BYTES } from "./drive.ts";
import { NOTE_KEEP_MS, resolveNoteMessageFromTimeline } from "./notes.ts";
import type { TimelineTurn } from "./ship-links.ts";
import { MESSAGE_SEQ_NONE } from "./store.ts";
import { captainSession, newCaptain, parseCliJson as json } from "../../test/test-host.ts";

const postArgs = (kind: string, text: string, ...extra: string[]) => [
  "post",
  text,
  "--kind",
  kind,
  ...extra,
  "--json",
];
const res0 = (r: { stdout: string }) => json(r.stdout).results[0];
const err0 = (r: { stdout: string }) => json(r.stdout).blockers[0]?.reason;

async function setup() {
  const session = await captainSession();
  const { host, captainId, as, rpc, invalidations } = session;
  const banner = async (id = captainId) =>
    (await rpc<{ items: NoteItem[] }>("notes", { captainId: id })).items;
  const ids = async (id = captainId) => (await banner(id)).map((item) => item.id);
  const post = (kind: string, text: string, ...extra: string[]) =>
    as(postArgs(kind, text, ...extra));
  const clear = (id = "n1") => as(["post", "clear", id, "--json"]);
  const dismiss = (id = "n1") => rpc("dismiss", { captainId, key: `note:${id}` });
  const see = (noteId = "n1") => rpc<{ seenAt: number | null }>("seeNote", { captainId, noteId });
  const idle = (lastAssistantText: string) =>
    host.harness.behavior.emitThreadEvent("thread.idle", {
      thread: { id: captainId, parentThreadId: null },
      lastAssistantText,
    } as never);
  const after = async (fn: () => Promise<unknown>) => {
    const before = invalidations().length;
    await fn();
    return invalidations().slice(before);
  };
  const db = () => host.bb.storage.database();
  return { ...session, banner, ids, post, clear, dismiss, see, idle, after, db };
}

/** A top-level turn row and its final assistant message, as `threads.timeline` serves them. */
const turnRows = (
  turnId: string,
  status: "completed" | "interrupted" | "error",
  startedAt: number,
  endedAt: number,
  seq: number,
  text = "Answered in the banner.",
) => [
  {
    id: `root:${turnId}:turn`,
    kind: "turn",
    turnId,
    sourceSeqStart: seq - 3,
    sourceSeqEnd: seq - 1,
    startedAt,
    createdAt: endedAt,
    status,
    summaryCount: 1,
    completedAt: status === "completed" ? endedAt : null,
    children: null,
  },
  {
    id: `root:msg_${seq}`,
    kind: "conversation",
    role: "assistant",
    turnId,
    messageSeq: seq,
    sourceSeqStart: seq,
    sourceSeqEnd: seq,
    startedAt: endedAt - 15,
    createdAt: endedAt - 10,
    text,
  },
];

const t = (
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

describe("bb captain post", () => {
  test("posts one answer, one result and one blocker, with no --option and no --task", async () => {
    const { post, banner } = await setup();
    const answer = await post("answer", "Tasks reads use one index", "--detail", "**Why**: …");
    const result = await post("result", "The share button shipped", "--task", "bbp-12");
    const blocker = await post("blocker", "Dev Mac is offline");

    for (const run of [answer, result, blocker]) expect(run.exitCode, run.stdout).toBe(0);
    expect(res0(answer)).toMatchObject({ id: "n1", state: "posted" });
    expect(res0(result)).toMatchObject({ id: "n2", kind: "result", task: "BBP-12" });
    expect(res0(blocker)).toMatchObject({ id: "n3", kind: "blocker", expiresAt: null });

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
    const { post, ids } = await setup();
    await post("answer", "Same line");
    expect(res0(await post("answer", "Same line"))).toMatchObject({ id: "n1", state: "exists" });
    expect(await ids()).toEqual(["n1"]);

    for (const [res, expected] of [
      [await post("result", "x".repeat(81)), "1 to 80 characters"],
      [await post("result", "Shipped", "--task", "not a key"), "is not a task key"],
    ] as const) {
      expect(res.exitCode).not.toBe(0);
      expect(err0(res)).toContain(expected);
    }
  });

  test.each([
    ["after the note expired", "expired"],
    ["an hour after the user saw the note", "seen"],
    ["after a dismiss", "dismissed"],
  ] as const)("the same line %s posts a new note with the new detail", async (_label, mode) => {
    const { host, post, banner, see, dismiss } = await setup();
    await post("result", "Nightly sweep done", "--detail", "Monday");
    if (mode === "expired") {
      host.setNow(host.now() + NOTE_TTL_MS);
      expect(await banner()).toEqual([]);
    } else if (mode === "seen") {
      await see("n1");
      host.setNow(host.now() + NOTE_SEEN_TTL_MS);
    } else {
      await dismiss("n1");
    }
    const again = await post("result", "Nightly sweep done", "--detail", "Tuesday");
    expect(res0(again)).toMatchObject({ id: "n2", state: "posted" });
    expect((await banner()).map((item) => [item.id, item.detail])).toEqual([["n2", "Tuesday"]]);
  });

  test("an open blocker posted again with new detail keeps its id and takes the detail", async () => {
    const { post, banner } = await setup();
    await post("blocker", "Dev Mac is offline", "--detail", "Since 09:00.");
    const detail = "Since 09:00; rebooting.";
    const again = await post("blocker", "Dev Mac is offline", "--detail", detail);
    expect(res0(again)).toMatchObject({ id: "n1", state: "updated", detail });
    expect((await banner()).map((i) => [i.id, i.detail])).toEqual([["n1", detail]]);
  });

  test("a detail over the file cap is refused, for post and for ask", async () => {
    const { as, post } = await setup();
    const big = "x".repeat(DRIVE_FILE_MAX_BYTES + 1);
    const over = `over ${DRIVE_FILE_MAX_BYTES} bytes`;
    const posted = await post("answer", "Too long", "--detail", big);
    expect(posted.exitCode).not.toBe(0);
    expect(err0(posted)).toContain(over);
    const askCmd = [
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
    ];
    const asked = await as(askCmd);
    expect(asked.exitCode).not.toBe(0);
    expect(json(asked.stdout).blockers.map((b) => b.reason)).toContainEqual(
      expect.stringContaining(over),
    );
  });

  test("post clear takes a blocker down; a second clear says it is already gone", async () => {
    const { post, clear, banner } = await setup();
    await post("blocker", "Dev Mac is offline");
    expect(res0(await clear())).toMatchObject({ id: "n1", state: "cleared" });
    expect(await banner()).toEqual([]);
    expect(res0(await clear())).toMatchObject({ id: "n1", state: "already-gone" });
  });

  test("post clear refuses another Captain's note", async () => {
    const { host, clear, ids } = await setup();
    const other = await newCaptain(host, ["--name", "Other", "--repo", "bb-plugins"]);
    await host.runCli(postArgs("blocker", "Other's blocker"), { threadId: other });
    const refused = await clear();
    expect(refused.exitCode).not.toBe(0);
    expect(err0(refused)).toBe("no note n1 on this Captain");
    expect(await ids(other)).toEqual(["n1"]);
  });
});

describe("the banner's notes", () => {
  test("a dismissed note stays gone after the plugin reloads", async () => {
    const { host, post, dismiss, ids } = await setup();
    await post("answer", "One");
    await post("result", "Two");
    await dismiss("n1");
    expect(await ids()).toEqual(["n2"]);
    await host.reload();
    expect(await ids()).toEqual(["n2"]);
  });

  test("only the user's client dismisses or sees a note; another plugin is refused", async () => {
    const { host, captainId, post, ids } = await setup();
    await post("answer", "One");
    const caller = { experimental_caller: { kind: "plugin", pluginId: "other" } } as never;
    for (const [method, input, err] of [
      ["dismiss", { captainId, key: "note:n1" }, "only the user can dismiss a banner item"],
      ["seeNote", { captainId, noteId: "n1" }, "only the user can see a note"],
    ] as const)
      await expect(host.harness.behavior.callRpc(method, input, caller)).rejects.toThrow(err);
    expect(await ids()).toEqual(["n1"]);
  });

  test("answers expire 24h after posting or an hour after seen; blockers stay", async () => {
    const { host, post, see, ids } = await setup();
    const start = host.now();
    await post("answer", "Unseen answer");
    await post("result", "Seen result");
    await post("blocker", "Still blocked");

    const seenAt = start + 10_000;
    host.setNow(seenAt);
    await see("n2");
    // A second sight keeps the first.
    host.setNow(seenAt + 5_000);
    expect((await see("n2")).seenAt).toBe(seenAt);

    for (const [at, expected] of [
      [seenAt + NOTE_SEEN_TTL_MS - 1, ["n1", "n2", "n3"]],
      [seenAt + NOTE_SEEN_TTL_MS, ["n1", "n3"]],
      [start + NOTE_TTL_MS, ["n3"]],
      [start + 20 * NOTE_TTL_MS, ["n3"]],
    ] as const) {
      host.setNow(at);
      expect(await ids()).toEqual(expected);
    }
  });

  test("an open blocker survives the 30-day prune; closed notes are pruned", async () => {
    const { host, post, dismiss, ids, db } = await setup();
    await post("blocker", "Old blocker");
    await post("answer", "Old answer");
    await dismiss("n2");
    host.setNow(host.now() + NOTE_KEEP_MS + 1);
    await post("result", "New result");

    expect(await ids()).toEqual(["n1", "n3"]);
    const rows = db().prepare<[], { id: string }>("SELECT id FROM notes ORDER BY id").all();
    expect(rows.map((row) => row.id)).toEqual(["n1", "n3"]);
  });

  test("a blocker's post, update, dismiss and clear refresh the thread list's count", async () => {
    const { captainId, post, clear, dismiss, after } = await setup();
    const needsYou = asksTag(captainId);

    expect(await after(() => post("answer", "Yes"))).toEqual([notesTag(captainId)]);
    expect(await after(() => dismiss("n1"))).toEqual([notesTag(captainId)]);
    expect(await after(() => post("blocker", "Dev Mac is offline"))).toContain(needsYou);
    expect(
      await after(() => post("blocker", "Dev Mac is offline", "--detail", "Rebooting.")),
    ).toContain(needsYou);
    expect(await after(() => dismiss("n2"))).toContain(needsYou);
    await post("blocker", "Tasks DB locked");
    expect(await after(() => clear("n3"))).toContain(needsYou);
  });

  test("a blocker's sight is not recorded; it never expires", async () => {
    const { post, see, banner, after } = await setup();
    await post("blocker", "Dev Mac is offline");
    expect(await after(async () => expect((await see("n1")).seenAt).toBeNull())).toEqual([]);
    expect((await banner())[0]?.seenAt).toBeNull();
  });

  test("open blockers count as Needs you on the thread list; answers and results do not", async () => {
    const { captainId, rpc, post } = await setup();
    await post("result", "Shipped");
    await post("answer", "Yes");
    expect(await rpc("needsYou", { keys: [captainId] })).toEqual({ [captainId]: 0 });
    await post("blocker", "Dev Mac is offline");
    expect(await rpc("needsYou", { keys: [captainId] })).toEqual({ [captainId]: 1 });
  });

  test("on the Captain's idle a note links to the turn that posted it, in one timeline read", async () => {
    const { host, captainId, post, idle, banner } = await setup();
    const now = host.now();
    await post("answer", "Tasks reads use one index");
    await post("result", "Shipped");
    host.timelines.set(captainId, {
      rows: turnRows("turn_1", "completed", now - 100, now + 60, 5),
    });
    const before = host.sdkCalls("threads.timeline").length;
    await idle("Answered in the banner.");

    expect(host.sdkCalls("threads.timeline").length - before).toBe(1);
    const items = await banner();
    expect(items.map((item) => item.messageSeq)).toEqual([5, 5]);
    expect(items[0]?.captainProjectId).not.toBeNull();
  });

  test("a note whose turn was interrupted never links to a later turn's answer", async () => {
    const { host, captainId, post, idle, banner, db } = await setup();
    const now = host.now();
    await post("answer", "Tasks reads use one index");
    host.timelines.set(captainId, {
      rows: [
        ...turnRows("turn_1", "interrupted", now - 100, now + 30, 5, "Posting the answer"),
        ...turnRows(
          "turn_2",
          "completed",
          now + 1_000,
          now + 2_000,
          12,
          "Something else entirely.",
        ),
      ],
    });
    await idle("Something else entirely.");

    expect((await banner())[0]?.messageSeq).toBeNull();
    const seq = db()
      .prepare<[], { message_seq: number | null }>("SELECT message_seq FROM notes WHERE id = 'n1'")
      .get();
    expect(seq?.message_seq).toBe(MESSAGE_SEQ_NONE);
  });
});

describe("resolveNoteMessageFromTimeline", () => {
  test.each<[string, TimelineTurn[][], number | null]>([
    [
      "links the final message of the completed turn that was running at the post",
      [[t("completed", 50, 150, 9)]],
      9,
    ],
    [
      "waits while that turn still runs, or while no turn has started since a post between turns",
      [[t("pending", 50, 90, null)], [t("completed", 10, 50, 3)], []],
      null,
    ],
    [
      "an interrupted or failed turn means no link, even when a later turn completed",
      [
        [t("interrupted", 50, 150, 7), t("completed", 200, 300, 12)],
        [t("error", 50, 150, 7), t("completed", 200, 300, 12)],
      ],
      MESSAGE_SEQ_NONE,
    ],
    [
      "a post between turns never links the next turn",
      [[t("completed", 10, 50, 3), t("completed", 200, 300, 12)]],
      MESSAGE_SEQ_NONE,
    ],
    [
      "a turn with no message after the post means no link",
      [[t("completed", 50, 150, 9, 90)], [t("completed", 50, 150, null)]],
      MESSAGE_SEQ_NONE,
    ],
  ])("%s", (_name, batches, expected) => {
    for (const turns of batches)
      expect(resolveNoteMessageFromTimeline({ rows: [] }, { postedAt: 100 }, turns)).toBe(expected);
  });
});
