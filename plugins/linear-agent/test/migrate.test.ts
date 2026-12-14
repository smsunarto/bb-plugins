import { afterEach, expect, test } from "vitest";
import { randomUUID, createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { migrate, migrateApply } from "../src/server/migrate.ts";
import {
  checkpointSchema,
  manifestSchema,
  type Task,
  type Plan,
} from "../src/server/migrate-schema.ts";
import { fake } from "./migration-fake.ts";
const hash = (v: string) => createHash("sha256").update(v).digest("hex");
const team = { organizationId: randomUUID(), teamId: randomUUID(), teamKey: "BB" };
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function fixture(change?: (t: Task, parent: Task) => void) {
  const root = mkdtempSync(join(process.env.BB_THREAD_STORAGE ?? tmpdir(), "linear-"));
  dirs.push(root);
  const path = (name: string) => join(root, name);
  const file = path("blobs/f/x");
  mkdirSync(path("blobs/f"), { recursive: true });
  writeFileSync(file, "hi");
  const parent: Task = {
    projectId: "p",
    projectKey: "P",
    projectName: "Project",
    linkedBbProjectId: null,
    id: "p",
    key: "P-1",
    aliases: [],
    parentId: null,
    status: "todo",
    title: " ",
    description: "desc",
    priority: "urgent",
    dueDate: "2024-02-29T00:00:00Z",
    position: 3,
    createdAt: "",
    updatedAt: "",
    statusChangedAt: null,
    comments: [],
    attachments: [],
    threads: [],
  };
  const thread = {
    id: "t",
    threadId: "t/1",
    presetName: "preset",
    title: "",
    liveStatus: "",
    attachedAt: "",
  };
  const f = {
    id: "f",
    commentId: "c",
    fileName: " x ",
    mime: "bad mime",
    sizeBytes: 2,
    blobPath: "blobs/f/x",
    sha256: hash("hi"),
    oversize: false,
    missingBlob: false,
  };
  const child: Task = {
    ...parent,
    id: "a",
    key: "P-2",
    parentId: "p",
    position: 1,
    dueDate: "2023-02-29",
    comments: [
      {
        id: "c",
        authorName: "",
        kind: "user",
        createdAt: "now",
        body: " ",
        presetName: null,
        threadId: null,
      },
    ],
    attachments: [f, { ...f, id: "g", missingBlob: true, sha256: null }],
    threads: [thread, { ...thread, id: "r", threadId: "gone" }],
  };
  change?.(child, parent);
  const tasks = [child, parent],
    line = JSON.stringify({ page: 1, tasks }),
    raw = line + "\n";
  const seal = {
    pages: [{ page: 1, count: 2, digest: hash(line) }],
    pageCount: 1,
    totalTasks: 2,
    digest: hash(raw),
  };
  const plan: Plan = {
    version: 1,
    export: seal,
    migrated: tasks.map((t) => ({
      organizationId: team.organizationId,
      teamId: team.teamId,
      teamKey: team.teamKey,
      legacyTaskId: t.id,
      legacyKey: t.key,
      legacyProject: "P",
      legacyProjectId: "p",
      aliases: [],
    })),
    excluded: [],
    archiveOnly: ["g"],
    dependencies: [],
  };
  const meta = { ...seal, blobsDir: "blobs", projects: [], blobManifest: [] };
  const options = {
    export: path("export.ndjson"),
    checkpoint: path("cp"),
    manifest: path("manifest"),
    plan: path("plan"),
    "confirm-plan": "",
    "confirm-teams": "BB",
  };
  const store = () => {
    writeFileSync(options.plan, JSON.stringify(plan));
    options["confirm-plan"] = hash(JSON.stringify(plan)).slice(0, 12);
    writeFileSync(path("export-meta.json"), JSON.stringify(meta));
  };
  store();
  writeFileSync(options.export, raw);
  const server = fake(team);
  const base = { checkpoint: options.checkpoint, plan: options.plan };
  const apply = (signal?: AbortSignal, wait = 0) =>
    migrateApply(server.deps, { ...options, "max-wait-ms": wait }, signal);
  const quarantine = (token = options["confirm-plan"]) =>
    migrate(server.deps, { ...base, "confirm-quarantine": token });
  const status = () => migrate(server.deps, base);
  const cp = () => checkpointSchema.parse(JSON.parse(readFileSync(options.checkpoint, "utf8")));
  return { ...server, store, meta, file, plan, options, apply, quarantine, status, cp };
}
test("projection, checkpoint and manifest", async () => {
  const x = fixture();
  const result = await x.apply();
  expect(result.stderr).toBe("");
  expect(result.exitCode).toBe(0);
  const cp = x.cp();
  for (const path of [x.options.checkpoint, x.options.manifest])
    expect(statSync(path).mode & 0o777).toBe(0o600);
  const manifest = manifestSchema.parse(JSON.parse(readFileSync(x.options.manifest, "utf8")));
  expect(x.issues[0]?.fields).toEqual({
    title: "P-1",
    description: "desc",
    dueDate: "2024-02-29",
    sortOrder: 3,
    parentId: null,
    priority: 1,
    stateId: x.destinations.todo,
  });
  expect(x.issues[1]?.fields).toMatchObject({ parentId: cp.issues.p!.id, dueDate: null });
  expect(x.comments[0]?.body).toBe("Imported from P-2, user, now");
  expect(x.comments[1]?.body).toContain(cp.exportDigest);
  expect(x.comments[1]?.body).toContain('"reason":"missingBlob"');
  expect(x.uploads).toEqual([
    {
      organizationId: team.organizationId,
      teamId: team.teamId,
      filename: "x",
      contentType: "application/octet-stream",
      base64: "aGk=",
    },
  ]);
  expect(x.attachments[0]).toMatchObject({
    url: cp.files.f!.assetUrl,
    title: "x",
    metadata: { sha256: hash("hi"), size: 2, bbCommentId: cp.comments.c!.id },
  });
  expect(x.attachments[1]).toMatchObject({
    title: "bb thread",
    url: "https://bb.test/projects/proj%2F1/threads/t%2F1",
    metadata: { bbKind: "thread", bbThreadId: "t/1", bbVersion: 1, bbPresetName: "preset" },
  });
  expect(manifest.tasks[0]).toMatchObject({
    comments: [{ origin: "unproven", legacyCommentId: "c" }],
    files: [{ legacyFileId: "f" }],
  });
  expect(JSON.parse((await x.status()).stdout)).toMatchObject({
    complete: true,
    threads: { confirmed: 1, unresolvable: 1 },
    files: { archived: 1, confirmed: 1 },
  });
  expect((await x.apply()).exitCode).toBe(0);
  expect(x.calls).toEqual(["issue", "issue", "comment", "upload", "file", "note", "thread"]);
  cp.issues.p!.id = "AAAAAAAA-AAAA-4AAA-AAAA-AAAAAAAAAAAA";
  expect(checkpointSchema.safeParse(cp).success).toBe(false);
});
for (const landed of [true, false])
  test.each(["issue", "comment", "note", "upload", "file", "thread"])(
    "unknown %s landed=" + landed,
    async (stop) => {
      const x = fixture();
      Object.assign(x.control, { stop, landed });
      expect((await x.apply()).exitCode).toBe(1);
      expect(existsSync(x.options.manifest)).toBe(false);
      const before = x.cp();
      expect((await x.status()).stdout).toContain("unknown_outcome");
      expect((await x.apply()).exitCode).toBe(0);
      expect(x.issues.map((i) => i.id)).toEqual([before.issues.p!.id, before.issues.a!.id]);
      expect(x.comments.map((i) => i.id)).toEqual([
        before.comments.c!.id,
        before.archiveNotes.a!.id,
      ]);
      expect(x.attachments).toHaveLength(2);
      expect(x.uploads).toHaveLength(stop === "upload" && landed ? 2 : 1);
    },
  );
test.each([
  "workspace",
  "map",
  "team",
  "confirm",
  "teams",
  "page",
  "digest",
  "count",
  "newline",
  "missing",
  "symlink",
  "size",
  "hash",
  "url",
  "parent",
  "cycle",
  "cross",
  "oversize",
  "dependencies",
  "checkpoint",
])("no mutations on %s", async (problem) => {
  const x = fixture((t, p) => {
    if (problem === "parent") t.parentId = "absent";
    if (problem === "cycle") p.parentId = t.id;
    if (problem === "oversize") t.attachments[0]!.sizeBytes = 10485761;
  });
  x.control.grant = problem;
  if (problem === "cross") x.plan.migrated[0]!.teamId = randomUUID();
  if (problem === "page") x.meta.pages[0]!.page++;
  if (problem === "count") x.plan.export.pages[0]!.count++;
  if (problem === "digest") x.meta.digest = hash("bad");
  if (problem === "dependencies")
    x.plan.dependencies.push({
      kind: "ask",
      sourceKey: "P-1",
      targetKey: "P-2",
      sourceTaskId: "p",
      targetTaskId: "a",
      unresolved: true,
    });
  x.store();
  if (problem === "checkpoint") {
    x.control.room = 0;
    await x.apply();
    x.control.room = 50;
    writeFileSync(x.options.checkpoint, JSON.stringify({ ...x.cp(), planDigest: hash("other") }));
  }
  if (problem === "confirm") x.options["confirm-plan"] = "no";
  if (problem === "teams") x.options["confirm-teams"] = "B";
  if (problem === "newline")
    writeFileSync(x.options.export, readFileSync(x.options.export, "utf8").trim());
  if (problem === "missing" || problem === "symlink") rmSync(x.file);
  if (problem === "symlink") symlinkSync(x.options.export, x.file);
  if (problem === "size") writeFileSync(x.file, "tiny");
  if (problem === "hash") writeFileSync(x.file, "no");
  if (problem === "url") x.deps.appUrl = () => "http://bb.test";
  expect((await x.apply()).exitCode).toBe(1);
  expect(x.calls).toEqual([]);
});
test.each(["abort", "reserve", "rate_limited"])("pause and resume %s", async (reason) => {
  const x = fixture(),
    controller = new AbortController();
  if (reason === "abort") x.control.onWrite = () => controller.abort();
  if (reason === "reserve") x.control.room = 9;
  if (reason === "rate_limited") Object.assign(x.control, { stop: "issue", code: reason });
  expect((await x.apply(controller.signal)).exitCode).toBe(reason === "abort" ? 130 : 2);
  expect(existsSync(x.options.manifest)).toBe(false);
  expect(x.calls.length).toBeLessThanOrEqual(1);
  x.control.room = 100;
  expect((await x.apply()).exitCode).toBe(0);
});
test("wait within budget, transient thread error resumes", async () => {
  const x = fixture(),
    get = x.deps.getThread;
  Object.assign(x.control, { stop: "issue", code: "rate_limited" });
  x.deps.getThread = async () => {
    throw Error("offline");
  };
  expect((await x.apply(undefined, 10)).stderr).toContain("offline");
  x.deps.getThread = get;
  expect((await x.apply()).exitCode).toBe(0);
});
test("wrong team blocks unknown retry", async () => {
  const x = fixture();
  Object.assign(x.control, { stop: "issue", grant: "wrong" });
  await x.apply();
  expect((await x.apply()).exitCode).toBe(1);
  expect(x.calls).toEqual(["issue"]);
});
test.each(["confirmed", "present", "absent"])("resumable quarantine %s", async (kind) => {
  const x = fixture();
  if (kind !== "confirmed") Object.assign(x.control, { stop: "issue", landed: kind === "present" });
  await x.apply();
  expect((await x.quarantine("bad")).exitCode).toBe(1);
  expect(x.archives).toEqual([]);
  x.control.stop = "archive";
  expect((await x.quarantine()).exitCode).toBe(2);
  expect((await x.quarantine()).exitCode).toBe(0);
  expect((await x.quarantine()).exitCode).toBe(0);
  expect(x.archives).toHaveLength(x.issues.length);
  expect(x.cp().issues.p!.state).toBe("quarantined");
  expect((await x.apply()).exitCode).toBe(1);
});
test.each(["comment", "file", "thread"])("finds %s past an empty first page", async (stop) => {
  const x = fixture();
  Object.assign(x.control, { stop, landed: true, paginate: true });
  expect((await x.apply()).exitCode).toBe(1);
  expect((await x.apply()).exitCode).toBe(0);
  expect(x.calls.filter((kind) => kind === stop)).toHaveLength(1);
});
test("observed upstream reserve stops writes even with local capacity", async () => {
  const x = fixture();
  x.control.lowBudget = true;
  expect((await x.apply()).exitCode).toBe(2);
  expect(x.calls).toEqual([]);
  x.control.lowBudget = false;
  expect((await x.apply()).exitCode).toBe(0);
});
test("intent is on disk before each mutation", async () => {
  const x = fixture();
  const intents: string[][] = [];
  x.control.onWrite = () => {
    const cp = x.cp();
    intents.push(
      [cp.issues, cp.comments, cp.files, cp.archiveNotes, cp.threads].flatMap((rows) =>
        Object.entries(rows)
          .filter(([, v]) => v.state === "unknown_outcome")
          .map(([id]) => id),
      ),
    );
  };
  expect((await x.apply()).exitCode).toBe(0);
  expect(intents).toEqual([["p"], ["a"], ["c"], ["f"], ["f"], ["a"], ["t"]]);
});
