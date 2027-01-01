import { describe, expect, test } from "vite-plus/test";
import { NOTE_SEEN_TTL_MS, NOTE_TTL_MS, type NoteItem } from "../core/queue.ts";
import { NOTE_KEEP_MS, resolveNoteMessageFromTimeline } from "./notes.ts";
import type { TimelineTurn } from "./ship-links.ts";
import { MESSAGE_SEQ_NONE } from "./store.ts";
import {
  captainSession,
  firstResult as res0,
  PLUGIN_CALLER,
  timelineTurnRows,
} from "../../test/test-host.ts";

const postArgs = (kind: string, text: string, ...extra: string[]) => [
  "post",
  text,
  "--kind",
  kind,
  ...extra,
  "--json",
];

async function setup() {
  const session = await captainSession({ tasks: ["BBP-12"] });
  const { host, captainId, as, rpc, invalidations } = session;
  const banner = async (id = captainId) =>
    (await rpc<{ items: NoteItem[] }>("notes", { captainId: id })).items;
  const ids = async (id = captainId) => (await banner(id)).map((item) => item.id);
  const post = (kind: string, text: string, ...extra: string[]) =>
    as(postArgs(kind, text, ...extra));
  const clear = (id = "n1") => as(["post", "clear", id, "--json"]);
  const dismiss = (id = "n1") => rpc("dismiss", { captainId, key: `note:${id}` });
  const see = (...noteIds: string[]) => rpc<{ seen: number }>("seeNote", { captainId, noteIds });
  const idle = (lastAssistantText: string) =>
    host.emitThread("thread.idle", { id: captainId, parentThreadId: null }, { lastAssistantText });
  const after = async (fn: () => Promise<unknown>) => {
    const before = invalidations().length;
    await fn();
    return invalidations().slice(before);
  };
  const db = () => host.bb.storage.database();
  return { ...session, banner, ids, post, clear, dismiss, see, idle, after, db };
}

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
  test("post clear takes a blocker down; a second clear says it is already gone", async () => {
    const { post, clear, banner } = await setup();
    await post("blocker", "Dev Mac is offline");
    expect(res0(await clear())).toMatchObject({ id: "n1", state: "cleared" });
    expect(await banner()).toEqual([]);
    expect(res0(await clear())).toMatchObject({ id: "n1", state: "already-gone" });
  });
});

describe("the banner's notes", () => {
  test("only the user's client dismisses or sees a note; another plugin is refused", async () => {
    const { host, captainId, post, ids } = await setup();
    await post("answer", "One");
    for (const [method, input, err] of [
      ["dismiss", { captainId, key: "note:n1" }, "only the user can dismiss a banner item"],
      ["seeNote", { captainId, noteIds: ["n1"] }, "only the user can see a note"],
    ] as const)
      await expect(host.callRpc(method, input, PLUGIN_CALLER)).rejects.toThrow(err);
    expect(await ids()).toEqual(["n1"]);
  });

  test("answers expire 24h after posting or an hour after seen; blockers stay", async () => {
    const { host, post, see, ids, banner } = await setup();
    const start = host.now();
    await post("answer", "Unseen answer");
    await post("result", "Seen result");
    await post("blocker", "Still blocked");

    const seenAt = start + 10_000;
    host.setNow(seenAt);
    await see("n2");
    // A second sight keeps the first.
    host.setNow(seenAt + 5_000);
    expect(await see("n2")).toEqual({ seen: 0 });
    expect((await banner()).find((item) => item.id === "n2")?.seenAt).toBe(seenAt);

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

  test("on the Captain's idle a note links to the turn that posted it, in one timeline read", async () => {
    const { host, captainId, post, idle, banner } = await setup();
    const now = host.now();
    await post("answer", "Tasks reads use one index");
    await post("result", "Shipped");
    host.timelines.set(captainId, {
      rows: timelineTurnRows("turn_1", 5, now - 100, now + 60, "Answered in the banner."),
    });
    const before = host.sdkCalls("threads.timeline").length;
    await idle("Answered in the banner.");

    expect(host.sdkCalls("threads.timeline").length - before).toBe(1);
    const items = await banner();
    expect(items.map((item) => item.messageSeq)).toEqual([5, 5]);
    expect(items[0]?.captainProjectId).not.toBeNull();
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
