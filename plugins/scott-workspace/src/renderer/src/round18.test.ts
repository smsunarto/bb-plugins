// BBP-250 round 18: Redo restores from the copies the server kept of what the Undo wrote over, so the reviewer's
// wrong-target sequence (one Undo overwrites another task's confirmed title, its notes over the 64 KiB receipt cap)
// loses nothing to a lost reply, an offline Redo, a reload or a peer edit. Any new edit clears Redo: an action, typing
// in the task page, or an action taken while an Undo is out.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Client } from "./data";
import type { MenuSpec } from "./store";
import { pause, resetServer, server, settle, storedTexts, window } from "./testing/windows";

const make = (title: string, notes = "") => ({
  title,
  notes,
  status: "todo" as const,
  priority: 0,
  tags: [],
  length: 60,
  link: "",
});
const TYPED = "Only copy of typed B title";
const REFUSED = "Changed since; the replaced version is in Recently removed";

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

type Tab = Awaited<ReturnType<typeof window>>;
const clientOf = (w: Tab): Client => (w as unknown as { client(): Client }).client();
const title = (id: string) => server().docs.get<{ title: string }>("tasks", id)?.title;

/** A and B; B's notes (76 KB) put any reply holding B over the 64 KiB cap on kept replies, unless `small`. */
async function setup(small = false) {
  const ws = resetServer();
  const a = ws.run({ kind: "createTask", task: make("A") }).taskId!;
  const b = ws.run({
    kind: "createTask",
    task: make("B", small ? "short" : "Long project notes. ".repeat(3800)),
  }).taskId!;
  return { ws, a, b, w: await window("A") };
}

/**
 * The reviewer's wrong-target Undo: renames of A queued behind a held reply, B renamed between them, so the Undo after
 * them takes B's typed title, its only copy, back to "B". `lose` drops that Undo's reply after it lands.
 */
async function wrongTargetUndo(w: Tab, a: string, b: string, lose = false) {
  const c = clientOf(w);
  w.data.connect({
    ...c,
    restore: async (entries, wid) => {
      const r = await c.restore(entries, wid);
      if (lose) throw Object.assign(new Error("unanswered"), { code: "transport_error" });
      return r;
    },
  });
  await settle();
  w.mode = "holdReply";
  w.actions.renameTitle(a, "First", w.seen(a, "title"));
  await settle();
  w.mode = "online";
  w.actions.renameTitle(b, TYPED, w.seen(b, "title"));
  await pause();
  await w.sync();
  for (const v of ["Second", "First"]) {
    w.actions.renameTitle(a, v, w.saver.shownOf(a, "title", "rename"));
    await settle();
  }
  await w.release();
  await pause();
  await w.sync();
  await w.data.undo();
  await w.sync();
  expect(title(b)).toBe("B");
  expect(storedTexts()).not.toContain(TYPED);
}

/** Restores B's replaced version from Recently removed, as a page that holds no Redo does. */
async function restoreFromList(w: Tab, b: string) {
  const { items } = await w.data.trashPage("");
  const row = items.find((x) => x.id === b && x.kind === "replaced" && x.name === TYPED)!;
  expect(await w.data.untrash([{ table: "tasks", id: b, seq: row.seq }])).toBe(true);
  await w.sync();
  expect(title(b)).toBe(TYPED);
}

it("round 18, 1: the Undo's reply is lost (its receipt too big to keep): one Redo puts B back", async () => {
  const { ws, a, b, w } = await setup();
  await wrongTargetUndo(w, a, b, true);
  const undo = ws.docs.db
    .prepare("SELECT result IS NULL AS gone FROM writes ORDER BY rev DESC LIMIT 1")
    .get() as { gone: number };
  // Its reply was small; the cap applies to it as to any (server round18.test.ts nulls one). Redo reads neither.
  expect(undo.gone).toBe(0);
  ws.docs.db.prepare("UPDATE writes SET result = NULL").run();
  expect(await w.data.redo()).toBe(true);
  await w.sync();
  expect(title(b)).toBe(TYPED);
});

it("round 18, 2: a Redo that fails offline stays, and the next one puts B back", async () => {
  const { a, b, w } = await setup();
  await wrongTargetUndo(w, a, b);
  w.mode = "offline";
  expect(await w.data.redo()).toBe(false);
  await w.reconnect();
  await w.sync();
  expect(await w.data.redo()).toBe(true);
  await w.sync();
  expect(title(b)).toBe(TYPED);
});

for (const small of [true, false])
  it(`round 18, 2: a Redo whose reply is lost (${small ? "kept" : "over the cap"}) loses nothing when pressed again`, async () => {
    const { ws, a, b, w } = await setup(small);
    await wrongTargetUndo(w, a, b);
    const c = clientOf(w);
    let lose = true;
    w.data.connect({
      ...c,
      redo: async (of, wid) => {
        const r = await c.redo(of, wid);
        if (lose) throw Object.assign(new Error("unanswered"), { code: "transport_error" });
        return r;
      },
    });
    await settle();
    expect(await w.data.redo()).toBe(false);
    lose = false;
    // Sent again under its id: a kept reply answers with what it did, once, and Undo takes it back.
    expect(await w.data.redo()).toBe(small);
    await w.sync();
    expect(title(b)).toBe(TYPED);
    if (small) {
      expect(await w.data.undo()).toBe(true);
      await w.sync();
      expect(title(b)).toBe("B");
      return;
    }
    // A reply too big to keep can't say what it did, so there's no Undo of it; what it wrote over is listed.
    expect(w.said().at(-1)).toContain("no longer known");
    const replaced = ws.docs.searchTrash({ limit: 20 }).items.filter((x) => x.id === b);
    expect(replaced.map((x) => [x.kind, x.name])).toContainEqual(["replaced", "B"]);
  });

it("round 18, 1: after a reload, Recently removed puts B's replaced title back", async () => {
  const { a, b, w } = await setup();
  await wrongTargetUndo(w, a, b);
  w.close();
  const fresh = await window("reopened");
  expect(await fresh.data.redo()).toBe(false);
  expect(fresh.said().at(-1)).toBe("Nothing to redo");
  await restoreFromList(fresh, b);
});

it("round 18, 2: a peer's edit refuses Redo, which says where B's title is; Restore keeps the peer's version too", async () => {
  const { ws, a, b, w } = await setup();
  await wrongTargetUndo(w, a, b);
  // Another window's edit, made on the server (a second window here would own the store this test reads).
  ws.run({ kind: "setPriority", ids: [b], priority: 3 });
  await w.sync();
  expect(await w.data.redo()).toBe(false);
  expect(w.said().at(-1)).toBe(REFUSED);
  // Its toast offers Show, which opens the list it names, however short the message is cut on a phone.
  const show = w.toasts.findLast((x) => x[0] === REFUSED)?.[3] as { label: string; run(): void };
  expect(show.label).toBe("Show");
  show.run();
  await settle();
  const top = (await import("./store")).getUI().layers.at(-1) as { spec?: MenuSpec } | undefined;
  expect(top?.spec?.placeholder).toBe("Search removed and replaced…");
  await restoreFromList(w, b);
  const peers = ws.docs
    .searchTrash({ limit: 50 })
    .items.filter((x) => x.kind === "replaced" && x.id === b)
    .map((x) => ws.docs.copy(x.seq)!.fields.priority);
  expect(peers).toContain(3);
});

it("round 18, follow-up: typing in the task page clears Redo; B's title stays in Recently removed", async () => {
  const { a, b, w } = await setup();
  await wrongTargetUndo(w, a, b);
  w.type(a, "notes", "newer notes");
  await pause();
  await w.sync();
  expect(await w.data.redo()).toBe(false);
  expect(w.said().at(-1)).toBe("Nothing to redo");
  await restoreFromList(w, b);
});

it("round 18, follow-up: an action taken while the Undo is out clears Redo", async () => {
  const { ws, a, b, w } = await setup();
  w.actions.renameTitle(b, TYPED, w.seen(b, "title"));
  await pause();
  await w.sync();
  w.mode = "holdReply";
  const undo = w.data.undo();
  await settle();
  w.mode = "online";
  await w.data.act({ kind: "setPriority", ids: [a], priority: 3 });
  await settle();
  await w.release();
  expect(await undo).toBe(true);
  await settle();
  expect(await w.data.redo()).toBe(false);
  expect(w.said().at(-1)).toBe("Nothing to redo");
  expect(ws.docs.get<{ priority: number }>("tasks", a)?.priority).toBe(3);
});

it("round 18: Undo a rename and then the create, and two Redos bring the task back renamed", async () => {
  const ws = resetServer();
  const w = await window("A");
  const id = (await w.data.act({ kind: "createTask", task: make("Made") }))!.taskId!;
  await settle();
  w.actions.renameTitle(id, "Renamed", w.seen(id, "title"));
  await pause();
  await w.sync();
  expect(await w.data.undo()).toBe(true);
  await settle();
  expect(await w.data.undo()).toBe(true);
  await settle();
  expect(ws.docs.get("tasks", id)).toBeNull();
  expect(await w.data.redo()).toBe(true);
  await w.sync();
  expect(await w.data.redo()).toBe(true);
  await w.sync();
  expect(title(id)).toBe("Renamed");
});

it("round 18, follow-up: the Undone toast's Redo after typing cleared it says there's nothing to redo", async () => {
  const { a, b, w } = await setup(true);
  await wrongTargetUndo(w, a, b);
  const redoButton = w.toasts.findLast((x) => x[0] === "Undone")?.[3] as { run(): void };
  w.type(a, "notes", "newer notes");
  await pause();
  redoButton.run();
  await settle();
  expect(w.said().at(-1)).toBe("Nothing to redo");
  expect(title(b)).toBe("B");
});
