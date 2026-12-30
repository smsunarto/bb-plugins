/**
 * Round 2 (B8): a database any earlier build made upgrades in place. bb
 * records each migration's hash and refuses a changed one, so every earlier
 * build's statements must stay a prefix of MIGRATIONS: main at ef3ba7d (15
 * statements) and the first phase 3 commit, 862c43e (8 more, copied below
 * verbatim), and main before phase 5 at d31f8970b (45 statements, frozen in
 * fixtures/migrations-p4.json).
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { describe, expect, test } from "vite-plus/test";
import { MIGRATIONS, openStore } from "../src/server/store.ts";
import P4_MIGRATIONS from "./fixtures/migrations-p4.json" with { type: "json" };
import { registerCleanups } from "./fixtures.ts";
import { startPlugin } from "./session-fixtures.ts";

const MAIN_COUNT = 15;
const FIRST_P3 = [
  `ALTER TABLE agent_sessions ADD COLUMN inbox_due_at INTEGER`,
  `ALTER TABLE agent_sessions ADD COLUMN turn_start_seq INTEGER`,
  `ALTER TABLE agent_sessions ADD COLUMN quiet_through_seq INTEGER`,
  `CREATE INDEX agent_sessions_inbox_due ON agent_sessions (inbox_due_at) WHERE inbox_due_at IS NOT NULL`,
  `CREATE TABLE session_prompts (
    activity_id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    event_seq INTEGER NOT NULL,
    kind TEXT NOT NULL,
    body TEXT,
    author TEXT,
    linear_at INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    outcome TEXT,
    interaction_id TEXT,
    send_from_seq INTEGER,
    attempts INTEGER NOT NULL DEFAULT 0,
    due_at INTEGER,
    ack_at INTEGER,
    ack_due_at INTEGER,
    ack_attempts INTEGER NOT NULL DEFAULT 0,
    error TEXT,
    reply_key TEXT,
    reply_body TEXT,
    reply_state TEXT,
    reply_owed_at INTEGER,
    replied_at INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE INDEX session_prompts_session ON session_prompts (session_id, event_seq)`,
  `CREATE TABLE session_interactions (
    interaction_id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    thread_id TEXT NOT NULL,
    turn_id TEXT,
    relay INTEGER NOT NULL,
    reason TEXT NOT NULL,
    spec TEXT,
    status TEXT NOT NULL DEFAULT 'open',
    reply_key TEXT,
    reply_body TEXT,
    reply_state TEXT,
    reply_owed_at INTEGER,
    replied_at INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE INDEX session_interactions_session ON session_interactions (session_id, status)`,
];

const cleanups = registerCleanups();

/** A database migrated with `statements` only, and the harness's migrate (it checks hashes as bb does). */
async function databaseAt(statements: string[]) {
  const started = await startPlugin({ services: false });
  cleanups.push(started.stop);
  const { migrate } = started.loaded.bb.storage;
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "linear-agent-upgrade-"));
  const db = new Database(join(dir, "data.db"));
  cleanups.push(() => {
    db.close();
  });
  migrate(db, statements);
  const storage = {
    database: () => db,
    migrate,
    experimental_directory: () => join(dir, "files"),
  } as unknown as Parameters<typeof openStore>[0];
  return { db, storage };
}

const columns = (db: Database.Database, table: string) =>
  (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((c) => c.name);

describe("migrations upgrade in place (round 2, B8)", () => {
  test("main's statements are a prefix of the current ones", async () => {
    const { db, storage } = await databaseAt(MIGRATIONS.slice(0, MAIN_COUNT));
    const store = openStore(storage);
    expect(columns(db, "agent_sessions")).toEqual(
      expect.arrayContaining(["inbox_due_at", "stop_due_at", "prompt_ack_due_at", "stop_at"]),
    );
    expect(columns(db, "session_prompts")).toEqual(expect.arrayContaining(["dropped", "sent_at"]));
    expect(store.nextPrompt("s", "message")).toBeNull();
  });

  test("a phase 4 database upgrades: its sessions read as Linear's, and claims start empty", async () => {
    // Each phase 4 statement is still there, unchanged and in order.
    expect(MIGRATIONS.slice(0, P4_MIGRATIONS.length)).toEqual(P4_MIGRATIONS);
    const { db, storage } = await databaseAt(P4_MIGRATIONS);
    db.prepare(
      `INSERT INTO agent_sessions (session_id, organization_id, event_seq, webhook_timestamp,
        state, created_at, updated_at) VALUES ('s', 'org-1', 1, 1, 'running', 1, 1)`,
    ).run();
    const store = openStore(storage);
    expect(store.session("s")?.origin).toBe("linear");
    expect(store.claim("thr_1")).toBeNull();
  });

  test("review r3: the upgrade marks sessions already past their opening, and only those", async () => {
    const before = MIGRATIONS.slice(
      0,
      MIGRATIONS.findIndex((s) => s.includes("opening_ended_at")),
    );
    const { db, storage } = await databaseAt(before);
    const insert = db.prepare(
      `INSERT INTO agent_sessions (session_id, organization_id, event_seq, webhook_timestamp, state,
        last_activity_at, last_activity_type, created_at, updated_at) VALUES (?, 'org-1', 1, 1, ?, ?, ?, 1, 7)`,
    );
    insert.run("stopped", "stopped", null, null);
    insert.run("answered", "running", 5, "response");
    insert.run("errored", "running", 6, "error");
    insert.run("replied", "new", null, null);
    insert.run("fresh", "new", null, null);
    insert.run("working", "running", 4, "thought");
    db.prepare(
      `INSERT INTO session_replies (key, session_id, body, state, owed_at) VALUES
        ('stop:r', 'replied', '{}', 'posted', 3), ('stop:w', 'working', '{}', 'owed', 3)`,
    ).run();
    openStore(storage);
    expect(
      Object.fromEntries(
        (
          db.prepare(`SELECT session_id, opening_ended_at FROM agent_sessions`).all() as Array<{
            session_id: string;
            opening_ended_at: number | null;
          }>
        ).map((r) => [r.session_id, r.opening_ended_at]),
      ),
    ).toEqual({ stopped: 7, answered: 5, errored: 6, replied: 7, fresh: null, working: null });
  });

  test("a database 862c43e made upgrades, and the replies it owed move with it", async () => {
    const { db, storage } = await databaseAt([...MIGRATIONS.slice(0, MAIN_COUNT), ...FIRST_P3]);
    db.prepare(
      `INSERT INTO session_prompts (activity_id, session_id, event_seq, kind, body, linear_at, status,
        reply_key, reply_body, reply_state, reply_owed_at, created_at, updated_at)
      VALUES ('a1', 's', 1, 'stop', NULL, 1, 'done', 'stop:a1', '{"type":"response","body":"Stopped."}',
        'owed', 5, 5, 5)`,
    ).run();
    db.prepare(
      `INSERT INTO session_prompts (activity_id, session_id, event_seq, kind, body, linear_at, status,
        created_at, updated_at) VALUES ('a2', 's', 2, 'message', 'Production', 2, 'answering', 6, 6)`,
    ).run();
    const store = openStore(storage);
    expect(store.prompt("a2")).toMatchObject({ status: "done", outcome: "dropped", dropped: 0 });
    expect(store.prompt("a1")).toMatchObject({ kind: "stop", sentAt: null });
    expect(db.prepare(`SELECT key, state FROM session_replies`).all()).toEqual([
      { key: "stop:a1", state: "owed" },
    ]);
  });

  test("BBP-268: the delegations a database remembers move to their windows, and none is lost", async () => {
    const before = MIGRATIONS.slice(
      0,
      MIGRATIONS.findIndex((s) => s.includes("delegation_windows")),
    );
    const { db, storage } = await databaseAt(before);
    const written = Date.now() - 5 * 60_000;
    const insert = db.prepare("INSERT INTO self_delegations VALUES (?, 'org-1', ?, ?)");
    insert.run("a1", "issue-1", written + 60_000);
    insert.run("a2", "issue-2", written + 60_000);
    db.prepare(
      `INSERT INTO agent_sessions (session_id, organization_id, event_seq, webhook_timestamp,
        state, created_at, updated_at) VALUES ('s', 'org-1', 1, 1, 'running', 1, 1)`,
    ).run();
    const store = openStore(storage);
    for (const issue of ["issue-1", "issue-2"]) {
      expect(store.selfDelegated("org-1", issue, written)).toBe(true);
      expect(store.selfDelegated("org-1", issue, written + 60_000)).toBe(false);
    }
    expect(store.session("s")?.state).toBe("running");
    // The table an earlier build reads and writes is as it was.
    expect(db.prepare("SELECT count(*) FROM self_delegations").pluck().get()).toBe(2);
    insert.run("a3", "issue-3", written);
  });
});
