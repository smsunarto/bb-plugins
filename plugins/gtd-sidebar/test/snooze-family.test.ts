import assert from "node:assert/strict";
import { describe, it } from "vite-plus/test";
import { makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import type { ThreadLifecycleRow } from "../lib/lifecycle.ts";
import { deferred, withGtdPlugin } from "./helpers.ts";

describe("family snooze RPC", () => {
  it("stores one wake time for a parent and its descendants, then wakes them together", async () => {
    const threads = [
      makeThreadResponse({ id: "root", parentThreadId: null }),
      makeThreadResponse({ id: "child", parentThreadId: "root" }),
      makeThreadResponse({ id: "grandchild", parentThreadId: "child" }),
      makeThreadResponse({ id: "fork", parentThreadId: "root", originKind: "fork" }),
    ];
    await withGtdPlugin(
      {
        sdk: {
          threads: {
            get: async ({ threadId }) => threads.find((thread) => thread.id === threadId)!,
            list: async (args) =>
              threads
                .filter((thread) => thread.parentThreadId === args?.parentThreadId)
                .slice(args?.offset ?? 0, (args?.offset ?? 0) + (args?.limit ?? 200)),
          },
        },
      },
      async ({ harness }) => {
        const wakeAt = Date.now() + 86_400_000;
        const written = (await harness.behavior.callRpc("snooze", {
          threadId: "root",
          snoozedUntil: wakeAt,
        })) as { ok: boolean; rows: ThreadLifecycleRow[] };
        const { rows } = (await harness.behavior.callRpc("listLifecycle", {})) as {
          rows: ThreadLifecycleRow[];
        };
        // The write answers with the same rows a re-read would.
        assert.deepEqual(written, { ok: true, rows });
        assert.deepEqual(rows.map((row) => row.threadId).sort(), ["child", "grandchild", "root"]);
        assert.ok(rows.every((row) => row.snoozedUntil === wakeAt));
        assert.equal(new Set(rows.map((row) => row.snoozedAt)).size, 1);
        assert.deepEqual(await harness.behavior.callRpc("unsnooze", { threadId: "root" }), {
          ok: true,
          rows: [],
        });
        assert.deepEqual(await harness.behavior.callRpc("listLifecycle", {}), { rows: [] });
        assert.equal(harness.inspection.sdk.callsTo("threads.update").length, 0);
        // Each write refreshes every window's lifecycle read.
        assert.deepEqual(harness.inspection.experimental_rpcInvalidations, [
          ["lifecycle"],
          ["lifecycle"],
        ]);
      },
    );
  });

  // The sidebar sends an Undo without waiting for its snooze. The snooze's
  // family read can be the slower one, and the wake must still land last.
  it("applies a snooze and its Undo in the order they arrive", async () => {
    const snoozeRead = deferred();
    let reads = 0;
    await withGtdPlugin(
      {
        sdk: {
          threads: {
            get: async ({ threadId }) => makeThreadResponse({ id: threadId }),
            list: async () => {
              if (++reads === 1) await snoozeRead.promise;
              return [];
            },
          },
        },
      },
      async ({ harness }) => {
        const snooze = harness.behavior.callRpc("snooze", {
          threadId: "root",
          snoozedUntil: Date.now() + 86_400_000,
        });
        const wake = harness.behavior.callRpc("unsnooze", { threadId: "root" });
        snoozeRead.resolve();
        await Promise.all([snooze, wake]);
        assert.deepEqual(await harness.behavior.callRpc("listLifecycle", {}), { rows: [] });
      },
    );
  });

  // Migrations are append-only, so the columns stay nullable. A row an older
  // build left with one snooze time is dropped at the read rather than handed
  // to the sidebar as a snooze that can never wake on activity.
  it("omits a stored row that is missing either snooze time", async () => {
    await withGtdPlugin({ sdk: { threads: { list: async () => [] } } }, async ({ bb, harness }) => {
      const insert = bb.storage
        .database()
        .prepare(
          `INSERT INTO thread_lifecycle (thread_id, snoozed_until, snoozed_at) VALUES (?, ?, ?)`,
        );
      insert.run("no-start", Date.now() + 86_400_000, null);
      insert.run("no-wake", null, Date.now());
      assert.deepEqual(await harness.behavior.callRpc("listLifecycle", {}), { rows: [] });
    });
  });

  // A Captain thread stays open: the RPC refuses to snooze it, even from the
  // CLI, and refuses when it can't read the origin. A Captain snoozed before
  // this rule still wakes, its crew with it.
  it("refuses to snooze a Captain, fails closed, and still wakes one", async () => {
    const threads = [
      makeThreadResponse({ id: "captain", parentThreadId: null, originPluginId: "captain" }),
      makeThreadResponse({ id: "crew", parentThreadId: "captain", originPluginId: "scott-tasks" }),
      makeThreadResponse({
        id: "captain-crew",
        parentThreadId: "captain",
        originPluginId: "captain",
      }),
      makeThreadResponse({ id: "plain", parentThreadId: null }),
    ];
    let originReadable = true;
    await withGtdPlugin(
      {
        sdk: {
          threads: {
            get: async ({ threadId }) => {
              if (!originReadable) throw new Error("bb is unreachable");
              return threads.find((thread) => thread.id === threadId)!;
            },
            list: async (args) =>
              threads
                .filter((thread) => thread.parentThreadId === args?.parentThreadId)
                .slice(args?.offset ?? 0, (args?.offset ?? 0) + (args?.limit ?? 200)),
          },
        },
      },
      async ({ bb, harness }) => {
        const snoozedUntil = Date.now() + 86_400_000;
        assert.deepEqual(
          await harness.behavior.callRpc("snooze", { threadId: "captain", snoozedUntil }),
          { ok: false, reason: "Captain threads stay open", rows: [] },
        );
        // A refusal still refreshes the read, which drops the window's prediction.
        assert.deepEqual(harness.inspection.experimental_rpcInvalidations, [["lifecycle"]]);
        // An unreadable origin refuses too, and writes nothing.
        originReadable = false;
        const unreadable = (await harness.behavior.callRpc("snooze", {
          threadId: "plain",
          snoozedUntil,
        })) as { ok: boolean; rows: ThreadLifecycleRow[] };
        assert.equal(unreadable.ok, false);
        assert.deepEqual(unreadable.rows, []);
        originReadable = true;
        // Crew (both scott-tasks and captain-origin children) are not root Captains and snooze normally.
        const crew = (await harness.behavior.callRpc("snooze", {
          threadId: "crew",
          snoozedUntil,
        })) as { ok: boolean; rows: ThreadLifecycleRow[] };
        assert.equal(crew.ok, true);
        assert.deepEqual(
          crew.rows.map((row) => row.threadId),
          ["crew"],
        );
        const captainCrew = (await harness.behavior.callRpc("snooze", {
          threadId: "captain-crew",
          snoozedUntil,
        })) as { ok: boolean; rows: ThreadLifecycleRow[] };
        assert.equal(captainCrew.ok, true);
        assert.deepEqual(captainCrew.rows.map((row) => row.threadId).sort(), [
          "captain-crew",
          "crew",
        ]);
        // The Captain's own row, as a build before this rule stored it.
        bb.storage
          .database()
          .prepare(
            `INSERT INTO thread_lifecycle (thread_id, snoozed_until, snoozed_at) VALUES (?, ?, ?)`,
          )
          .run("captain", snoozedUntil, Date.now());
        const before = (await harness.behavior.callRpc("listLifecycle", {})) as {
          rows: ThreadLifecycleRow[];
        };
        assert.deepEqual(before.rows.map((row) => row.threadId).sort(), [
          "captain",
          "captain-crew",
          "crew",
        ]);
        assert.deepEqual(await harness.behavior.callRpc("unsnooze", { threadId: "captain" }), {
          ok: true,
          rows: [],
        });
      },
    );
  });
});
