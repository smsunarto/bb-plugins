import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, expect } from "vitest";
import { captainHost, newCaptain } from "../../test/test-host.ts";
import { OWNER_TABLES } from "./store/switch.ts";

const args = [
  "switch-model",
  "--provider",
  "codex",
  "--model",
  "gpt-6.3-astra",
  "--reasoning",
  "medium",
  "--captain",
];
test("dry run, transactional rollback and retry across a failed archive", async () => {
  const host = await captainHost();
  const id = await newCaptain(host);
  const { store, registry } = host.server;
  const db = host.bb.storage.database();
  host.addThread({
    id: "thr_member",
    parentThreadId: id,
    parentNotifications: "stuck",
    status: "active",
  });
  await host.bb.sdk.threads.updatePluginMetadata({
    threadId: "thr_member",
    set: { crew: { captainId: id, taskKey: "P-1" } },
  });
  const bytes = Buffer.from([0, 255, 0, 10]);
  writeFileSync(join(host.storageRoot, id, "binary"), bytes);
  db.exec(`
 UPDATE captains SET hidden_at=1;
 INSERT INTO captain_icons VALUES('${id}','icon','star',1);
 INSERT INTO crew_roles(thread_id,captain_id,role) VALUES('thr_member','${id}','implement');
 INSERT INTO asks(id,captain_id,kind,text,detail,asked_at) VALUES('ask','${id}','decision','what','',1);
 INSERT INTO notes(id,captain_id,kind,text,detail,posted_at) VALUES('note','${id}','blocker','why','',1);
 INSERT INTO last_seen VALUES('${id}','desktop',1);
 INSERT INTO crew_rules(captain_id,text,created_at) VALUES('${id}','rule',1);
 INSERT INTO fallbacks(failed_thread_id,captain_id,task_id,task_key,role,from_rung,from_label,skipped,created_at) VALUES('thr_bad','${id}','task','P-1','implement',1,'test','[]',1);
 INSERT INTO served_instructions VALUES('${id}','${id}','{}','text','hash',1);
 INSERT INTO task_owners VALUES('${id}','task','P-1','claimed',1);
 INSERT INTO issue_threads(thread_id,task_id,task_key,captain_id,source,attached_at,updated_at) VALUES('thr_member','task','P-1','${id}','dispatch',1,1);
 INSERT INTO crew_reports(thread_id,task_id,task_key,captain_id,notify,created_at) VALUES('thr_member','task','P-1','${id}',1,1);
 INSERT INTO pending_adoptions VALUES('thr_other','${id}','P-2',NULL);
 INSERT INTO notices(key,first_seen) VALUES('health:${id}:123',1);
 CREATE TRIGGER fail_move BEFORE UPDATE ON asks BEGIN SELECT RAISE(ABORT,'reject move'); END;
 `);
  const preview = await host.runCli([...args, "Plugins", "--dry-run"]);
  expect(preview.stdout).toContain("thr_member");
  expect(host.threads.size).toBe(2);
  expect(store.modelMove(id)).toBeNull();
  expect(host.threads.get("thr_member")?.parentThreadId).toBe(id);
  const failed = await host.runCli([...args, id]);
  expect(failed.stderr).toContain("reject move");
  expect(store.captain(id)).toBeTruthy();
  expect(host.threads.get(id)?.archivedAt).toBeNull();
  db.exec("DROP TRIGGER fail_move");
  host.archiveFails.add(id);
  const retry = await host.runCli([...args, id]);
  expect(retry.stderr).toContain("archive");
  const next = store.modelMove(id)!.successor;
  expect(registry.get(next)?.name).toBe("Plugins");
  expect(store.hiddenCaptainIds()).toEqual([next]);
  expect(host.threads.get("thr_member")).toMatchObject({
    parentThreadId: next,
    parentNotifications: "stuck",
  });
  expect(await host.bb.sdk.threads.getPluginMetadata({ threadId: "thr_member" })).toMatchObject({
    crew: { captainId: next, taskKey: "P-1" },
  });
  for (const table of OWNER_TABLES) {
    const all = db.prepare(`SELECT captain_id FROM ${table}`).all();
    expect(all.length, table).toBeGreaterThan(0);
    expect(all, table).toEqual(all.map(() => ({ captain_id: next })));
  }
  expect(
    db.prepare("SELECT key FROM notices WHERE key=?").get("health:" + next + ":123"),
  ).toBeTruthy();
  expect(db.prepare("SELECT thread_id FROM captain_icons").get()).toEqual({ thread_id: next });
  const file = join(host.storageRoot, next, "binary");
  expect(readFileSync(file)).toEqual(bytes);
  writeFileSync(file, "new");
  host.archiveFails.clear();
  expect((await host.runCli([...args, id])).exitCode).toBe(0);
  expect(readFileSync(file, "utf8")).toBe("new");
  expect(host.threads.get(id)?.archivedAt).toBeTruthy();
  expect(host.released.filter((r) => r.threadId === next)).toHaveLength(1);
  expect(host.harness.inspection.sdk.callsTo("threads.spawn")[1]?.[0]).toMatchObject({
    environment: { type: "reuse", environmentId: "env_mac" },
    providerId: "codex",
    model: "gpt-6.3-astra",
    reasoningLevel: "medium",
    prompt: expect.stringContaining("bb captain status --all"),
  });
});

test("a busy Captain is never moved, and a failed release retries only the recorded message", async () => {
  const options = { queueSendDown: true };
  const host = await captainHost(options);
  const id = await newCaptain(host);
  expect((await host.runCli([...args, id])).stderr).toContain("idle");
  expect(host.threads.size).toBe(1);
  host.queued.delete(id);
  expect((await host.runCli([...args, id])).stderr).toContain("claimed");
  const next = host.server.store.modelMove(id)!.successor;
  expect(host.threads.get(id)?.archivedAt).toBeNull();
  expect(
    (await host.runCli([...args.map((a) => (a === "medium" ? "high" : a)), "Plugins"])).stderr,
  ).toContain("pending switch");
  options.queueSendDown = false;
  expect((await host.runCli([...args, "Plugins"])).exitCode).toBe(0);
  expect(host.threads.size).toBe(2);
  expect(host.released).toEqual([
    expect.objectContaining({ threadId: next, registered: true, marked: true }),
  ]);
});

test("a failed reparent resumes from the remaining children without a second spawn", async () => {
  const host = await captainHost();
  const id = await newCaptain(host);
  host.addThread({
    id: "thr_live",
    parentThreadId: id,
    status: "active",
    parentNotifications: "stuck",
  });
  host.addThread({ id: "thr_archived", parentThreadId: id, archivedAt: 123 });
  host.sdkFailing.add("threads.update");
  expect((await host.runCli([...args, id])).stderr).toContain("threads.update timed out");
  const next = host.server.store.modelMove(id)!.successor;
  expect(host.threads.get(id)?.archivedAt).toBeNull();
  expect(host.released.some((row) => row.threadId === next)).toBe(false);
  host.sdkFailing.delete("threads.update");
  expect((await host.runCli([...args, "Plugins"])).exitCode).toBe(0);
  expect(host.threads.get("thr_live")).toMatchObject({
    parentThreadId: next,
    parentNotifications: "stuck",
    status: "active",
  });
  expect(host.threads.get("thr_archived")).toMatchObject({ parentThreadId: next, archivedAt: 123 });
  expect(host.harness.inspection.sdk.callsTo("threads.spawn")).toHaveLength(2);
});
