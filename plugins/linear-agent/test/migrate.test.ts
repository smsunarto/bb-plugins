import { afterEach, expect, test } from "vite-plus/test";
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
import { dirname, join } from "node:path";
import { migrate, migrateApply } from "../src/server/migrate.ts";
import {
  checkpointSchema,
  manifestSchema,
  type Task,
  type Plan,
} from "../src/server/migrate-schema.ts";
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
test.each([
  ["workspace", "missing_grant"],
  ["map", "invalid_state_map"],
  ["team", "Team mismatch"],
  ["confirm", "Confirmation mismatch"],
  ["teams", "Confirmation mismatch"],
  ["page", "Export seal mismatch"],
  ["digest", "Export digest mismatch"],
  ["count", "Export seal mismatch"],
  ["newline", "Missing export trailing newline"],
  ["missing", "ENOENT"],
  ["symlink", "Unsafe blob path f"],
  ["size", "Blob size mismatch f"],
  ["hash", "Blob digest mismatch f"],
  ["url", "HTTPS app URL required"],
  ["parent", "Invalid parent P-2"],
  ["cycle", "Parent cycle"],
  ["cross", "Invalid parent P-2"],
  ["oversize", "Oversize blob f"],
  ["dependencies", "unresolved dependencies"],
  ["checkpoint", "Checkpoint mismatch"],
])("no mutations on %s", async (problem, reason) => {
  const large = problem === "oversize" ? Buffer.alloc(10485761) : null;
  const x = fixture((t, p) => {
    if (problem === "parent") t.parentId = "absent";
    if (problem === "cycle") p.parentId = t.id;
    if (large)
      Object.assign(t.attachments[0]!, {
        oversize: true,
        sizeBytes: large.length,
        sha256: hash(large),
      });
  });
  x.control.grant = problem;
  if (large) writeFileSync(x.file, large);
  if (problem === "cross") {
    const other = randomUUID();
    x.plan.migrated[0]!.teamId = other;
    const teams = x.handlers.dataTeams;
    x.handlers.dataTeams = () => {
      const result = teams();
      result.value.nodes.push({ id: other, key: team.teamKey });
      return result;
    };
  }
  if (problem === "page") x.meta.pages = [{ ...x.meta.pages[0]!, page: 2 }];
  if (problem === "count") x.plan.export.pages = [{ ...x.plan.export.pages[0]!, count: 3 }];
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
  if (problem === "newline") {
    const raw = readFileSync(x.options.export, "utf8").slice(0, -1);
    writeFileSync(x.options.export, raw);
    x.meta.digest = x.plan.export.digest = hash(raw);
    x.store();
  }
  if (problem === "missing" || problem === "symlink") rmSync(x.file);
  if (problem === "symlink") {
    writeFileSync(x.file + "-copy", "hi");
    symlinkSync(x.file + "-copy", x.file);
  }
  if (problem === "size") writeFileSync(x.file, "tiny");
  if (problem === "hash") writeFileSync(x.file, "no");
  if (problem === "url") x.deps.appUrl = () => "http://bb.test";
  const result = await x.apply();
  expect(result.exitCode).toBe(1);
  expect(result.stderr).toContain(reason);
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

test.each([true, false])("lost archive response, landed=%s", async (landed) => {
  const x = fixture();
  expect((await x.apply()).exitCode).toBe(0);
  const archive = x.deps.data.archive;
  x.deps.data.archive = async (target, ctx) => {
    expect(x.cp().issues.p!.state).toBe("quarantining");
    if (landed) await archive(target, ctx);
    throw { ok: false, code: "unknown_outcome", retryable: false, retryAfterMs: null };
  };
  expect((await x.quarantine()).stderr).toContain("unknown_outcome");
  expect(JSON.parse((await x.status()).stdout)).toMatchObject({
    complete: false,
    issues: { quarantining: 1, confirmed: 1 },
  });
  rmSync(x.options.manifest);
  expect((await x.apply()).stderr).toContain("Quarantined checkpoint");
  expect(existsSync(x.options.manifest)).toBe(false);
  x.deps.data.archive = archive;
  expect((await x.quarantine()).exitCode).toBe(0);
  expect(x.archives).toEqual([x.cp().issues.p!.id, x.cp().issues.a!.id]);
  expect(JSON.parse((await x.status()).stdout)).toMatchObject({
    complete: false,
    issues: { quarantined: 2 },
  });
});
test("fresh checkpoint cannot replace a manifest", async () => {
  const x = fixture();
  expect((await x.apply()).exitCode).toBe(0);
  const manifest = readFileSync(x.options.manifest);
  x.options.checkpoint += "2";
  x.calls.length = 0;
  expect((await x.apply()).stderr).toContain("Existing manifest");
  expect(x.calls).toEqual([]);
  expect(existsSync(x.options.checkpoint)).toBe(false);
  expect(readFileSync(x.options.manifest)).toEqual(manifest);
});
for (const output of ["checkpoint", "manifest"] as const)
  test.each(["root", "file", "new", "alias"])(
    "reject " + output + " overlapping blobs via %s",
    async (kind) => {
      const x = fixture();
      const root = join(x.file, "../..");
      const alias = root + "-alias";
      symlinkSync(root, alias, "dir");
      const paths: Record<string, string> = {
        root,
        file: x.file,
        new: join(root, "out"),
        alias: join(alias, "f", "out"),
      };
      x.options[output] = paths[kind]!;
      const result = await x.apply();
      expect(result.stderr).toContain("Output overlaps blobs directory");
      expect(x.calls).toEqual([]);
      expect(readFileSync(x.file, "utf8")).toBe("hi");
      expect(existsSync(join(root, "out"))).toBe(false);
      expect(existsSync(join(root, "f", "out"))).toBe(false);
    },
  );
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
test.each(["identifier", "issueUrl", "fileId", "assetUrl", "threadId", "threadUrl"])(
  "reject checkpoint missing %s",
  async (key) => {
    const x = fixture();
    await x.apply();
    const cp = x.cp();
    if (key === "identifier") delete cp.issues.p!.identifier;
    if (key === "issueUrl") delete cp.issues.p!.url;
    if (key === "fileId") delete cp.files.f!.attachmentId;
    if (key === "assetUrl") cp.files.f = { state: "uploaded" };
    if (key === "threadId") delete cp.threads.t!.attachmentId;
    if (key === "threadUrl") delete cp.threads.t!.url;
    writeFileSync(x.options.checkpoint, JSON.stringify(cp));
    expect(checkpointSchema.safeParse(cp).success).toBe(false);
    expect((await x.status()).exitCode).toBe(1);
    x.calls.length = 0;
    expect((await x.apply()).exitCode).toBe(1);
    expect(x.calls).toEqual([]);
  },
);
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
test.each([
  ["2024-02-29T99:99garbage", null],
  ["2024-02-29T20:05:30-08:00", "2024-02-29"],
  ["2024-02-29", "2024-02-29"],
])("validate date %s", async (value, expected) => {
  const x = fixture((t) => {
    t.dueDate = value;
  });
  expect((await x.apply()).exitCode).toBe(0);
  expect(x.issues[1]!.fields.dueDate).toBe(expected);
});
test("timer can abort during blob validation before checkpoint or grants", async () => {
  const bytes = Buffer.alloc(10485760);
  const x = fixture((t) =>
    Object.assign(t.attachments[0]!, { sizeBytes: bytes.length, sha256: hash(bytes) }),
  );
  writeFileSync(x.file, bytes);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 0);
  try {
    expect((await x.apply(controller.signal)).exitCode).toBe(130);
    expect(existsSync(x.options.checkpoint)).toBe(false);
    expect(x.calls).toEqual([]);
  } finally {
    clearTimeout(timer);
  }
});

test.each(["both", "checkpoint", "manifest", "cross-role"])(
  "concurrent different plans cannot share %s outputs",
  async (mode) => {
    const x = fixture();
    const raw = readFileSync(x.options.plan, "utf8") + "\n";
    const next = {
      ...x.options,
      plan: x.options.plan + "2",
      "confirm-plan": hash(raw).slice(0, 12),
    };
    writeFileSync(next.plan, raw);
    const alias = join(dirname(x.options.plan), "alias");
    symlinkSync(dirname(x.options.plan), alias, "dir");
    if (mode !== "both") {
      next.checkpoint = join(alias, mode === "checkpoint" ? "cp" : "other-cp");
      next.manifest = join(
        alias,
        mode === "manifest" ? "manifest" : mode === "cross-role" ? "cp" : "other-manifest",
      );
    }
    const [first, second] = await Promise.all([x.apply(), migrateApply(x.deps, next)]);
    expect([first.exitCode, second.exitCode]).toEqual([0, 1]);
    expect(second.stderr).toContain("Migration already running");
    expect((await x.apply()).exitCode).toBe(0);
    expect(x.issues.map((i) => i.id)).toEqual([x.cp().issues.p!.id, x.cp().issues.a!.id]);
  },
);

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
test.each([".", "..", "", "trailing/"])("reject degenerate output basename %s", async (name) => {
  const x = fixture();
  x.options.manifest = dirname(x.options.plan) + "/" + name;
  expect((await x.apply()).stderr).toContain("Invalid output basename");
  expect(x.calls).toEqual([]);
});
