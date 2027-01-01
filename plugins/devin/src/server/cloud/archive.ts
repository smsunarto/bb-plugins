import { randomUUID } from "node:crypto";
import { CloudError } from "./connection.ts";
import { running } from "./metadata.ts";
import { identity, type Archive, type Binding, type Journal } from "./store.ts";
import type { Details } from "./api.ts";
import type { Identity } from "./types.ts";

interface ArchiveOwner {
  store: Journal;
  detail(id: string): Promise<Details>;
  write(id: string, archived: boolean): Promise<Details>;
  verify(ref: Identity): Promise<Binding>;
  project(row: Binding, archived: boolean): Promise<void>;
  refresh(): void;
  notify(): void;
}

const sleeping = (info: Details) =>
  info.is_archived && ["suspended", "terminated", "exit", "expired"].includes(info.status);
const pending = (action: Archive) =>
  action.phase === "waiting" || action.phase === "sending" || action.phase === "uncertain";
function covers(action: Archive, id: string) {
  return action.root === id || action.children.includes(id);
}
export const UNDO_MS = 10_000;
function enqueueChildren(root: string, row: Details, ids: Set<string>, queue: string[]) {
  for (const id of row.child_session_ids ?? []) {
    if (id === root) throw new CloudError("The session tree has changed.");
    if (ids.has(id)) continue;
    if (ids.size >= 500)
      throw new CloudError("This session tree is too large to settle safely from BB.");
    ids.add(id);
    queue.push(id);
  }
}
export class Archives {
  private readonly owner: ArchiveOwner;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private stopped = false;
  private serial: Promise<void> = Promise.resolve();
  constructor(owner: ArchiveOwner) {
    this.owner = owner;
  }
  private sequence<T>(fn: () => Promise<T>) {
    const job = this.serial.then(() => {
      this.guard();
      return fn();
    });
    this.serial = job.then(
      () => undefined,
      () => undefined,
    );
    return job;
  }
  private guard() {
    if (this.stopped) throw new CloudError("This Devin connection ended.");
  }
  private read(id: string) {
    return this.owner.store.archives().find((a) => a.id === id);
  }
  private save(action: Archive) {
    this.guard();
    this.owner.store.storeArchive(action);
    this.owner.notify();
    this.schedule();
  }
  private remove(action: Archive) {
    this.guard();
    this.owner.store.removeArchive(action.id);
    this.owner.notify();
    this.schedule();
  }
  private roots() {
    return this.owner.store.archives().filter(pending);
  }
  held(id: string) {
    return this.roots().some((a) => covers(a, id));
  }
  private safeRow(ref: Identity) {
    const row = this.owner.store.get(ref.providerThreadId);
    if (row?.threadId === ref.threadId && row.access === "assigned-away")
      throw new CloudError(
        "This session was reassigned. Sync resumes when it’s assigned to you again.",
      );
    if (!row || row.threadId !== ref.threadId || row.access !== "eligible" || row.readOnly)
      throw new CloudError("This Devin session can’t be changed.");
    return row;
  }
  private reflect(action: Archive, override?: boolean) {
    return this.reflectRows([action.root, ...action.children], override);
  }
  private async reflectRows(ids: string[], override?: boolean) {
    for (let offset = 0; offset < ids.length; offset += 4) {
      this.guard();
      await Promise.all(
        ids.slice(offset, offset + 4).map(async (id) => {
          const row = this.owner.store.get(id);
          if (row?.access === "eligible") await this.owner.project(row, override ?? row.archived);
        }),
      );
    }
  }
  private async tree(root: string) {
    const detail = await this.owner.detail(root);
    this.guard();
    const direct = detail.child_session_ids ?? [];
    const ids = new Set(direct);
    if (ids.size > 500)
      throw new CloudError("This session tree is too large to settle safely from BB.");
    const queue = [...ids];
    const members = new Map<string, Details>();
    while (queue.length) {
      const batch = queue.splice(0, 4);
      const rows = await Promise.all(batch.map((id) => this.owner.detail(id)));
      this.guard();
      for (const row of rows) {
        members.set(row.session_id, row);
        enqueueChildren(root, row, ids, queue);
      }
    }
    const active = direct.filter((id) => !members.get(id)?.is_archived).length;
    const awake = [...members.values()]
      .filter((s) => running({ state: s.status, lifecycle: s.status }))
      .map((s) => s.session_id)
      .sort();
    return { children: [...ids].sort(), detail, active, awake, members };
  }
  private receipt(action: Archive) {
    const count = action.children.length;
    const scope =
      count === 0 ? "" : count === 1 ? " Includes 1 child." : " Includes " + count + " children.";
    return {
      deadline: action.deadline,
      operationId: action.id,
      notice: "Archiving puts this job and all running children to sleep." + scope,
    };
  }
  settle(ref: Identity) {
    return this.sequence(async () => {
      let row = this.safeRow(ref);
      const existing = this.roots().find((a) => covers(a, row.id));
      if (existing) return this.receipt(existing);
      const [, { children, detail, active, awake }] = await Promise.all([
        this.owner.verify(ref),
        this.tree(row.id),
      ]);
      row = this.safeRow(ref);
      if (row.archived || (detail.is_archived && !row.remoteArchived)) {
        this.owner.refresh();
        throw new CloudError("Already archived in Devin. Refreshing BB.");
      }
      if (
        row.childCount !== null &&
        row.childCount !== active &&
        row.childCount !== (detail.child_session_ids?.length ?? 0)
      )
        throw new CloudError("The session tree changed. Refresh and settle again.");
      const descendants = new Set(children);
      const childOperations = this.roots().filter((a) => descendants.has(a.root));
      if (childOperations.some((a) => a.phase !== "waiting"))
        throw new CloudError("A child archive is still in progress.");
      const action: Archive = {
        root: row.id,
        id: randomUUID(),
        children,
        awake,
        deadline: Date.now() + UNDO_MS,
        phase: "waiting",
        active: running(row),
        turn: row.lastTurn,
      };
      this.save(action);
      for (const old of childOperations) this.remove(old);
      try {
        await this.reflect(action, true);
      } catch (error) {
        this.remove(action);
        await this.reflect(action);
        throw error;
      }
      return this.receipt(action);
    });
  }
  undo(operation: string) {
    this.guard();
    const action = this.read(operation);
    if (!action || action.phase !== "waiting" || action.deadline <= Date.now())
      throw new CloudError("This Undo expired. Reopen the session separately.");
    this.remove(action);
    return this.reflect(action);
  }
  dismiss(operation: string) {
    const a = this.read(operation);
    if (a && !pending(a)) this.remove(a);
  }
  reopen(ref: Identity) {
    this.safeRow(ref);
    const action = this.roots().find((a) => covers(a, ref.providerThreadId));
    if (action) {
      return this.undo(action.id);
    }
    return this.sequence(async () => {
      const row = await this.owner.verify(ref);
      if (!row.archived) return;
      const result = await this.owner.write(row.id, false);
      this.guard();
      const latest = this.safeRow(ref);
      const updated = {
        ...latest,
        archived: false,
        remoteArchived: false,
        archivedAt: null,
        updatedAt: Math.max(result.updated_at, latest.updatedAt),
      };
      this.owner.store.save(updated);
      await this.owner.project(updated, false);
      this.owner.refresh();
    });
  }
  // A remote archive supersedes a countdown. Loss of assignment never writes to Devin.
  reconcile(row: Binding, previous?: Binding) {
    const refresh = new Set<string>();
    for (const action of this.owner.store.archives()) {
      if (!covers(action, row.id)) continue;
      const changed = !previous?.remoteArchived || previous.archivedAt !== row.archivedAt;
      const superseded =
        row.id === action.root &&
        row.archived &&
        ((action.phase === "waiting" && changed) ||
          (row.lifecycle === "suspended" && !pending(action)));
      if (row.access === "eligible" && !superseded) continue;
      this.remove(action);
      refresh.add(action.root);
      for (const child of action.children) refresh.add(child);
    }
    return this.reflectRows([...refresh]);
  }
  private async confirm(action: Archive, details: Details) {
    this.guard();
    if (!this.read(action.id)) return;
    const root = this.owner.store.get(action.root);
    if (
      root?.access === "eligible" &&
      root.updatedAt > details.updated_at + 999 &&
      !root.remoteArchived
    ) {
      await this.fail(
        action,
        "conflict",
        "Devin received newer activity. Review the session before settling again.",
      );
      return;
    }
    for (const id of [action.root, ...action.children]) {
      const row = this.owner.store.get(id);
      if (row?.access !== "eligible") continue;
      const next = {
        ...row,
        archived: true,
        remoteArchived: true,
        lifecycle: "suspended",
        updatedAt: Math.max(row.updatedAt, id === action.root ? details.updated_at : 0),
      };
      this.owner.store.save(next);
    }
    this.remove(action);
    this.owner.refresh();
    await this.reflect(action, true);
  }
  private async fail(action: Archive, phase: "conflict" | "failed", error: string) {
    this.save({ ...action, phase, error });
    await this.reflect(action);
  }
  private async checkLater(action: Archive) {
    const checks = action.checks ?? 0;
    if (checks >= 8) {
      await this.fail(
        action,
        "failed",
        "Devin hasn’t confirmed sleep. Check the session before trying again.",
      );
      return;
    }
    const delay = Math.min(30000, 2000 * 2 ** checks);
    this.save({ ...action, phase: "uncertain", checks: checks + 1, deadline: Date.now() + delay });
  }
  private async recover(action: Archive) {
    const { detail: status, members } = await this.tree(action.root);
    this.guard();
    if (!this.read(action.id)) return;
    if (
      sleeping(status) &&
      action.children.every((id) => {
        const child = members.get(id);
        return child && sleeping(child);
      })
    )
      await this.confirm(action, status);
    else if (status.is_archived || (action.checks ?? 0) < 3) await this.checkLater(action);
    else
      await this.fail(
        action,
        "failed",
        "The archive wasn’t confirmed. Review the session before trying again.",
      );
  }
  private async readyToArchive(row: Binding, action: Archive) {
    const { detail, children, awake } = await this.tree(action.root);
    if (!this.read(action.id)) return false;
    if (sleeping(detail)) {
      await this.checkLater(action);
      return false;
    }
    if (detail.is_archived && !row.remoteArchived) {
      await this.checkLater(action);
      return false;
    }
    const latest = await this.owner.verify(identity(row));
    this.guard();
    if (!this.read(action.id)) return false;
    const awakeBefore = new Set(action.awake);
    const childWoke = awake.some((id) => !awakeBefore.has(id));
    if (
      childWoke ||
      JSON.stringify(children) !== JSON.stringify(action.children) ||
      latest.lastTurn !== action.turn ||
      (running(latest) && !action.active)
    ) {
      await this.fail(
        action,
        "conflict",
        "This session or its children changed. Review the current work and settle again.",
      );
      return false;
    }
    this.save({ ...action, phase: "sending" });
    return true;
  }
  private async commit(action: Archive) {
    const row = this.owner.store.get(action.root);
    if (!row || row.access !== "eligible") {
      this.remove(action);
      await this.reflect(action);
      return;
    }
    let attempted = action.phase !== "waiting";
    try {
      if (attempted) {
        await this.recover(action);
        return;
      }
      if (!(await this.readyToArchive(row, action))) return;
      attempted = true;
      const result = await this.owner.write(row.id, true);
      if (!this.read(action.id)) return;
      if (sleeping(result) && !action.children.length) await this.confirm(action, result);
      else if (sleeping(result)) await this.recover(action);
      else await this.checkLater(action);
    } catch (error) {
      if (this.stopped || !this.read(action.id)) return;
      if (
        attempted &&
        !(error instanceof CloudError && error.code && error.code >= 400 && error.code < 500)
      ) {
        await this.checkLater(action);
        return;
      }
      await this.fail(
        action,
        "failed",
        "Devin couldn’t confirm the archive. Check access and try again.",
      );
    }
  }
  flush() {
    return this.sequence(async () => {
      for (const a of this.roots())
        if (a.deadline <= Date.now() && this.read(a.id)) await this.commit(a);
    }).finally(() => this.schedule());
  }
  schedule() {
    clearTimeout(this.timer);
    if (this.stopped) return;
    const deadline = Math.min(...this.roots().map((a) => a.deadline));
    if (!Number.isFinite(deadline)) return;
    this.timer = setTimeout(
      () => {
        void this.flush().catch(() => {});
      },
      Math.max(0, deadline - Date.now()),
    );
    this.timer.unref?.();
  }
  notices() {
    return this.owner.store.archives().map((a) =>
      Object.assign(this.receipt(a), {
        phase: a.phase,
        threadId: this.owner.store.get(a.root)?.threadId ?? "",
        error: a.error ?? null,
      }),
    );
  }
  dispose() {
    this.stopped = true;
    clearTimeout(this.timer);
  }
}
