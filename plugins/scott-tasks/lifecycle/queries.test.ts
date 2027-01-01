import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import type Database from "better-sqlite3";
import { describe, expect, it } from "vite-plus/test";
import { createStore } from "../api";
import { registerLifecycle } from ".";

interface ExecutedStatement {
  sql: string;
}

function recordStatements(db: Database.Database, executed: ExecutedStatement[]): void {
  const prepare = db.prepare.bind(db);
  Object.defineProperty(db, "prepare", {
    configurable: true,
    writable: true,
    value(source: string): Database.Statement {
      const statement = prepare(source);
      const sql = source.replace(/\s+/gu, " ").trim();
      const all = statement.all.bind(statement);
      const get = statement.get.bind(statement);
      const run = statement.run.bind(statement);
      statement.all = (...params: unknown[]) => {
        executed.push({ sql });
        return all(...params);
      };
      statement.get = (...params: unknown[]) => {
        executed.push({ sql });
        return get(...params);
      };
      statement.run = (...params: unknown[]) => {
        executed.push({ sql });
        return run(...params);
      };
      return statement;
    },
  });
}

function fixture(taskCount: number, mappingCount: number) {
  const queries: ExecutedStatement[] = [];
  const host = createFakePluginHost({
    pluginId: "tasks",
    sdk: {
      threads: {
        get: async ({ threadId }) => makeThreadResponse({ id: threadId, status: "active" }),
      },
    },
  });
  const bb = host.bb;
  const db = bb.storage.database();
  db.pragma("synchronous = OFF");
  recordStatements(db, queries);
  const store = createStore(bb);
  const project = store.tasks.createProject({
    name: "Query counts",
    prefix: "QUERY",
    color: "blue",
  });
  const tasks = Array.from({ length: taskCount }, (_, index) =>
    store.tasks.createTask({ projectId: project.id, title: `Task ${index}` }),
  );
  const mappings = tasks.slice(0, mappingCount).map((task, index) =>
    store.tasks.upsertTaskThread({
      taskId: task.id,
      threadId: `thr_worker_${index}`,
      title: `Worker ${index}`,
      presetName: "Default",
      liveStatus: "working",
    }),
  );
  return {
    ...host,
    bb,
    db,
    store,
    tasks,
    mappings,
    queries,
    async dispose() {
      await host.harness.dispose();
    },
  };
}

describe("lifecycle SQL scope", () => {
  it.each([1, 3, 200])(
    "preserves %i matching rows through recovery, comments, idempotence and completion",
    async (count) => {
      const f = fixture(count + 1, count + 1);
      try {
        for (const task of f.tasks.slice(0, count)) {
          f.store.tasks.upsertTaskThread({
            taskId: task.id,
            threadId: "thr_shared",
            title: "Shared",
            presetName: "Default",
            liveStatus: "working",
          });
        }
        registerLifecycle(f.bb, f.store);
        const transition = async (
          status: "active" | "idle" | "error" | "deleted",
          expected: string,
          changed: boolean,
          comments: number,
        ) => {
          const signalsBefore = f.harness.realtimeSignals.length;
          const thread = makeThreadResponse({
            id: "thr_shared",
            status: status === "deleted" ? "idle" : status,
          });
          if (status === "active") await f.harness.emitThreadEvent("thread.active", { thread });
          else if (status === "idle")
            await f.harness.emitThreadEvent("thread.idle", {
              thread,
              lastAssistantText: null,
            });
          else if (status === "error")
            await f.harness.emitThreadEvent("thread.failed", {
              thread,
              error: "failed",
            });
          else await f.harness.emitThreadEvent("thread.deleted", { thread });
          expect(f.harness.realtimeSignals.length - signalsBefore).toBe(changed ? count * 2 : 0);
          if (changed) {
            expect(f.harness.realtimeSignals.slice(signalsBefore)).toEqual(
              expect.arrayContaining(
                f.tasks.slice(0, count).flatMap((task) => [
                  { channel: "threads:changed", payload: { taskId: task.id } },
                  { channel: "comments:changed", payload: { taskId: task.id } },
                ]),
              ),
            );
          }
          for (const task of f.tasks.slice(0, count)) {
            expect(f.store.tasks.getTaskThreadByThreadId(task.id, "thr_shared")?.liveStatus).toBe(
              expected,
            );
            const recorded = f.store.tasks.listComments(task.id);
            expect(recorded).toHaveLength(comments);
            for (const comment of recorded) {
              expect(comment.source).toEqual({
                kind: "system",
                origin: { presetName: "Default", threadId: "thr_shared" },
              });
            }
            expect(f.store.tasks.getTask(task.id)!.status).toBe("backlog");
          }
          expect(f.store.tasks.getTaskThread(f.mappings[count]!.id)?.liveStatus).toBe("working");
        };
        await transition("active", "working", false, 0);
        await transition("idle", "idle", true, 0);
        await transition("error", "failed", true, 1);
        await transition("error", "failed", false, 1);
        await transition("active", "working", true, 1);
        await transition("deleted", "completed", true, 2);
        await transition("active", "completed", false, 2);
        await transition("deleted", "completed", false, 2);
      } finally {
        await f.dispose();
      }
    },
  );
});
