import { z } from "zod";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { CloudError } from "./connection.ts";
import { running, needsInput, type Session, type Principal } from "./metadata.ts";

type Db = ReturnType<BbPluginApi["storage"]["database"]>;
export const cloudMigration = `
CREATE TABLE cloud_connection (id INTEGER PRIMARY KEY CHECK(id=1), scope TEXT NOT NULL, project TEXT NOT NULL, through_ms INTEGER NOT NULL DEFAULT 0);
CREATE TABLE cloud_session (session TEXT PRIMARY KEY, thread TEXT NOT NULL UNIQUE, info TEXT NOT NULL);
CREATE TABLE cloud_delivery (thread TEXT NOT NULL, request TEXT NOT NULL, remote TEXT, PRIMARY KEY(thread,request));
CREATE INDEX cloud_delivery_echo ON cloud_delivery(thread,remote);
CREATE TABLE cloud_archive (root TEXT PRIMARY KEY, operation TEXT NOT NULL UNIQUE, pending TEXT NOT NULL);
`;

const binding = z.object({
  fromRest: z.boolean().optional(),
  id: z.string(),
  threadId: z.string(),
  title: z.string(),
  state: z.string(),
  lifecycle: z.string().nullable(),
  updatedAt: z.number(),
  lastTurn: z.string().nullable(),
  archivedAt: z.number().nullable(),
  remoteArchived: z.boolean(),
  archived: z.boolean(),
  access: z.enum(["draft", "eligible", "assigned-away", "unverified", "revoked"]),
  readOnly: z.boolean(),
  repos: z.array(z.string()),
  prs: z.array(z.string()),
  syncedAt: z.number(),
  hydratedThrough: z.number(),
  incomplete: z.boolean(),
  childCount: z.number().nullable(),
});
export type Binding = z.infer<typeof binding>;
export const sourceKey = (type: "user" | "agent" | "tool", id: string) => type + ":" + id;
export function identity(row: Binding) {
  return { threadId: row.threadId, providerThreadId: row.id };
}
export function snapshot(
  job: Session,
  threadId: string,
  readOnly: boolean,
  previous?: Binding,
): Binding {
  const newer = !!previous && job.updatedAt > previous.updatedAt;
  const changedRun =
    newer &&
    ((!!job.lastTurn && job.lastTurn !== previous.lastTurn) ||
      (job.lifecycle !== "suspended" &&
        (running(job) || needsInput(job)) &&
        (previous.lifecycle === "suspended" || (!running(previous) && !needsInput(previous)))));
  const sameArchive =
    previous?.remoteArchived && job.archived && job.archivedAt === previous.archivedAt;
  const archived = job.archived && (!sameArchive || (!changedRun && previous.archived));
  return {
    fromRest: job.fromRest,
    id: job.id,
    threadId,
    title: job.title,
    state: job.state,
    lifecycle: job.lifecycle,
    updatedAt: job.updatedAt,
    lastTurn: job.lastTurn,
    archivedAt: job.archivedAt,
    remoteArchived: job.archived,
    archived,
    access: "eligible",
    readOnly,
    repos: job.repos,
    prs: previous?.prs ?? [],
    syncedAt: Date.now(),
    hydratedThrough: previous?.hydratedThrough ?? 0,
    incomplete: previous?.incomplete ?? true,
    childCount: job.childCount,
  };
}

const pending = z.object({
  id: z.string(),
  root: z.string(),
  deadline: z.number(),
  children: z.array(z.string()),
  awake: z.array(z.string()).optional(),
  turn: z.string().nullable(),
  active: z.boolean(),
  checks: z.number().int().nonnegative().optional(),
  phase: z.enum(["waiting", "sending", "uncertain", "failed", "conflict"]),
  error: z.string().optional(),
});
export type Archive = z.infer<typeof pending>;
const connection = z.object({
  scope: z.string(),
  project: z.string(),
  through_ms: z.number(),
  compatibility: z.number(),
});
const decode =
  <T>(column: string, schema: z.ZodType<T>) =>
  (row: unknown) =>
    schema.parse(
      JSON.parse(z.string().parse(z.record(z.string(), z.unknown()).parse(row)[column])),
    );
const readBinding = decode("info", binding);
const readArchive = decode("pending", pending);

export function openJournal(db: Db) {
  const byId = db.prepare("SELECT info FROM cloud_session WHERE session=?");
  const byThread = db.prepare("SELECT info FROM cloud_session WHERE thread=?");
  const all = db.prepare("SELECT info FROM cloud_session");
  const save = db.prepare(
    "INSERT INTO cloud_session(session,thread,info) VALUES(?,?,?) ON CONFLICT(session) DO UPDATE SET info=excluded.info WHERE cloud_session.thread=excluded.thread",
  );
  const link = db.prepare("SELECT * FROM cloud_connection WHERE id=1");
  const begin = db.prepare(
    "INSERT INTO cloud_delivery(thread,request) VALUES(?,?) ON CONFLICT DO NOTHING",
  );
  const finish = db.prepare(
    "UPDATE cloud_delivery SET remote=? WHERE thread=? AND request=? AND remote IS NULL",
  );
  const pendingDelivery = db.prepare(
    "SELECT 1 FROM cloud_delivery WHERE thread=? AND remote IS NULL LIMIT 1",
  );
  const echo = db.prepare("SELECT 1 FROM cloud_delivery WHERE thread=? AND remote=?");
  const archive = db.prepare(
    "INSERT INTO cloud_archive(root,operation,pending) VALUES(?,?,?) ON CONFLICT(root) DO UPDATE SET operation=excluded.operation,pending=excluded.pending",
  );
  const queued = db.prepare("SELECT pending FROM cloud_archive");
  const remove = db.prepare("DELETE FROM cloud_archive WHERE operation=?");
  return {
    connection() {
      const row = link.get();
      return row ? connection.parse(row) : null;
    },
    releaseEmptyConnection() {
      return (
        db
          .prepare(`DELETE FROM cloud_connection WHERE compatibility=1
        AND NOT EXISTS (SELECT 1 FROM cloud_session)
        AND NOT EXISTS (SELECT 1 FROM cloud_link)
        AND NOT EXISTS (SELECT 1 FROM cloud_archive)`)
          .run().changes > 0
      );
    },
    connect(
      who: Principal,
      project: (id?: string) => string,
      compatibility = false,
      filter?: ReadonlySet<string>,
    ) {
      const scope = JSON.stringify(
        filter ? [who.org, who.user, [...filter].sort()] : [who.org, who.user],
      );
      const row = this.connection();
      if (row && row.scope !== scope)
        throw new CloudError(
          "This connection uses a different workspace, account or session filter. Restore the original settings.",
        );
      if (row && !row.compatibility && compatibility)
        throw new Error("Restore native BB support before connecting this workspace.");
      const id = project(row?.project);
      if (!row)
        db.prepare(
          "INSERT INTO cloud_connection(id,scope,project,compatibility) VALUES(1,?,?,?)",
        ).run(scope, id, Number(compatibility));

      return id;
    },
    checkpoint(through: number) {
      db.prepare("UPDATE cloud_connection SET through_ms=? WHERE id=1").run(through);
    },
    all() {
      return all.all().map(readBinding);
    },
    get(id: string) {
      const row = byId.get(id);
      return row ? readBinding(row) : undefined;
    },
    forThread(id: string) {
      const row = byThread.get(id);
      return row ? readBinding(row) : undefined;
    },
    save(record: Binding) {
      if (save.run(record.id, record.threadId, JSON.stringify(record)).changes !== 1)
        throw new Error("Session already bound to another BB thread.");
    },
    begin(thread: string, key: string) {
      return begin.run(thread, key).changes === 1;
    },
    delivered(thread: string, key: string, remote: string) {
      return finish.run(remote, thread, key).changes === 1;
    },
    uncertain(thread: string) {
      return Boolean(pendingDelivery.get(thread));
    },
    isEcho(thread: string, id: string) {
      return Boolean(echo.get(thread, id));
    },
    abandon(thread: string) {
      db.prepare("DELETE FROM cloud_delivery WHERE thread=? AND remote IS NULL").run(thread);
    },
    archives() {
      return queued.all().map(readArchive);
    },
    storeArchive(item: Archive) {
      archive.run(item.root, item.id, JSON.stringify(item));
    },
    removeArchive(id: string) {
      return remove.run(id).changes === 1;
    },
    forget(thread: string) {
      db.transaction(() => {
        db.prepare(
          "DELETE FROM cloud_archive WHERE root=(SELECT session FROM cloud_session WHERE thread=?)",
        ).run(thread);
        db.prepare("DELETE FROM cloud_delivery WHERE thread=?").run(thread);
        db.prepare("DELETE FROM cloud_session WHERE thread=?").run(thread);
      })();
    },
  };
}
export type Journal = ReturnType<typeof openJournal>;
