import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test, vi } from "vitest";
import { MIGRATIONS, NOTICE } from "./store.ts";
import { captainHost, newCaptain, type CaptainHost } from "../../test/test-host.ts";

/**
 * Upgrading a Captain with in-flight work onto the issue tables shows what
 * main showed. `MAIN` is the output of `observe` over `seed` on main before
 * the tables existed (BBP-169), byte for byte.
 */

const HEAD_SHA = "b".repeat(40);

const MAIN = {
  statusAll:
    '{"ok":true,"cursor":"c_n5c","counts":{"health":0,"ask":0,"undelivered":0,"blocked":0,"failed":0,"undeliverable":0,"stalled":0,"ready":1,"working":0,"waiting":0,"idle":1,"archived":0},"rows":[{"id":"BBPLUGINS-1","state":"ready","thread":null,"role":null,"task":"BBPLUGINS-1","head":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb","note":"review passed @bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb · in_review","since":30000,"changedAt":30000},{"id":"BBPLUGINS-1","state":"idle","thread":"thr_crew7","role":"Implement","task":"BBPLUGINS-1","head":null,"note":"reported 20s ago · in_review · review passed","since":20000,"changedAt":30000}]}\n',
  status:
    '{"ok":true,"cursor":"c_n5c","counts":{"health":0,"ask":0,"undelivered":0,"blocked":0,"failed":0,"undeliverable":0,"stalled":0,"ready":1,"working":0,"waiting":0,"idle":1,"archived":0},"rows":[{"id":"BBPLUGINS-1","state":"ready","thread":null,"role":null,"task":"BBPLUGINS-1","head":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb","note":"review passed @bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb · in_review","since":30000,"changedAt":30000}]}\n',
  gateRefused:
    '{"ok":false,"error":{"code":"refused","message":"captain verdict refused: 1 blocker","hint":"bb captain verdict BBPLUGINS-1 review passed after the fix"},"blockers":[{"reason":"BBPLUGINS-1\'s review is findings","fix":"bb captain verdict BBPLUGINS-1 review passed after the fix"}]}\n',
  gateShip:
    '{"ok":false,"error":{"code":"refused","message":"captain verdict refused: 1 blocker","hint":"push crew/bbplugins-1-7 at bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb to smsunarto/bb-plugins before running verdict --ship"},"blockers":[{"reason":"cannot open ship ask: crew-branch-missing — branch crew/bbplugins-1-7 is not pushed to smsunarto/bb-plugins","fix":"push crew/bbplugins-1-7 at bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb to smsunarto/bb-plugins before running verdict --ship"}]}\n',
  afterShip:
    '{"ok":true,"cursor":"c_n5c","counts":{"health":0,"ask":0,"undelivered":0,"blocked":0,"failed":0,"undeliverable":0,"stalled":0,"ready":1,"working":0,"waiting":0,"idle":1,"archived":0},"rows":[{"id":"BBPLUGINS-1","state":"ready","thread":null,"role":null,"task":"BBPLUGINS-1","head":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb","note":"review passed @bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb · in_review","since":30000,"changedAt":30000}]}\n',
  ready: [{ key: "BBPLUGINS-1", ready: true, status: "in_review" }],
};

/** A Captain with in-flight work: a live Implement thread, its Final: report, and a passed review at a head. */
async function seed() {
  const host = await captainHost();
  host.setNow(1_000);
  const captainId = await newCaptain(host, ["--name", "Plugins", "--repo", "bb-plugins"]);
  const as = (argv: string[]) => host.runCli(argv, { threadId: captainId });
  const repos = join(host.storageRoot, captainId, "repos");
  mkdirSync(repos, { recursive: true });
  writeFileSync(join(repos, "BBPLUGINS.md"), "Repo: smsunarto/bb-plugins\n");
  host.setNow(5_000);
  const created = await as([
    "create",
    "--project",
    "BBPLUGINS",
    "--title",
    "Upgrade in place",
    "--description",
    "You are a crew thread for the Plugins Captain.\n\nUpgrade the store.\n\nRemote: direct ship",
    "--status",
    "todo",
    "--json",
  ]);
  const taskKey = String(
    (JSON.parse(created.stdout) as { results: { id: string }[] }).results[0]?.id,
  );
  host.setNow(10_000);
  const dispatched = await as(["dispatch", taskKey, "--role", "Implement", "--json"]);
  const implThreadId = String(
    (JSON.parse(dispatched.stdout) as { results: { thread: string }[] }).results[0]?.thread,
  );
  host.setNow(20_000);
  const report = host.report(taskKey, implThreadId, `Final: upgraded\n\nHead: ${HEAD_SHA}`);
  host.updateThread(implThreadId, { status: "idle", updatedAt: 20_000 });
  host.setNow(30_000);
  const verdict = await as(["verdict", taskKey, "review", "passed", "--head", HEAD_SHA, "--json"]);
  expect(verdict.exitCode).toBe(0);
  host.setNow(40_000);
  return { host, captainId, taskKey, implThreadId, report };
}

/** What the upgrade must leave unchanged: status, the Overview's `ready`, and the ship gate. */
async function observe(host: CaptainHost, captainId: string, taskKey: string) {
  const as = (argv: string[]) => host.runCli(argv, { threadId: captainId });
  const statusAll = await as(["status", "--all", "--json"]);
  const status = await as(["status", "--json"]);
  const overview = (await host.callRpc("tasks", { captainId })) as {
    tasks: { key: string; ready: boolean; status: string }[];
  };
  const gateRefused = await as([
    "verdict",
    taskKey,
    "review",
    "findings",
    "--head",
    HEAD_SHA,
    "--ship",
    "--json",
  ]);
  const gateShip = await as([
    "verdict",
    taskKey,
    "review",
    "passed",
    "--head",
    HEAD_SHA,
    "--ship",
    "--json",
  ]);
  const afterShip = await as(["status", "--json"]);
  return {
    statusAll: statusAll.stdout,
    status: status.stdout,
    gateRefused: gateRefused.stdout,
    gateShip: gateShip.stdout,
    afterShip: afterShip.stdout,
    ready: overview.tasks.map((task) => ({
      key: task.key,
      ready: task.ready,
      status: task.status,
    })),
  };
}

const ISSUE_TABLES = ["issue_threads", "issue_verdicts", "crew_reports", "issue_verdicts_carried"];

/**
 * Reload Captain onto a data.db at the schema before the issue tables: they,
 * their ledger rows and the backfill marker are gone, as on a store main
 * wrote, so the reload migrates and backfills in place. Call before any other
 * reload: it writes through the first instance's handle.
 */
async function upgradeFromMain(host: CaptainHost): Promise<void> {
  const db = host.bb.storage.database();
  for (const table of ISSUE_TABLES) db.exec(`DROP TABLE IF EXISTS ${table}`);
  db.prepare("DELETE FROM _bb_migrations WHERE id >= ?").run(
    MIGRATIONS.findIndex((sql) => sql.startsWith("CREATE TABLE issue_threads")),
  );
  db.prepare("DELETE FROM notices WHERE key = ?").run(NOTICE.issueBackfill);
  await host.reload();
  await host.server.issuesReady;
}

describe("upgrading a Captain with in-flight work onto the issue tables", () => {
  test("without an upgrade, the same work reads as main read it", async () => {
    const { host, captainId, taskKey } = await seed();
    expect(await observe(host, captainId, taskKey)).toEqual(MAIN);
  });

  test("an upgrade in place backfills the binding, the verdict and the report, and reads the same", async () => {
    const { host, captainId, taskKey, implThreadId, report } = await seed();
    await upgradeFromMain(host);
    const { store } = host.server;
    expect(store.issueBackfilled()).toBe(true);
    const task = host.tasks.tasks.find((entry) => entry.key === taskKey)!;
    expect(store.issueThreadsOf([implThreadId])).toEqual([
      expect.objectContaining({
        threadId: implThreadId,
        taskId: task.id,
        taskKey,
        role: "implement",
        rung: 1,
        presetName: "Captain Implement · 1",
        source: "backfill",
        attachedAt: 10_000,
      }),
    ]);
    const review = task.fields.get("review")!;
    expect(store.verdictsOf([task.id]).get(task.id)).toEqual([
      { taskId: task.id, taskKey, field: "review", ...review },
    ]);
    expect(review).toEqual({
      value: "passed",
      head: HEAD_SHA,
      writtenAt: new Date(30_000).toISOString(),
    });
    expect(store.latestReports([implThreadId])).toEqual([
      expect.objectContaining({
        commentId: report.id,
        taskId: task.id,
        notify: true,
        createdAt: 20_000,
        delivery: { state: "delivered" },
      }),
    ]);
    expect(await observe(host, captainId, taskKey)).toEqual(MAIN);
  });

  test("the backfill runs once: a second start reads Tasks for nothing it already holds", async () => {
    const { host, captainId, taskKey } = await seed();
    await upgradeFromMain(host);
    const snapshots = () =>
      host.tasks.calls.filter((call) => call.method === "crewSnapshot").length;
    const fields = () => host.tasks.calls.filter((call) => call.method === "taskFields").length;
    const before = { snapshots: snapshots(), fields: fields() };
    await host.reload();
    await host.server.issuesReady;
    expect({ snapshots: snapshots(), fields: fields() }).toEqual(before);
    expect(await observe(host, captainId, taskKey)).toEqual(MAIN);
  });

  test("while Tasks cannot be read the backfill waits, readers refuse as before, and it finishes once Tasks answers", async () => {
    const { host, captainId, taskKey } = await seed();
    host.tasks.down = true;
    await upgradeFromMain(host);
    expect(host.server.store.issueBackfilled()).toBe(false);
    const as = (argv: string[]) => host.runCli(argv, { threadId: captainId });
    const refused = await as(["status", "--json"]);
    expect(refused.exitCode).toBe(1);
    expect(refused.stdout).toContain("scott-tasks is not loaded");
    await expect(host.callRpc("tasks", { captainId })).rejects.toThrow();
    // No verdict is read from the unfilled table meanwhile.
    expect(host.server.store.verdictsOf([host.tasks.tasks[0]!.id]).size).toBe(0);

    host.tasks.down = false;
    // The backfill retries on its own timer; reads wait it out rather than add attempts.
    await vi.waitFor(() => expect(host.server.store.issueBackfilled()).toBe(true), {
      timeout: 3_000,
      interval: 50,
    });
    host.setNow(40_000 + 60_000);
    const status = await as(["status", "--json"]);
    expect(JSON.parse(status.stdout)).toMatchObject({
      counts: { ready: 1, idle: 1 },
      rows: [expect.objectContaining({ state: "ready", head: HEAD_SHA })],
    });
    host.setNow(40_000);
    expect(await observe(host, captainId, taskKey)).toEqual(MAIN);
  });
});
