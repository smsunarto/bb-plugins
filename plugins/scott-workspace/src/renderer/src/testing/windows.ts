// Browser tabs for tests: each tab runs its own copy of the real data.ts and saver.ts against one in-process server,
// as tabs of one origin do. They share localStorage and Web Locks; every call goes through the RPC contract; and each
// tab's connection can be cut, or hold its writes before or after the server applies them. Only the toasts are faked.
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { vi } from "vitest";
import { workspaceRpcContract } from "../../../server/contract";
import { MIGRATIONS } from "../../../server/docs";
import { createWorkspace } from "../../../server/server";
import type { Op } from "../../../shared/ops";
import { fakeLocks } from "./fakeLocks";

export type Field = "title" | "notes";
export type Text = Record<Field, string>;
type Data = typeof import("../data");
type Saver = typeof import("../saver");
type Ws = ReturnType<typeof createWorkspace>;
type Call = keyof typeof workspaceRpcContract;

/** How a tab's connection treats its writes: sent and answered, refused at once, or held before or after the server. */
export type Mode = "online" | "offline" | "holdRequest" | "holdReply";
/** What bb's RPC client throws when the server can't be reached (PluginRpcError "transport_error"). */
const unreachable = () =>
  Object.assign(new Error("Server unreachable"), { code: "transport_error" });

export const locks = fakeLocks();
/** The origin's localStorage, shared by every tab. */
export const shared = new Map<string, string>();
/** The browser's clipboard: what each Copy wrote. */
const copied: string[] = [];
/** Fails a storage write whose value is longer than this, as a full origin does (Infinity: never). */
export const quota = { max: Infinity };

/** What a property test hears: each text save sent, each one the server applies, and each reply. */
export const watch: {
  send?: (w: Win, field: Field, value: string) => void;
  apply?: (w: Win, field: Field, was: string, now: string) => void;
  ack?: (w: Win, field: Field, value: string) => void;
} = {};

let ws: Ws;
export const server = (): Ws => ws;

/** A fresh store, with the windows' shared state cleared. Call it in beforeEach. */
export function resetServer(): Ws {
  shared.clear();
  copied.length = 0;
  quota.max = Infinity;
  delete watch.send;
  delete watch.apply;
  delete watch.ack;
  const { bb } = createFakePluginHost({ pluginId: "scott-workspace-test" });
  const db = bb.storage.database();
  bb.storage.migrate(db, MIGRATIONS);
  ws = createWorkspace(db);
  return ws;
}

/**
 * Points the windows at a store an earlier server version left (`db`), migrated by this one: an upgrade, where pages of
 * the earlier version may have left drafts behind in `shared`.
 */
export function onUpgradedDatabase(db: Parameters<typeof createWorkspace>[0]): Ws {
  const { bb } = createFakePluginHost({ pluginId: "scott-workspace-test" });
  bb.storage.migrate(db, MIGRATIONS);
  ws = createWorkspace(db);
  return ws;
}

/** A task's text as the server holds it ("" for both when it's gone). */
export function serverText(id: string): Text {
  const t = ws.snapshot().tasks.find((x) => x._id === id);
  return { title: t?.title ?? "", notes: t?.notes ?? "" };
}

export const serverHas = (id: string): boolean => ws.snapshot().tasks.some((x) => x._id === id);

/**
 * Every text the pages keep in storage, from any tab: drafts, and what subtask editors and dialogs hold (saver.ts
 * keepLocal), with what they sent that isn't answered yet. A slot that holds only sent text has no text of its own.
 */
export const storedTexts = (): string[] =>
  [...shared.entries()].flatMap(([k, v]) => {
    if (k.startsWith("scott-workspace.draft:")) return [(JSON.parse(v) as { notes: string }).notes];
    if (!k.startsWith("scott-workspace.local:")) return [];
    const rec = JSON.parse(v) as { text: string; sent?: { text: string }[] };
    return [rec.text, ...(rec.sent ?? []).map((x) => x.text)].filter(Boolean);
  });

export async function settle(): Promise<void> {
  await vi.advanceTimersByTimeAsync(0);
}
export async function pause(): Promise<void> {
  const { SAVE_PAUSE_MS } = await import("../saver");
  await vi.advanceTimersByTimeAsync(SAVE_PAUSE_MS + 1);
}

/** The refusal bb's RPC gives the page for a server error (server.ts publish): its message and code. */
function refusal(e: unknown): unknown {
  if (!(e instanceof Error)) return e;
  const name = e.constructor.name;
  const code =
    name === "EditConflict" || name === "ReplayRefused"
      ? "conflict"
      : name === "TaskGone"
        ? "not_found"
        : "invalid";
  const issues = (e as { issues?: unknown }).issues;
  return Object.assign(new Error(e.message), { code, ...(issues ? { issues } : {}) });
}

/** One browser tab. */
export class Win {
  data!: Data;
  saver!: Saver;
  actions!: typeof import("../actions");
  mode: Mode = "online";
  closed = false;
  toasts: unknown[][] = [];
  /** Also show the toasts in the real store (a test of what stays on screen); their ids are the store's. */
  liveToasts = false;
  /** The held toasts closed, by their place in `toasts` (from 1). */
  notesClosed: number[] = [];
  /** How often the toasts' Undo buttons were taken away. */
  invalidated = 0;
  /** What Copy put on the browser's clipboard, from any tab. */
  get copied(): string[] {
    return copied;
  }
  clipboard = { writeText: async (text: string) => void copied.push(text) };
  /** Writes waiting on `release`. */
  held: (() => void)[] = [];
  storage: Storage;

  constructor(readonly name: string) {
    this.storage = {
      getItem: (k: string) => shared.get(k) ?? null,
      setItem: (k: string, v: string) => {
        if (this.closed) return;
        if (v.length > quota.max) throw new DOMException("Storage full", "QuotaExceededError");
        shared.set(k, v);
      },
      removeItem: (k: string) => void (this.closed || shared.delete(k)),
      key: (i: number) => [...shared.keys()][i] ?? null,
      get length() {
        return shared.size;
      },
      clear: () => undefined,
    } as Storage;
  }

  /** Opens the tab and reads the store; `withLocks: false` is a page without Web Locks (not a secure context). */
  async open(withLocks = true): Promise<void> {
    vi.resetModules();
    // The real store (a test may draw the tab's components), with the toasts kept for the test.
    vi.doMock("../store", async (load: () => Promise<typeof import("../store")>) => {
      const real = await load();
      return {
        ...real,
        toast: (...a: unknown[]) => {
          this.toasts.push(a);
          return this.liveToasts ? real.toast(...(a as Parameters<typeof real.toast>)) : undefined;
        },
        holdToast: (msg: string) => (this.toasts.push([msg]), this.toasts.length),
        closeToast: (id: number) => void this.notesClosed.push(id),
        invalidateToastUndo: () => void this.invalidated++,
      };
    });
    vi.stubGlobal("localStorage", this.storage);
    vi.stubGlobal("navigator", withLocks ? { locks, clipboard: this.clipboard } : {});
    this.data = await import("../data");
    this.saver = await import("../saver");
    this.actions = await import("../actions");
    // As app.tsx boots the page: a rename committed without its editor (row removed, reload) gets Undo and conflicts.
    this.saver.setRenameHooks(this.actions.renameHooks);
    this.saver.startSaver();
    this.data.connect(this.client());
    await settle();
  }

  /** Closes the tab: its JavaScript stops, and the browser releases its lock. */
  close(): void {
    this.closed = true;
    locks.release(`scott-workspace.tab:${this.saver.tabId}`);
  }

  /** Reads the store, as a change signal makes the page do. */
  async sync(): Promise<void> {
    await this.data.refresh();
    await settle();
  }

  async reconnect(): Promise<void> {
    this.mode = "online";
    await this.sync();
  }

  /** Lets held writes reach the server (holdRequest) or their replies reach the page (holdReply). */
  async release(): Promise<void> {
    const held = this.held;
    this.held = [];
    for (const fn of held) fn();
    await settle();
  }

  /** The task as this page shows it, pending writes included. */
  view(id: string): Text | undefined {
    const t = this.data.getModel().task(id);
    return t ? { title: t.title, notes: t.notes } : undefined;
  }

  /** What a field shows: this page's draft, or the task as the page shows it. */
  shows(id: string, field: Field): string {
    return this.saver.draftOf(id, field)?.notes ?? this.view(id)?.[field] ?? "";
  }

  /** What an editor captures on opening now (saver.ts shownOf): this page's draft, or the task's text and version. */
  seen(id: string, field: Field): import("../saver").Shown {
    return this.saver.shownOf(id, field);
  }

  /** The task's text and version alone, as an editor that opened before a draft arrived still shows. */
  seenTask(id: string, field: Field): import("../saver").Shown {
    const t = this.data.getModel().task(id);
    const v = t?._v?.[field];
    return { text: t?.[field] ?? "", base: v && /^r\d+$/.test(v) ? Number(v.slice(1)) : null };
  }

  /** Types `value` into a field over what it shows now (or `over`, what its editor showed), answering what it shows next. */
  type(
    id: string,
    field: Field,
    value: string,
    over = this.seen(id, field),
  ): import("../saver").Shown {
    return this.saver.edit(id, field, value, over) ?? over;
  }

  /** The toasts' messages, as text. */
  said(): string[] {
    return this.toasts.map((t) => String(t[0]));
  }

  private client() {
    const read =
      <T>(fn: () => T) =>
      (): Promise<T> => {
        if (this.closed) return new Promise(() => undefined);
        if (this.mode === "offline") return Promise.reject(unreachable());
        return Promise.resolve(structuredClone(fn()));
      };
    return {
      snapshot: () => read(() => ws.snapshot())(),
      changes: (since: number) => read(() => ws.changes(since))(),
      run: (op: unknown, wid?: string) => this.write("run", { op, wid }),
      batch: (ops: unknown, wid?: string) => this.write("batch", { ops, wid }),
      restore: (entries: unknown, wid?: string) => this.write("restore", { entries, wid }),
      redo: (of: string, wid?: string) => this.write("redo", { of, wid }),
      untrash: (items: unknown, wid?: string) => this.write("untrash", { items, wid }),
      trash: (input: { q?: string; before?: number }) => read(() => ws.trash(input))(),
      project: (call: unknown) => this.write("project", { call }),
      tag: (call: unknown) => this.write("tag", { call }),
    } as unknown as import("../data").Client;
  }

  /** One write: checked by the contract as bb's RPC does, then applied, with this tab's holds. */
  private write(call: Call, input: Record<string, unknown>): Promise<never> {
    if (this.closed) return new Promise(() => undefined);
    if (this.mode === "offline") return Promise.reject(unreachable());
    const text = this.textSave(call, input);
    if (text) watch.send?.(this, text.field, text.value);
    const apply = (): { ok: unknown } | { err: unknown } => {
      try {
        const parsed = workspaceRpcContract[call].input["~standard"].validate(input) as
          | { value: Record<string, unknown> }
          | { issues: { message: string }[] };
        if ("issues" in parsed) throw new Error(parsed.issues[0]!.message);
        const v = parsed.value;
        const was = text ? serverText(text.id)[text.field] : "";
        const r =
          call === "run"
            ? ws.run(v.op as Op as Parameters<Ws["run"]>[0], v.wid as string | undefined)
            : call === "batch"
              ? ws.batch(v.ops as Parameters<Ws["batch"]>[0], v.wid as string | undefined)
              : call === "restore"
                ? ws.restore(v.entries as Parameters<Ws["restore"]>[0], v.wid as string | undefined)
                : call === "redo"
                  ? ws.redo(v.of as string, v.wid as string | undefined)
                  : call === "untrash"
                    ? ws.untrash(
                        v.items as Parameters<Ws["untrash"]>[0],
                        v.wid as string | undefined,
                      )
                    : call === "project"
                      ? ws.project(v.call as Parameters<Ws["project"]>[0])
                      : ws.tag(v.call as Parameters<Ws["tag"]>[0]);
        if (text) watch.apply?.(this, text.field, was, serverText(text.id)[text.field]);
        return { ok: structuredClone(r) };
      } catch (e) {
        return { err: refusal(e) };
      }
    };
    const reply = (result: { ok: unknown } | { err: unknown }): Promise<never> => {
      if (this.closed) return new Promise(() => undefined);
      if ("ok" in result && text) watch.ack?.(this, text.field, text.value);
      return (
        "ok" in result ? Promise.resolve(result.ok) : Promise.reject(result.err)
      ) as Promise<never>;
    };
    if (this.mode === "holdRequest")
      return new Promise((resolve, reject) =>
        this.held.push(() => void reply(apply()).then(resolve, reject)),
      );
    const result = apply();
    if (this.mode === "holdReply")
      return new Promise((resolve, reject) =>
        this.held.push(() => void reply(result).then(resolve, reject)),
      );
    return reply(result);
  }

  private textSave(
    call: Call,
    input: Record<string, unknown>,
  ): { id: string; field: Field; value: string } | null {
    const op = input.op as { kind?: string; id?: string; patch?: Partial<Text> } | undefined;
    if (call !== "run" || op?.kind !== "updateTask" || !op.patch || !op.id) return null;
    const field = (["title", "notes"] as const).find((f) => op.patch![f] !== undefined);
    return field ? { id: op.id, field, value: op.patch[field]! } : null;
  }
}

/** Opens a tab. */
export async function window(
  name: string,
  withLocks = true,
  mode: Win["mode"] = "online",
): Promise<Win> {
  const w = new Win(name);
  w.mode = mode;
  await w.open(withLocks);
  return w;
}
