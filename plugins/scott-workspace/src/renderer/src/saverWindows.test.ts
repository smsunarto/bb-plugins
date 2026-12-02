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
    };
    this.sync();
  }

  async open(): Promise<void> {
    // Each window imports its own saver, bound to this window's data and toasts.
    vi.resetModules();
    vi.doMock("./data", () => this.data);
    vi.doMock("./store", () => ({ toast: (...a: unknown[]) => this.toasts.push(a) }));
    vi.stubGlobal("localStorage", this.storage);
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

async function window(name: string): Promise<Win> {
  const w = new Win(name);
  await w.open();
  return w;
}

/** Every draft text in localStorage, from any tab. */
const storedTexts = (): string[] =>
  [...shared.entries()]
    .filter(([k]) => k.startsWith("scott-workspace.draft:"))
    .map(([, v]) => (JSON.parse(v) as { notes: string }).notes);

beforeEach(() => {
  vi.useFakeTimers();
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
  const seeds = Array.from({ length: 60 }, (_, i) => 1000 + i * 7919);
  it.each(seeds)("seed %i: no typed text lost, no save over unseen text", async (seed) => {
    const r = rng(seed);
    const pick = <T>(xs: readonly T[]): T => xs[Math.floor(r() * xs.length)]!;
    const wins: Win[] = [await window("W0"), await window("W1")];
    // The oracle tracks what each tab lineage (a tab and its reopenings) did, independently of the saver's own state.
    const lineage = new Map<Win, string>(wins.map((w) => [w, w.name]));
    /** Per lineage and field: the last text typed and not given up (Use theirs), and the step it was typed at. */
    const intent = new Map<string, { text: string; step: number }>();
    /** Per lineage and field: texts the tab showed when typing began, and texts it chose to replace (Keep mine). */
    const seen = new Map<string, Set<string>>();
    /** Which lineages typed each text. */
    const typedBy = new Map<string, Set<string>>();
    const add = <K, V>(m: Map<K, Set<V>>, k: K, v: V) => {
      if (!m.has(k)) m.set(k, new Set());
      m.get(k)!.add(v);
    };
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
        "release",
        "reconnect",
        "reopen",
        "revert",
        "keepMine",
        "useTheirs",
        "open",
      ] as const);
      log.push(`${w.name} ${action} ${field}`);
      const L = lineage.get(w)!;
      if (action === "type" || action === "rename" || action === "revert") {
        const shown = w.shows(field);
        if (!w.saver.draftOf(task, field)) add(seen, `${L}:${field}`, shown);
        const text =
          action === "revert"
            ? pick(["Base", "base", ...accepted.map((a) => a.was)])
            : `${L}#${++n}`;
        if (action === "rename") w.saver.save(task, field, text, shown);
        else w.saver.edit(task, field, text, shown);
        intent.set(`${L}:${field}`, { text, step });
        add(typedBy, text, L);
        if (serverText()[field] === text) intent.delete(`${L}:${field}`);
      } else if (action === "pause") await pause();
      else if (action === "offline") w.mode = "offline";
      else if (action === "hold") w.mode = "holdReply";
      else if (action === "release") w.release();
      else if (action === "reconnect") w.reconnect();
      else if (action === "keepMine" && w.saver.draftOf(task, field)?.conflict) {
        add(seen, `${L}:${field}`, w.view(task)?.[field] ?? "");
        add(seen, `${L}:${field}`, serverText()[field]);
        await w.saver.keepMine(task, field);
      } else if (action === "useTheirs" && w.saver.draftOf(task, field)?.conflict) {
        w.saver.discard(task, field);
        intent.delete(`${L}:${field}`);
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
    const server = serverText();
    const kept = new Set(storedTexts());
    // No loss: each kept intent is on the server, was saved there after it was typed, or waits in a stored draft.
    for (const [k, { text, step }] of intent) {
      const field = k.split(":")[1] as Field;
      const ok =
        server[field] === text ||
        kept.has(text) ||
        accepted.some((a) => a.field === field && a.now === text && a.step >= step);
      expect(ok, `${where}\nlost ${k} = ${text}`).toBe(true);
    }
    // No blind overwrite: whoever typed the new text had shown, saved or chosen to replace the text it replaced.
    for (const a of accepted) {
      if (a.was === a.now) continue;
      const owners = [...(typedBy.get(a.now) ?? [])];
      const ok = owners.some(
        (L) =>
          seen.get(`${L}:${a.field}`)?.has(a.was) ||
          accepted.some(
            (b) => b.field === a.field && b.now === a.was && typedBy.get(b.now)?.has(L),
          ),
      );
      expect(ok, `${where}\n"${a.now}" replaced unseen ${a.field} "${a.was}"`).toBe(true);
    }
  });
});
