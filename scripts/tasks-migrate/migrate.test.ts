import { afterEach, beforeEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import {
  mkdtempSync,
  symlinkSync,
  renameSync,
  readFileSync,
  writeFileSync,
  mkdirSync,
  statSync,
  rmSync,
  existsSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initializeTasksSchema } from "../../plugins/scott-tasks/db/schema.ts";
import { referenceStore } from "../../plugins/captain/src/server/store/references.ts";
import type { Database as PluginDatabase } from "../../plugins/captain/src/server/store/migrations.ts";
import { initializeCaptain, verifyManifest } from "./verify.ts";
import { exportMetaSchema, planSchema, type Manifest, pageSchema } from "./schema.ts";
import { hash } from "./export.ts";
import { run } from "./cli.ts";
let root: string;
const path = (name: string) => join(root, name);
const read = (name: string) => readFileSync(path(name), "utf8");
const write = (name: string, value: unknown) => writeFileSync(path(name), JSON.stringify(value));
const team = { organizationId: randomUUID(), teamId: randomUUID(), teamKey: "BB" };
function edit(name: string, sql: string) {
  const db = new Database(path(name));
  try {
    db.exec(sql);
  } finally {
    db.close();
  }
}
beforeEach(() => {
  root = mkdtempSync(join(process.env.BB_THREAD_STORAGE ?? tmpdir(), "migration-"));
  const db = new Database(path("tasks"));
  initializeTasksSchema(
    Object.assign(db, {
      pragma: (s: string) => db.exec("PRAGMA " + s),
    }) as unknown as PluginDatabase,
  );
  db.exec(`INSERT INTO projects(id,name,prefix,color,created_at) VALUES('p','Project','P','red','now');
 INSERT INTO tasks(id,project_id,number,title,status,priority,position,created_at,updated_at) VALUES
 ('a','p',1,'☀','todo','high',1,'now','now'),('b','p',2,'B','done','none',2,'now','now'),('c','p',3,'C','canceled','none',3,'now','now');
 INSERT INTO task_key_aliases VALUES('Z',1,'a'),('A',1,'a');
 INSERT INTO comments(id,task_id,kind,author_name,body,created_at) VALUES('z','a','user','X','hello','now'),('x','a','user','X','bye','now');
 INSERT INTO attachments(id,task_id,comment_id,file_name,mime,size_bytes,blob_path,is_image,created_at) VALUES('f',NULL,'z','hi','text/plain',2,'blobs/f/hi',0,'now');
 INSERT INTO task_threads VALUES('r','a','thr_one','preset','Title','archived','now','now','now')`);
  db.close();
  mkdirSync(path("blobs/f"), { recursive: true });
  writeFileSync(path("blobs/f/hi"), "hi");
  const cap = new Database(path("cap"));
  cap.exec("PRAGMA synchronous=OFF");
  initializeCaptain(cap);
  cap.exec(`INSERT INTO crew_reports(thread_id,task_id,task_key,comment_id,notify,created_at) VALUES('thr_a','a','A-1','z',0,1);
 INSERT INTO notices(key,first_seen) VALUES('health:report:z',1)`);
  cap.close();
  write("teams", { P: team });
});
afterEach(() => rmSync(root, { force: true, recursive: true }));
function dump(...extra: string[]) {
  run([
    "export",
    "--tasks-db",
    path("tasks"),
    "--blobs-dir",
    path("blobs"),
    "--out-dir",
    path("out"),
    "--page-size",
    "2",
    ...extra,
  ]);
}
const raw = () => read("out/export.ndjson");
const args = () => [
  "preflight",
  "--export",
  path("out/export.ndjson"),
  "--export-meta",
  path("out/export-meta.json"),
  "--team-map",
  path("teams"),
];
function audit(...extra: string[]) {
  return auditWithoutDb("--captain-db", path("cap"), ...extra);
}
function auditWithoutDb(...extra: string[]) {
  const report = run([...args(), ...extra]);
  if (!("blocked" in report)) throw Error("not a report");
  return report;
}
function mock(): Manifest {
  const plan = planSchema.parse(JSON.parse(read("out/plan.json")));
  const { teamKey, ...row } = plan.migrated[0]!;
  return {
    version: 1,
    export: plan.export,
    dependencies: plan.dependencies,
    tasks: [
      ...plan.excluded,
      {
        ...row,
        status: "migrated",
        issueId: randomUUID(),
        identifier: teamKey + "-10",
        url: "https://linear.app/x",
        comments: ["z", "x"].map((legacyCommentId) => ({
          legacyCommentId,
          commentId: randomUUID(),
          origin: "unproven",
        })),
        files: [{ legacyFileId: "f", attachmentId: randomUUID() }],
      },
    ],
  };
}
test("sealed CLI roundtrip, real nine-table dry run and unchanged sources", () => {
  const stamps = () =>
    ["tasks", "cap", "blobs/f/hi"].map((name) => [
      new Bun.CryptoHasher("sha256").update(readFileSync(path(name))).digest("hex"),
      statSync(path(name), { bigint: true }).mtimeNs,
    ]);
  const before = stamps();
  dump("--copy-blobs");
  expect(read("out/blobs/f/hi")).toBe("hi");
  const meta = exportMetaSchema.parse(JSON.parse(read("out/export-meta.json")));
  expect(meta.blobManifest[0]?.sha256).toBe(hash("hi"));
  expect(meta.pages.map((p) => p.count)).toEqual([2, 1]);
  const first = pageSchema.parse(JSON.parse(raw().split("\n")[0]!)).tasks[0]!;
  expect(first.comments.map((c) => c.id)).toEqual(["z", "x"]);
  expect(first.aliases).toEqual(["A-1", "Z-1"]);
  expect(first.threads[0]?.threadId).toBe("thr_one");
  expect(audit()).toMatchObject({ blocked: false, migratedCount: 1, excludedCount: 2 });
  expect(stamps()).toEqual(before);
  const manifest = mock();
  write("manifest", manifest);
  expect(
    run(["verify-manifest", "--manifest", path("manifest"), "--export", path("out/export.ndjson")]),
  ).toMatchObject({ totalTasks: 3 });
  const db = new Database(path("cap"));
  const result = referenceStore(db as unknown as PluginDatabase, false).migrateReferences(
    JSON.stringify(manifest),
    raw(),
    false,
  );
  expect(result.changed).toBe(2);
  expect(Object.keys(result.tables)).toHaveLength(9);
  db.close();
});
test("transitive closed parents require explicit inclusion", () => {
  edit(
    "tasks",
    "UPDATE tasks SET parent_task_id='b' WHERE id='a';UPDATE tasks SET parent_task_id='c' WHERE id='b'",
  );
  dump();
  expect(audit().dependencies.map((d) => d.targetKey)).toEqual(["P-2", "P-3"]);
  expect(audit("--include-closed", "P-2").blocked).toBeTrue();
  expect(audit("--include-closed", "P-2,P-3").blocked).toBeFalse();
  expect(audit("--include-closed-parents").migratedCount).toBe(3);
});
test("Captain active predicates and resolved dependencies", () => {
  edit(
    "cap",
    `INSERT INTO issue_threads(thread_id,task_id,task_key,live_status,source,attached_at,updated_at) VALUES('thr_1','b','P-2','idle','bb',0,0),('thr_2','b','P-2','working','bb',0,0),('thr_3','b','P-2','completed','bb',0,0);
 INSERT INTO pending_adoptions(thread_id,captain_id,task_key) VALUES('thr_4','captain','P-2');
 INSERT INTO crew_reports(thread_id,task_id,task_key,notify,created_at,delivery_state) VALUES('thr_2','b','P-2',0,1,'pending');
 INSERT INTO asks(id,captain_id,task_key,kind,text,detail,asked_at) VALUES('q','c','P-2','decision','?','?',1),('s','c','P-2','ship','?','?',1);
 INSERT INTO fallbacks(failed_thread_id,captain_id,task_id,task_key,role,from_rung,from_label,skipped,created_at) VALUES('thr_f','c','b','P-2','crew',1,'x','[]',1)`,
  );
  dump();
  const { dependencies, blocked } = audit();
  expect(blocked).toBeTrue();
  expect(dependencies.map((d) => d.kind).sort()).toEqual([
    "ask",
    "fallback",
    ...Array(4).fill("pending_crew"),
    "ship_work",
  ]);
  expect(
    dependencies.every(
      (d) => d.unresolved && d.sourceTaskId === d.targetTaskId && d.sourceKey === d.targetKey,
    ),
  ).toBeTrue();
  expect(audit("--include-closed", "P-2").blocked).toBeFalse();
});
test("JSON-only Captain dependencies are re-evaluated against inclusion", () => {
  dump();
  const dep: Manifest["dependencies"][number] = {
    kind: "ask",
    sourceTaskId: "b",
    targetTaskId: "b",
    sourceKey: "P-2",
    targetKey: "P-2",
    unresolved: true,
  };
  write("deps", [dep]);
  const input = ["--captain-deps", path("deps")];
  expect(auditWithoutDb().blocked).toBeFalse();
  const blocked = auditWithoutDb(...input);
  expect(blocked.blocked).toBeTrue();
  expect(blocked.dependencies).toEqual([dep]);
  const included = auditWithoutDb(...input, "--include-closed", "P-2");
  expect(included.blocked).toBeFalse();
  expect(included.dependencies).toEqual([{ ...dep, unresolved: false }]);
});
test("report and notice comment ownership", () => {
  edit("tasks", "DELETE FROM comments WHERE id='x'");
  edit(
    "cap",
    "UPDATE crew_reports SET comment_id='x';UPDATE notices SET key='push:undeliverable:x'",
  );
  dump();
  const { errors } = audit();
  expect(errors).toContainEqual(expect.stringMatching(/comment x notices/));
  expect(errors).toContainEqual(expect.stringMatching(/comment x crew_reports/));
});
test("oversize and missing blobs", () => {
  writeFileSync(path("blobs/f/hi"), Buffer.alloc(10 * 1024 * 1024 + 1));
  edit(
    "tasks",
    "INSERT INTO attachments(id,task_id,comment_id,file_name,mime,size_bytes,blob_path,is_image,created_at) VALUES('g','a',NULL,'gone','text/plain',1,'blobs/g/gone',0,'now')",
  );
  dump();
  expect(audit().blocked).toBeTrue();
  expect(audit("--oversize-policy", "archive-note")).toMatchObject({
    blocked: false,
    archiveOnly: ["f", "g"],
  });
});
test("invalid binding exits nonzero with report and no stale plan", () => {
  dump();
  audit();
  write("teams", { P: { ...team, teamKey: "TOOLONG8" } });
  const proc = Bun.spawnSync([process.execPath, join(import.meta.dir, "cli.ts"), ...args()]);
  expect(proc.exitCode).toBe(1);
  expect(read("out/preflight.json")).toContain("invalid team");
  expect(existsSync(path("out/plan.json"))).toBeFalse();
  write("teams", {});
  expect(audit().blocked).toBeTrue();
});
test("tampering and invalid mappings fail verification", () => {
  dump();
  audit();
  const m = mock(),
    body = raw();
  expect(() => verifyManifest(m, body + " ")).toThrow("digest");
  const excluded = m.tasks[0]!,
    active = m.tasks[2]!;
  if (excluded.status !== "excluded" || active.status !== "migrated") throw Error();
  excluded.archiveLocator.index++;
  expect(() => verifyManifest(m, body)).toThrow("archiveLocator");
  excluded.archiveLocator.index--;
  active.files[0]!.attachmentId = active.issueId;
  expect(() => verifyManifest(m, body)).toThrow("duplicate");
  const fresh = mock();
  fresh.dependencies.push({
    kind: "ask",
    sourceTaskId: "a",
    targetTaskId: "a",
    sourceKey: "P-1",
    targetKey: "P-1",
    unresolved: true,
  });
  expect(() => verifyManifest(fresh, body)).toThrow("unresolved");
  fresh.dependencies = [];
  fresh.tasks[2] = {
    ...excluded,
    legacyTaskId: "a",
    legacyKey: "P-1",
    aliases: active.aliases,
    archiveLocator: { ...excluded.archiveLocator, index: 0 },
  };
  expect(() => verifyManifest(fresh, body)).toThrow("excluded active");
});

test("repeatable seal and plan, corrupted metadata invalidates the prior plan", () => {
  dump();
  const body = raw();
  audit();
  const plan = read("out/plan.json");
  dump();
  audit();
  expect(raw()).toBe(body);
  expect(read("out/plan.json")).toBe(plan);
  const meta = exportMetaSchema.parse(JSON.parse(read("out/export-meta.json")));
  meta.pages[0]!.count++;
  write("out/export-meta.json", meta);
  expect(() => audit()).toThrow("metadata mismatch");
  expect(existsSync(path("out/plan.json"))).toBeFalse();
  expect(read("out/preflight.json")).toContain("blocked");
});
test("page bounds, invalid parent chain and unsafe blob path", () => {
  const opts = [
    "export",
    "--tasks-db",
    path("tasks"),
    "--blobs-dir",
    path("blobs"),
    "--out-dir",
    path("out"),
  ];
  for (const size of ["0", "501", "1.5"])
    expect(() => run([...opts, "--page-size", size])).toThrow("page-size");
  edit("tasks", "UPDATE tasks SET parent_task_id=CASE id WHEN 'a' THEN 'b' ELSE 'a' END");
  dump();
  expect(audit("--include-closed-parents").errors.join()).toContain("cycle");
  edit("tasks", "UPDATE attachments SET blob_path='blobs/f/..'");
  expect(() => dump()).toThrow("Invalid blob path");
});
test("held and delivered work use Captain's active rules", () => {
  edit(
    "cap",
    `INSERT INTO asks(id,captain_id,task_key,kind,text,detail,asked_at,answer,answer_delivered_at) VALUES('held','c','P-2','decision','?','?',1,'yes',2),('done','c','P-3','decision','?','?',1,'yes',2);
 INSERT INTO held_answer_comments VALUES('held');
 INSERT INTO fallbacks(failed_thread_id,captain_id,task_id,task_key,role,from_rung,from_label,skipped,created_at,woke_at,held_seq,hold_released) VALUES('thr_f','c','b','P-2','crew',1,'x','[]',1,2,1,0),('thr_g','c','c','P-3','crew',1,'x','[]',1,2,2,1)`,
  );
  dump();
  expect(audit().dependencies.map((d) => d.targetKey)).toEqual(["P-2", "P-2"]);
  expect(audit("--include-closed", "P-2").blocked).toBeFalse();
});

for (const copied of [true, false]) {
  test(`preflight rehashes ${copied ? "copied" : "source"} files and detects deletion`, () => {
    dump(...(copied ? ["--copy-blobs"] : []));
    const blob = path(copied ? "out/blobs/f/hi" : "blobs/f/hi");
    expect(audit().blocked).toBeFalse();
    writeFileSync(blob, "ho");
    for (const state of ["changed", "deleted"]) {
      if (state === "deleted") rmSync(blob);
      const report = audit();
      expect(report.blocked).toBeTrue();
      expect(report.attachments).toEqual([
        { key: "P-1", id: "f", missingBlob: true, oversize: false },
      ]);
      expect(existsSync(path("out/plan.json"))).toBeFalse();
      expect(audit("--oversize-policy", "archive-note")).toMatchObject({
        blocked: false,
        archiveOnly: ["f"],
      });
    }
  });
}

test("excluded notice needs crew report ownership just as in Captain dry-run", () => {
  edit(
    "tasks",
    "INSERT INTO comments(id,task_id,kind,author_name,body,created_at) VALUES('closed','b','user','X','hello','now')",
  );
  dump();
  audit();
  const manifest = JSON.stringify(mock());
  edit("cap", "INSERT INTO notices(key,first_seen) VALUES('health:report:closed',1)");
  const db = new Database(path("cap"));
  try {
    const store = referenceStore(db as unknown as PluginDatabase, false);
    const dryRun = () => store.migrateReferences(manifest, raw(), false);
    expect(dryRun).toThrow("orphan or ambiguous notices");
    const report = audit();
    expect(report.blocked).toBeTrue();
    expect(report.errors.join()).toContain("notices");
    expect(existsSync(path("out/plan.json"))).toBeFalse();
    expect(audit("--include-closed", "P-2").blocked).toBeFalse();
    db.exec(
      "INSERT INTO crew_reports(thread_id,task_id,task_key,comment_id,notify,created_at,delivery_state) VALUES('thr_b','b','P-2','closed',0,1,'delivered')",
    );
    expect(audit().blocked).toBeFalse();
    expect(dryRun().changed).toBe(4);
  } finally {
    db.close();
  }
});

test("interrupted upload remains missing even with a pending file", () => {
  edit("tasks", "UPDATE attachments SET blob_path='blobs/pending/hi'");
  mkdirSync(path("blobs/pending"));
  writeFileSync(path("blobs/pending/hi"), "hi");
  dump("--copy-blobs");
  expect(
    exportMetaSchema.parse(JSON.parse(read("out/export-meta.json"))).blobManifest[0],
  ).toMatchObject({ missingBlob: true, sha256: null, blobPath: "blobs/pending/hi" });
  expect(audit().blocked).toBeTrue();
  expect(audit("--oversize-policy", "archive-note")).toMatchObject({
    blocked: false,
    archiveOnly: ["f"],
  });
  for (const suffix of ["", ".", "..", "../hi", "nested/hi", "..\\hi", "   "]) {
    edit("tasks", `UPDATE attachments SET blob_path='blobs/pending/${suffix}'`);
    expect(() => dump()).toThrow("Invalid blob path");
  }
});

test("copied blobs allow a symlinked export parent but reject links in the backup", () => {
  mkdirSync(path("actual"));
  symlinkSync("actual", path("alias"));
  const base = path("alias/backup");
  run([
    "export",
    "--tasks-db",
    path("tasks"),
    "--blobs-dir",
    path("blobs"),
    "--out-dir",
    base,
    "--copy-blobs",
  ]);
  const check = () =>
    run([
      "preflight",
      "--export",
      join(base, "export.ndjson"),
      "--export-meta",
      join(base, "export-meta.json"),
      "--team-map",
      path("teams"),
    ]);
  expect(check()).toMatchObject({ blocked: false });
  const blob = join(base, "blobs/f/hi");
  rmSync(blob);
  symlinkSync(path("blobs/f/hi"), blob);
  expect(check).toThrow("Unexpected blob link");
  expect(existsSync(join(base, "plan.json"))).toBeFalse();
});

test("legacy embedded C1 characters survive copying and hashing while ASCII controls fail", () => {
  const name = "a\u0085b";
  const blobPath = "blobs/f/" + name;
  renameSync(path("blobs/f/hi"), path(blobPath));
  edit("tasks", `UPDATE attachments SET file_name='${name}',blob_path='${blobPath}'`);
  dump("--copy-blobs");
  expect(read("out/" + blobPath)).toBe("hi");
  const page = pageSchema.parse(JSON.parse(raw().split("\n")[0]!));
  expect(page.tasks[0]?.attachments[0]).toMatchObject({
    fileName: name,
    blobPath,
    sha256: hash("hi"),
  });
  expect(audit().blocked).toBeFalse();
  for (const code of [31, 127]) {
    edit("tasks", `UPDATE attachments SET blob_path='blobs/f/a'||char(${code})||'b'`);
    expect(() => dump()).toThrow("Invalid blob path");
  }
});

test("sealed export through linear migrate apply passes Captain dry-run", async () => {
  const { migrateApply } = await import("../../plugins/linear-agent/src/server/migrate.ts");
  const { fake } = await import("../../plugins/linear-agent/test/migration-fake.ts");
  dump("--copy-blobs");
  expect(audit().blocked).toBeFalse();
  const result = await migrateApply(fake(team).deps, {
    export: path("out/export.ndjson"),
    plan: path("out/plan.json"),
    checkpoint: path("checkpoint"),
    manifest: path("manifest"),
    "confirm-plan": hash(read("out/plan.json")).slice(0, 12),
    "confirm-teams": team.teamKey,
  });
  expect(result.exitCode, result.stderr).toBe(0);
  expect(verifyManifest(JSON.parse(read("manifest")), raw())).toMatchObject({ totalTasks: 3 });
});
