// Several windows (tabs of one browser) editing one task's title and description against the real store: each window
// runs its own data.ts and saver (testing/windows.ts), they share localStorage and Web Locks, and every save goes
// through the RPC contract. Covers the round-3 review repros and a seeded property test over the save paths: no typed
// text is lost, and no save replaces text its window neither showed nor saved. BBP-250's repros: twoTabs.test.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { workspaceRpcContract } from "../../server/contract";
import {
  pause,
  resetServer,
  serverText as textOf,
  settle,
  storedTexts,
  watch,
  window,
  type Field,
  type Text,
  Win,
} from "./testing/windows";

let task: string;
/** Every write the server accepted for the task's title or description: who wrote it and what it replaced. */
let accepted: { win: string; field: Field; was: string; now: string; step: number }[];
/** The property test's current step, stamped on each accepted write. */
let now = 0;
const serverText = (): Text => textOf(task);

beforeEach(() => {
  vi.useFakeTimers();
  accepted = [];
  task = resetServer().run({
    kind: "createTask",
    task: {
      title: "Base",
      status: "todo",
      priority: 0,
      tags: [],
      length: 60,
      notes: "base",
      link: "",
    },
  }).taskId!;
  const log = (w: Win, field: Field, was: string, value: string) =>
    accepted.push({ win: w.name, field, was, now: value, step: now });
  watch.apply = (w, field, was, value) => {
    log(w, field, was, value);
    applyHook?.(w, field, was, value);
  };
});
afterEach(() => void vi.useRealTimers());
/** The property test's own hook on each accepted write. */
let applyHook: ((w: Win, field: Field, was: string, now: string) => void) | undefined;

describe("round 3, finding 1: a peer's save doesn't erase another tab's draft", () => {
  it.each(["title", "notes"] as const)(
    "offline tab A's %s survives B's save, closing A and reopening it, and then asks",
    async (field) => {
      const a = await window("A"),
        b = await window("B");
      a.mode = "offline";
      a.type(task, field, "from A");
      await pause();
      expect(a.saver.draftOf(task, field)?.failed).toBeTruthy();
      b.type(task, field, "from B");
      await pause();
      expect(serverText()[field]).toBe("from B");
      await b.reconnect(); // B's reconnect resumes only B's drafts
      await settle();
      expect(storedTexts()).toContain("from A");
      a.close();
      const again = await window("A again");
      expect(again.saver.draftOf(task, field)).toMatchObject({ notes: "from A", conflict: true });
      expect(serverText()[field]).toBe("from B");
    },
  );

  it("keeps a description already waiting for Keep mine through closing and reopening", async () => {
    const a = await window("A"),
      b = await window("B");
    const seen = a.seen(task, "notes"); // A's editor opens on "base"
    b.type(task, "notes", "from B");
    await pause();
    a.type(task, "notes", "from A", seen); // A's editor still showed "base"
    await pause();
    expect(a.saver.draftOf(task, "notes")?.conflict).toBe(true);
    a.close();
    const again = await window("A again");
    expect(again.saver.draftOf(task, "notes")).toMatchObject({ notes: "from A", conflict: true });
    await again.saver.keepMine(task, "notes");
    await settle();
    expect(serverText().notes).toBe("from A");
  });

  it("leaves a live tab's drafts alone", async () => {
    const a = await window("A"),
      b = await window("B");
    a.mode = "offline";
    a.type(task, "title", "from A");
    await pause();
    await b.reconnect();
    await settle();
    expect(b.saver.draftOf(task, "title")).toBeUndefined();
    expect(a.saver.draftOf(task, "title")?.notes).toBe("from A");
  });
});

describe("adoption: only the tab that opens takes drafts left behind", () => {
  it("a live tab doesn't take a closed tab's draft, so reopening gets it back", async () => {
    const a = await window("A"),
      b = await window("B");
    await b.reconnect(); // B has been running a while
    await settle();
    a.mode = "offline";
    a.type(task, "title", "from A");
    await pause();
    a.close();
    await b.reconnect(); // B comes back to the front and reads again
    await pause();
    expect(b.saver.draftOf(task, "title")).toBeUndefined();
    expect(serverText().title).toBe("Base");
    b.type(task, "title", "Base, typed in B");
    await pause();
    const again = await window("A again");
    expect(again.saver.draftOf(task, "title")).toMatchObject({ notes: "from A", conflict: true });
  });

  it("typing in a field that didn't show the draft sets the draft aside instead of replacing it", async () => {
    const a = await window("A");
    a.mode = "offline";
    a.type(task, "notes", "from A");
    await pause();
    a.close();
    // A' opens still offline and takes A's draft while its focused editor still shows "base".
    const again = new Win("A again");
    again.mode = "offline";
    await again.open();
    expect(again.saver.draftOf(task, "notes")?.notes).toBe("from A");
    again.type(task, "notes", "base!", again.seenTask(task, "notes"));
    expect(again.saver.draftOf(task, "notes")?.notes).toBe("base!");
    expect(storedTexts()).toEqual(expect.arrayContaining(["from A", "base!"]));
    await pause();
    // The next page to open takes the set-aside text and saves it; A' then asks about its own.
    await window("later");
    expect(serverText().notes).toBe("from A");
    await again.reconnect();
    await settle();
    expect(again.saver.draftOf(task, "notes")).toMatchObject({ notes: "base!", conflict: true });
  });

  it("without Web Locks, tabs copy each other's drafts, ask about them, and never delete one they didn't settle", async () => {
    const a = await window("A", false);
    a.mode = "offline";
    a.type(task, "title", "from A");
    await pause();
    const b = await window("B", false);
    await pause();
    // B copied A's draft and asks about it rather than sending it; B's person picks theirs. A's own draft stays.
    expect(b.saver.draftOf(task, "title")).toMatchObject({ notes: "from A", conflict: true });
    expect(serverText().title).toBe("Base");
    b.saver.discard(task, "title");
    expect(storedTexts()).toContain("from A");
    a.close();
    const again = await window("A again", false);
    await pause();
    expect(again.saver.draftOf(task, "title")).toMatchObject({ notes: "from A", conflict: true });
    await again.saver.keepMine(task, "title");
    await pause();
    expect(serverText().title).toBe("from A");
  });
});

describe("round 3, finding 2: undo never removes a task with unsaved text", () => {
  it("refuses before applying, and an optimistic removal doesn't drop the draft", async () => {
    const a = await window("A");
    const made = await a.data.act({
      kind: "createTask",
      task: {
        title: "Made",
        status: "todo",
        priority: 0,
        tags: [],
        length: 60,
        notes: "",
        link: "",
      },
    });
    const id = made!.taskId!;
    a.mode = "offline";
    a.type(id, "notes", "unsaved notes");
    await pause();
    expect(a.saver.draftOf(id, "notes")?.failed).toBeTruthy();
    expect(await a.data.undo()).toBe(false);
    expect(a.said().some((m) => /isn't saved/.test(m))).toBe(true);
    expect(a.view(id)).toBeDefined();
    // A delete shown before the server answers doesn't drop the draft either, when the editor flushes on unmount.
    a.mode = "holdRequest";
    const deleting = a.data.act({ kind: "deleteTask", id });
    a.saver.flush(id, "notes");
    await settle();
    expect(a.view(id)).toBeUndefined();
    expect(a.saver.draftOf(id, "notes")?.notes).toBe("unsaved notes");
    expect(storedTexts()).toContain("unsaved notes");
    void deleting;
  });
});

describe("round 3, finding 3: a queued save can't overwrite a revert made meanwhile", () => {
  it("bases the next save on the acknowledged text only", async () => {
    const a = await window("A"),
      b = await window("B");
    a.mode = "holdReply";
    const first = a.type(task, "title", "First");
    await pause(); // First lands on the server; the reply waits
    expect(serverText().title).toBe("First");
    a.type(task, "title", "Second", first);
    await b.sync();
    b.type(task, "title", "Base"); // B reverts First to Base
    await pause();
    expect(serverText().title).toBe("Base");
    a.mode = "online";
    await a.release();
    await pause();
    expect(serverText().title).toBe("Base");
    expect(a.saver.draftOf(task, "title")).toMatchObject({ notes: "Second", conflict: true });
  });
});

describe("round 3, finding 4: renames from the list compare against what they showed", () => {
  it("keeps a rename typed over a title another window just saved, and opens the task to ask", async () => {
    const a = await window("A"),
      b = await window("B");
    const shown = a.saver.shownOf(task, "title", "rename"); // the Rename field opens with "Base"
    b.type(task, "title", "Saved in B");
    await pause();
    const ask = vi.fn();
    a.saver.save(task, "title", "Renamed in A", shown, { conflict: ask });
    await settle();
    expect(serverText().title).toBe("Saved in B");
    expect(ask).toHaveBeenCalled();
    expect(a.saver.draftOf(task, "title")).toMatchObject({ notes: "Renamed in A", conflict: true });
  });

  it("refuses at the contract any title or description save that doesn't name what it replaces", () => {
    const run = workspaceRpcContract.run.input["~standard"];
    const batch = workspaceRpcContract.batch.input["~standard"];
    for (const patch of [{ title: "x" }, { notes: "x" }])
      expect(run.validate({ op: { kind: "updateTask", id: task, patch } })).toHaveProperty(
        "issues",
      );
    expect(
      batch.validate({
        ops: [{ kind: "updateTask", id: task, patch: { title: "x" }, from: { title: ["Base"] } }],
      }),
    ).toHaveProperty("issues");
  });
});

/** A small seeded generator, so a failing run can be replayed from the printed seed. */
function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe("property: every save path, any interleaving of two or three tabs", () => {
  const seeds = Array.from({ length: 80 }, (_, i) => 1000 + i * 7919);
  it.each(seeds)("seed %i: no typed text lost, no save over unseen text", async (seed) => {
    const r = rng(seed);
    const pick = <T>(xs: readonly T[]): T => xs[Math.floor(r() * xs.length)]!;
    const wins: Win[] = [await window("W0"), await window("W1")];
    // The oracle tracks what each tab lineage (a tab and its reopenings) did, independently of the saver's state.
    const lineage = new Map<Win, string>(wins.map((w) => [w, w.name]));
    /** Per lineage and field: the last text typed and not given up (Use theirs), and the step it was typed at. */
    const intent = new Map<string, { text: string; step: number }>();
    /**
     * Per lineage and field, what a save of its text may replace: what the field showed when typing began, texts it
     * sent since, and what it read before Keep mine. Once a save is acknowledged, only that text.
     */
    const base = new Map<string, Set<string>>();
    /** Which lineages typed each text. */
    const typedBy = new Map<string, Set<string>>();
    const add = (k: string, v: string) => {
      if (!base.has(k)) base.set(k, new Set());
      base.get(k)!.add(v);
    };
    const owners = (text: string) => [...(typedBy.get(text) ?? [])];
    const blind: string[] = [];
    // Sends and replies belong to the sending tab's lineage. A tab may also send a text another lineage typed (it took
    // over that tab's draft), so a write may replace whatever the sender's or the typist's lineage could.
    watch.send = (w, field, value) => add(`${lineage.get(w)}:${field}`, value);
    watch.ack = (w, field, value) => base.set(`${lineage.get(w)}:${field}`, new Set([value]));
    applyHook = (w, field, was, now) => {
      if (was === now) return;
      const who = [lineage.get(w)!, ...owners(now)];
      if (!who.some((L) => base.get(`${L}:${field}`)?.has(was)))
        blind.push(`${w.name}: "${now}" replaced unseen ${field} "${was}"`);
    };
    /** The server's text after each step, so a text that was already there when typed counts as kept. */
    const history: { step: number; text: Text }[] = [];
    let n = 0;
    const log: string[] = [];
    for (let step = 0; step < 40; step++) {
      now = step;
      const w = pick(wins.filter((x) => !x.closed));
      const field = pick(["title", "notes"] as const);
      const action = pick([
        "type",
        "type",
        "type",
        "rename",
        "pause",
        "pause",
        "offline",
        "hold",
        "hold",
        "release",
        "release",
        "reconnect",
        "reopen",
        "revert",
        "revert",
        "keepMine",
        "useTheirs",
        "open",
        "race",
      ] as const);
      log.push(`${w.name} ${action} ${field}`);
      const L = lineage.get(w)!;
      if (action === "type" || action === "rename" || action === "revert") {
        const seen = w.saver.shownOf(task, field, action === "rename" ? "rename" : "page"),
          shown = seen.text;
        const text =
          action === "revert"
            ? pick(["Base", "base", ...accepted.map((a) => a.was)])
            : `${L}#${++n}`;
        if (!typedBy.has(text)) typedBy.set(text, new Set());
        typedBy.get(text)!.add(L);
        // An editor that opened on the task's text (not on a draft) may replace that text.
        if (seen.gen === undefined) add(`${L}:${field}`, shown);
        if (action === "rename") w.saver.save(task, field, text, seen);
        else w.type(task, field, text, seen);
        intent.set(`${L}:${field}`, { text, step });
        // Typing what the field shows, what the page holds for the task, or what the server holds leaves nothing new.
        if ([serverText()[field], shown, w.view(task)?.[field]].includes(text))
          intent.delete(`${L}:${field}`);
      } else if (action === "race") {
        // Finding 3's shape: this tab saves with its reply held and types on; another tab, seeing that save, reverts it.
        const other = wins.find((x) => x !== w && !x.closed);
        if (other && !w.saver.draftOf(task, field) && !other.saver.draftOf(task, field)) {
          const seen = w.seen(task, field),
            shown = seen.text,
            first = `${L}#${++n}`,
            second = `${L}#${++n}`;
          for (const t of [first, second]) typedBy.set(t, new Set([L]));
          add(`${L}:${field}`, shown);
          w.mode = "holdReply";
          const typed = w.type(task, field, first, seen);
          await pause();
          w.type(task, field, second, typed);
          intent.set(`${L}:${field}`, { text: second, step });
          await other.sync();
          const O = lineage.get(other)!;
          const revert = other.seen(task, field);
          if (revert.text === first) {
            if (!typedBy.has(shown)) typedBy.set(shown, new Set());
            typedBy.get(shown)!.add(O);
            add(`${O}:${field}`, first);
            other.type(task, field, shown, revert);
            intent.set(`${O}:${field}`, { text: shown, step });
            await pause();
          }
          w.mode = "online";
          await w.release();
          await pause();
        }
      } else if (action === "pause") await pause();
      else if (action === "offline") w.mode = "offline";
      else if (action === "hold") w.mode = "holdReply";
      else if (action === "release") await w.release();
      else if (action === "reconnect") await w.reconnect();
      else if (action === "keepMine" && w.saver.draftOf(task, field)?.conflict) {
        const mine = w.saver.draftOf(task, field)!.notes;
        // Keep mine is the choice to replace what the tab reads now.
        for (const L2 of owners(mine)) {
          add(`${L2}:${field}`, w.view(task)?.[field] ?? "");
          add(`${L2}:${field}`, serverText()[field]);
        }
        add(`${L}:${field}`, w.view(task)?.[field] ?? "");
        add(`${L}:${field}`, serverText()[field]);
        await w.saver.keepMine(task, field);
      } else if (action === "useTheirs" && w.saver.draftOf(task, field)?.conflict) {
        const mine = w.saver.draftOf(task, field)!.notes;
        w.saver.discard(task, field);
        for (const [k, v] of intent)
          if (v.text === mine && k.endsWith(`:${field}`)) intent.delete(k);
      } else if (action === "reopen") {
        w.close();
        const again = await window(`${w.name}'`);
        lineage.set(again, L);
        wins[wins.indexOf(w)] = again;
      } else if (action === "open" && wins.length < 3) {
        const fresh = await window(`W${wins.length}`);
        lineage.set(fresh, fresh.name);
        wins.push(fresh);
      }
      await settle();
      history.push({ step, text: serverText() });
    }
    // Everyone comes back online and settles.
    now = 1000;
    for (const w of wins) {
      if (w.closed) continue;
      w.mode = "online";
      await w.release();
    }
    for (let i = 0; i < 3; i++) {
      for (const w of wins) if (!w.closed) await w.reconnect();
      await pause();
    }
    const where = `seed ${seed}: ${log.join(" | ")}`;
    expect(blind, where).toEqual([]);
    const server = serverText();
    const kept = new Set(storedTexts());
    // No loss: each kept intent is on the server, was saved there after it was typed, or waits in a stored draft.
    for (const [k, { text, step }] of intent) {
      const field = k.split(":")[1] as Field;
      const ok =
        server[field] === text ||
        kept.has(text) ||
        accepted.some((a) => a.field === field && a.now === text && a.step >= step) ||
        history.some((h) => h.step >= step && h.text[field] === text);
      expect(
        ok,
        `${where}\nlost ${k} = ${text} (typed at ${step}); writes: ${accepted
          .filter((a) => a.field === field)
          .map((a) => `${a.step}:${a.win} ${a.was}->${a.now}`)
          .join(", ")}; drafts: ${[...kept].join(", ")}; server: ${server[field]}`,
      ).toBe(true);
    }
  });
});
