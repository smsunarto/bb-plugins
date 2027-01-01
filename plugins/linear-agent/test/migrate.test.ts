import { afterEach, expect, test } from "vite-plus/test";
import { randomUUID, createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { migrate, migrateApply } from "../src/server/migrate.ts";
import { checkpointSchema, type Task, type Plan } from "../src/server/migrate-schema.ts";
import { fake } from "./migration-fake.ts";
const hash = (v: string | Buffer) => createHash("sha256").update(v).digest("hex");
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
for (const landed of [true, false])
  test.each(["issue", "comment", "note", "upload", "file", "thread"])(
    "unknown %s landed=" + landed,
    async (stop) => {
      const x = fixture();
      Object.assign(x.control, { stop, landed });
      expect((await x.apply()).exitCode).toBe(1);
      expect(existsSync(x.options.manifest)).toBe(false);
      const before = x.cp();
      const status = JSON.parse((await x.status()).stdout);
      expect(status.complete).toBe(false);
      expect(status.unknown_outcome).toEqual({
        issues: stop === "issue" ? ["p"] : [],
        comments: stop === "comment" ? ["c"] : [],
        files: ["upload", "file"].includes(stop) ? ["f"] : [],
        threads: stop === "thread" ? ["t"] : [],
        archiveNotes: stop === "note" ? ["a"] : [],
      });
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
test("a later workspace cannot replenish another workspace's exhausted budget", async () => {
  const x = fixture((t) => {
    t.parentId = null;
  });
  const second = randomUUID();
  x.plan.migrated[1]!.organizationId = second;
  x.store();
  const workspaces = x.handlers.dataWorkspaces;
  x.handlers.dataWorkspaces = () => {
    const result = workspaces();
    result.value.organizations.push({ id: second, scopes: ["read", "write"] });
    return result;
  };
  const stateMap = x.handlers.dataStateMap;
  const seen: string[] = [];
  x.handlers.dataStateMap = (input, ctx) => {
    seen.push(input.organizationId);
    ctx.observe(
      "states",
      new Headers({
        "x-ratelimit-requests-remaining": input.organizationId === second ? "500" : "15",
      }),
    );
    return stateMap(input, ctx);
  };
  expect((await x.apply()).exitCode).toBe(2);
  expect(seen).toEqual([team.organizationId, second]);
  expect(x.calls).toEqual([]);
});
test("empty sealed export emits empty manifest", async () => {
  const x = fixture();
  const empty = { digest: hash(""), pages: [], pageCount: 0, totalTasks: 0 };
  Object.assign(x.meta, empty);
  Object.assign(x.plan, { export: empty, migrated: [], archiveOnly: [] });
  writeFileSync(x.options.export, "");
  x.options["confirm-teams"] = "";
  x.store();
  expect((await x.apply()).exitCode).toBe(0);
  expect(JSON.parse(readFileSync(x.options.manifest, "utf8"))).toMatchObject({
    tasks: [],
    export: empty,
  });
  expect(x.calls).toEqual([]);
});

test("resolve symlinks before .. when reserving and validating outputs", async () => {
  const x = fixture();
  const root = dirname(x.options.plan);
  mkdirSync(join(root, "sub"));
  mkdirSync(join(root, "other"));
  symlinkSync(join(root, "sub"), join(root, "other", "alias"), "dir");
  // Keep .. intact for the OS to resolve after following alias.
  const parent = root + "/other/alias/../";
  const raw = readFileSync(x.options.plan, "utf8") + "\n";
  const next = {
    ...x.options,
    plan: x.options.plan + "2",
    "confirm-plan": hash(raw).slice(0, 12),
    checkpoint: parent + "cp",
    manifest: parent + "manifest",
  };
  writeFileSync(next.plan, raw);
  const results = await Promise.all([x.apply(), migrateApply(x.deps, next)]);
  expect(results.map((r) => r.exitCode)).toEqual([0, 1]);
  expect(results[1].stderr).toContain("Migration already running");
  expect(x.issues).toHaveLength(2);
  expect(Object.keys(x.cp().issues)).toHaveLength(2);
  const overlap = await migrateApply(x.deps, { ...x.options, manifest: parent + "cp" });
  expect(overlap.stderr).toContain("Overlapping paths");
});
