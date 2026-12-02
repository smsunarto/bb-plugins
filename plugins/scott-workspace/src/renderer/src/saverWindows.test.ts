// Several windows (tabs of one browser) editing one task's title and description against the real store: each window
// runs its own saver, they share localStorage and Web Locks, and every save goes through the RPC contract. Covers the
// round-3 review repros and a seeded property test over the save paths: no typed text is lost, and no save replaces
// text its window neither showed nor saved.
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { workspaceRpcContract } from "../../server/contract";
import { MIGRATIONS } from "../../server/docs";
import { EditConflict } from "../../server/lib";
import { createWorkspace } from "../../server/server";
import type { UndoEntry } from "../../shared/sync";
import { fakeLocks } from "./testing/fakeLocks";

type Field = "title" | "notes";
type Saver = typeof import("./saver");
type Text = Record<Field, string>;

const locks = fakeLocks();
vi.stubGlobal("navigator", { locks });
/** What the property test's oracle hears: each save attempt, each write the server accepts, and each reply. */
const watch: {
  send?: (w: Win, field: Field, value: string) => void;
  apply?: (w: Win, field: Field, was: string, now: string) => void;
  ack?: (w: Win, field: Field, value: string) => void;
} = {};
/** The origin's localStorage, shared by every window. */
const shared = new Map<string, string>();

let ws: ReturnType<typeof createWorkspace>;
let task: string;
/** Every write the server accepted for the task's title or description: who wrote it and what it replaced. */
let accepted: { win: string; field: Field; was: string; now: string; step: number }[];
/** The property test's current step, stamped on each accepted write. */
let now = 0;

const serverText = (): Text => {
  const t = ws.snapshot().tasks.find((x) => x._id === task);
  return { title: t?.title ?? "", notes: t?.notes ?? "" };
};

type Mode = "online" | "offline" | "holdReply";

/** One browser tab: its saver, its page's view of the task (confirmed + pending), and its connection. */
class Win {
  saver!: Saver;
  name: string;
  mode: Mode = "online";
  closed = false;
  toasts: unknown[][] = [];
  confirmed = new Map<string, Text>();
  pending: { id: string; field: Field; value: string }[] = [];
  /** Tasks this page shows as removed by its own pending undo. */
  removed = new Set<string>();
  held: (() => void)[] = [];
  reached: (() => void)[] = [];
  guard: ((e: UndoEntry[]) => string | null) | null = null;
  ownDelete: ((id: string) => void) | null = null;
  storage: Storage;
  data: Record<string, unknown>;

  constructor(name: string) {
    this.name = name;
    this.storage = {
      getItem: (k: string) => shared.get(k) ?? null,
      setItem: (k: string, v: string) => void (this.closed || shared.set(k, v)),
      removeItem: (k: string) => void (this.closed || shared.delete(k)),
      key: (i: number) => [...shared.keys()][i] ?? null,
      get length() {
        return shared.size;
      },
      clear: () => undefined,
    } as Storage;
    this.data = {
      run: (op: Record<string, unknown>) => this.run(op),
      refresh: async () => void (this.mode !== "offline" && this.sync()),
      errorText: (e: unknown) => (e instanceof Error ? e.message : String(e)),
      onServerReached: (fn: () => void) => void this.reached.push(fn),
      getConn: () => ({ ready: true, error: null }),
      getModel: () => ({ task: (id: string) => this.view(id) }),
      confirmedHas: (id: string) => this.confirmed.has(id),
      guardUndo: (fn: (e: UndoEntry[]) => string | null) => void (this.guard = fn),
      onOwnDelete: (fn: (id: string) => void) => void (this.ownDelete = fn),
    };
    this.sync();
  }

  /** Opens the tab; `withLocks: false` is a page where Web Locks isn't available (not a secure context). */
  async open(withLocks = true): Promise<void> {
    // Each window imports its own saver, bound to this window's data and toasts.
    vi.resetModules();
    vi.doMock("./data", () => this.data);
    vi.doMock("./store", () => ({ toast: (...a: unknown[]) => this.toasts.push(a) }));
    vi.stubGlobal("localStorage", this.storage);
    vi.stubGlobal("navigator", withLocks ? { locks } : {});
    this.saver = await import("./saver");
    this.saver.startSaver();
    await settle();
  }

  /** Closes the tab: its JavaScript stops, and the browser releases its lock. */
  close(): void {
    this.closed = true;
    locks.release(`scott-workspace.tab:${this.saver.tabId}`);
  }

  sync(): void {
    this.confirmed = new Map(
      ws.snapshot().tasks.map((t) => [t._id, { title: t.title, notes: t.notes }]),
    );
  }

  view(id: string): Text | undefined {
    if (this.removed.has(id)) return undefined;
    const base = this.confirmed.get(id);
    if (!base) return undefined;
    const out = { ...base };
    for (const p of this.pending) if (p.id === id) out[p.field] = p.value;
    return out;
  }

  /** What the field shows: this page's draft, or the task as the page holds it. */
  shows(field: Field): string {
    return this.saver.draftOf(task, field)?.notes ?? this.view(task)?.[field] ?? "";
  }

  reconnect(): void {
    this.mode = "online";
    this.sync();
    for (const fn of this.reached) fn();
  }

  release(): void {
    const held = this.held;
    this.held = [];
    for (const fn of held) fn();
  }

  run(op: Record<string, unknown>): Promise<unknown> {
    if (this.closed) return new Promise(() => undefined);
    const patch = op.patch as Partial<Text>;
    const field = (Object.keys(patch)[0] ?? "title") as Field;
    const p = { id: op.id as string, field, value: patch[field]! };
    this.pending.push(p);
    const done = () => (this.pending = this.pending.filter((x) => x !== p));
    watch.send?.(this, field, p.value);
    if (this.mode === "offline") {
      done();
      return Promise.reject(new Error("Server unreachable"));
    }
    let result: { ok: unknown } | { err: unknown };
    try {
      const parsed = workspaceRpcContract.run.input["~standard"].validate({ op });
      if ("issues" in parsed && parsed.issues) throw new Error(parsed.issues[0]!.message);
      const was = serverText()[field];
      const r = ws.run(op as Parameters<typeof ws.run>[0]);
      accepted.push({ win: this.name, field, was, now: serverText()[field], step: now });
      watch.apply?.(this, field, was, serverText()[field]);
      result = { ok: r };
    } catch (e) {
      result = {
        err:
          e instanceof EditConflict ? Object.assign(new Error(e.message), { code: "conflict" }) : e,
      };
    }
    const reply = () => {
      done();
      if (!this.closed) this.sync();
      if ("ok" in result) watch.ack?.(this, field, p.value);
      return "ok" in result ? Promise.resolve(result.ok) : Promise.reject(result.err);
    };
    if (this.mode === "holdReply")
      return new Promise((resolve, reject) =>
        this.held.push(() => void reply().then(resolve, reject)),
      );
    return reply();
  }
}

const settle = () => vi.advanceTimersByTimeAsync(0);
const pause = async () => {
  const { SAVE_PAUSE_MS } = await import("./saver");
  await vi.advanceTimersByTimeAsync(SAVE_PAUSE_MS + 1);
};

async function window(name: string, withLocks = true): Promise<Win> {
  const w = new Win(name);
  await w.open(withLocks);
  return w;
}

/** Every draft text in localStorage, from any tab. */
const storedTexts = (): string[] =>
  [...shared.entries()]
    .filter(([k]) => k.startsWith("scott-workspace.draft:"))
    .map(([, v]) => (JSON.parse(v) as { notes: string }).notes);

beforeEach(() => {
  vi.useFakeTimers();
  delete watch.send;
  delete watch.apply;
  delete watch.ack;
  shared.clear();
  accepted = [];
  const { bb } = createFakePluginHost({ pluginId: "scott-workspace-test" });
  const db = bb.storage.database();
  bb.storage.migrate(db, MIGRATIONS);
  ws = createWorkspace(db);
  task = ws.run({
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
});
afterEach(() => void vi.useRealTimers());

describe("round 3, finding 1: a peer's save doesn't erase another tab's draft", () => {
  it.each(["title", "notes"] as const)(
    "offline tab A's %s survives B's save, closing A and reopening it, and then asks",
    async (field) => {
      const a = await window("A"),
        b = await window("B");
      a.mode = "offline";
      a.saver.edit(task, field, "from A", a.shows(field));
      await pause();
      expect(a.saver.draftOf(task, field)?.failed).toBeTruthy();
      b.saver.edit(task, field, "from B", b.shows(field));
      await pause();
      expect(serverText()[field]).toBe("from B");
      b.reconnect(); // B's reconnect resumes only B's drafts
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
    b.saver.edit(task, "notes", "from B", "base");
    await pause();
    a.saver.edit(task, "notes", "from A", "base"); // A's editor still showed "base"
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
    a.saver.edit(task, "title", "from A", "Base");
    await pause();
    b.reconnect();
    await settle();
    expect(b.saver.draftOf(task, "title")).toBeUndefined();
    expect(a.saver.draftOf(task, "title")?.notes).toBe("from A");
  });
});

describe("adoption: only the tab that opens takes drafts left behind", () => {
  it("a live tab doesn't take a closed tab's draft, so reopening gets it back", async () => {
    const a = await window("A"),
      b = await window("B");
    b.reconnect(); // B has been running a while
    await settle();
    a.mode = "offline";
    a.saver.edit(task, "title", "from A", "Base");
    await pause();
    a.close();
    b.reconnect(); // B comes back to the front and reads again
    await pause();
    expect(b.saver.draftOf(task, "title")).toBeUndefined();
    expect(serverText().title).toBe("Base");
    b.saver.edit(task, "title", "Base, typed in B", "Base");
    await pause();
    const again = await window("A again");
    expect(again.saver.draftOf(task, "title")).toMatchObject({ notes: "from A", conflict: true });
  });

  it("typing in a field that didn't show the draft sets the draft aside instead of replacing it", async () => {
    const a = await window("A");
    a.mode = "offline";
    a.saver.edit(task, "notes", "from A", "base");
    await pause();
    a.close();
    // A' opens still offline and takes A's draft while its focused editor still shows "base".
    const again = new Win("A again");
    again.mode = "offline";
    await again.open();
    expect(again.saver.draftOf(task, "notes")?.notes).toBe("from A");
    again.saver.edit(task, "notes", "base!", "base");
    expect(again.saver.draftOf(task, "notes")?.notes).toBe("base!");
    expect(storedTexts()).toEqual(expect.arrayContaining(["from A", "base!"]));
    await pause();
    // The next page to open takes the set-aside text and saves it; A' then asks about its own.
    await window("later");
    expect(serverText().notes).toBe("from A");
    again.reconnect();
    await settle();
    expect(again.saver.draftOf(task, "notes")).toMatchObject({ notes: "base!", conflict: true });
  });

  it("without Web Locks, tabs copy each other's drafts and never delete one they didn't settle", async () => {
    const a = await window("A", false),
      b = await window("B", false);
    a.mode = "offline";
    a.saver.edit(task, "title", "from A", "Base");
    await pause();
    b.saver.edit(task, "title", "from B", "Base");
    await pause();
    b.reconnect();
    await settle();
    expect(storedTexts()).toContain("from A");
    // B copied A's draft and asks about it; B's person picks theirs. A's own draft stays.
    expect(b.saver.draftOf(task, "title")).toMatchObject({ notes: "from A", conflict: true });
    b.saver.discard(task, "title");
    expect(storedTexts()).toContain("from A");
    a.close();
    const again = await window("A again", false);
    expect(again.saver.draftOf(task, "title")).toMatchObject({ notes: "from A", conflict: true });
    expect(serverText().title).toBe("from B");
  });
});

describe("round 3, finding 2: undo never removes a task with unsaved text", () => {
  it("refuses before applying, and an optimistic removal doesn't drop the draft", async () => {
    const a = await window("A"),
      b = await window("B");
    b.saver.edit(task, "title", "Renamed in B", "Base");
    await pause();
    a.sync();
    a.mode = "offline";
    a.saver.edit(task, "notes", "unsaved notes", "base");
    await pause();
    expect(a.saver.draftOf(task, "notes")?.failed).toBeTruthy();
    const undoCreate: UndoEntry[] = [{ table: "tasks", id: task, before: null, after: null }];
    expect(a.guard?.(undoCreate)).toMatch(/isn't saved/);
    // Even if a removal is shown before the server answers, the editor's flush on unmount keeps the text.
    a.removed.add(task);
    a.saver.flush(task, "notes");
    await settle();
    expect(a.saver.draftOf(task, "notes")?.notes).toBe("unsaved notes");
    a.removed.delete(task); // the server refused the undo
    a.reconnect();
    await settle();
    expect(serverText().notes).toBe("unsaved notes");
  });
});

describe("round 3, finding 3: a queued save can't overwrite a revert made meanwhile", () => {
  it("bases the next save on the acknowledged text only", async () => {
    const a = await window("A"),
      b = await window("B");
    a.mode = "holdReply";
    a.saver.edit(task, "title", "First", "Base");
    await pause(); // First lands on the server; the reply waits
    expect(serverText().title).toBe("First");
    a.saver.edit(task, "title", "Second", "First");
    b.sync();
    b.saver.edit(task, "title", "Base", b.shows("title")); // B reverts First to Base
    await pause();
    expect(serverText().title).toBe("Base");
    a.mode = "online";
    a.release();
    await pause();
    expect(serverText().title).toBe("Base");
    expect(a.saver.draftOf(task, "title")).toMatchObject({ notes: "Second", conflict: true });
  });
});

describe("round 3, finding 4: renames from the list compare against what they showed", () => {
  it("keeps a rename typed over a title another window just saved, and opens the task to ask", async () => {
    const a = await window("A"),
      b = await window("B");
    const shown = a.shows("title"); // the Rename field opens with "Base"
    b.saver.edit(task, "title", "Saved in B", "Base");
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
    watch.apply = (w, field, was, now) => {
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
        const shown = w.shows(field);
        const text =
          action === "revert"
            ? pick(["Base", "base", ...accepted.map((a) => a.was)])
            : `${L}#${++n}`;
        if (!typedBy.has(text)) typedBy.set(text, new Set());
        typedBy.get(text)!.add(L);
        if (!w.saver.draftOf(task, field)) add(`${L}:${field}`, shown);
        if (action === "rename") w.saver.save(task, field, text, shown);
        else w.saver.edit(task, field, text, shown);
        intent.set(`${L}:${field}`, { text, step });
        // Typing what the field shows, what the page holds for the task, or what the server holds leaves nothing new.
        if ([serverText()[field], shown, w.view(task)?.[field]].includes(text))
          intent.delete(`${L}:${field}`);
      } else if (action === "race") {
        // Finding 3's shape: this tab saves with its reply held and types on; another tab, seeing that save, reverts it.
        const other = wins.find((x) => x !== w && !x.closed);
        if (other && !w.saver.draftOf(task, field) && !other.saver.draftOf(task, field)) {
          const shown = w.shows(field),
            first = `${L}#${++n}`,
            second = `${L}#${++n}`;
          for (const t of [first, second]) typedBy.set(t, new Set([L]));
          add(`${L}:${field}`, shown);
          w.mode = "holdReply";
          w.saver.edit(task, field, first, shown);
          await pause();
          w.saver.edit(task, field, second, first);
          intent.set(`${L}:${field}`, { text: second, step });
          other.sync();
          const O = lineage.get(other)!;
          const revert = other.shows(field);
          if (revert === first) {
            if (!typedBy.has(shown)) typedBy.set(shown, new Set());
            typedBy.get(shown)!.add(O);
            add(`${O}:${field}`, first);
            other.saver.edit(task, field, shown, first);
            intent.set(`${O}:${field}`, { text: shown, step });
            await pause();
          }
          w.mode = "online";
          w.release();
          await pause();
        }
      } else if (action === "pause") await pause();
      else if (action === "offline") w.mode = "offline";
      else if (action === "hold") w.mode = "holdReply";
      else if (action === "release") w.release();
      else if (action === "reconnect") w.reconnect();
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
      w.release();
    }
    for (let i = 0; i < 3; i++) {
      for (const w of wins) if (!w.closed) w.reconnect();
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
