import { afterEach, expect, spyOn, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import * as fsPromises from "node:fs/promises";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createFakePluginHost,
  makeHostResponse,
  makeThreadResponse,
} from "@get-bb/plugin-sdk/testing";
import { experimental_createHostEntryHarness } from "@get-bb/plugin-sdk/testing/host";
import { publishesSettled } from "./catalog/publish.ts";
import { treeSha } from "./catalog/tree.ts";
import hostEntry from "./host.ts";
import plugin from "./server/server.ts";
import {
  openReadOnlySqlite,
  parseLegacyRules,
  planMigration,
  readLegacySqlite,
  runMigration,
} from "./source/migrate.ts";
import { isReadOnlyRefusal } from "./shared/block.ts";
import { ANYWHERE } from "./shared/rules.ts";
import { syncHostMethods } from "./sync/host-contract.ts";
import {
  conflictPathFor,
  isSafeSyncPath,
  MAX_SYNC_FILE_BYTES,
  MAX_SYNC_PATH_BYTES,
  readSyncFile,
  sha256Bytes,
  SymlinkRefusedError,
} from "./sync/paths.ts";

/** Disposers for plugin and host instances, run newest first. */
const cleanup: Array<() => unknown> = [];
/** Temp dirs, removed only after every disposer has run. */
const tempDirs: string[] = [];

// Every instance is disposed, and so has drained its publish, before any temp dir goes:
// a publish still running would create read-only skill trees behind `chmod -R` and fail `rm`.
afterEach(async () => {
  const errors: unknown[] = [];
  for (const fn of cleanup.splice(0).reverse()) {
    try {
      await fn();
    } catch (error) {
      errors.push(error);
    }
  }
  for (const dir of tempDirs.splice(0)) {
    try {
      await removeTree(dir);
    } catch (error) {
      errors.push(error);
    }
  }
  if (errors.length > 0) throw new AggregateError(errors, "test cleanup failed");
});

async function removeTree(dir: string) {
  // Published skill trees are read-only (0o555/0o444); make them writable before removing.
  const chmod = spawnSync("chmod", ["-R", "u+w", dir], { encoding: "utf8" });
  if (chmod.status !== 0) throw new Error(`chmod -R u+w ${dir} failed: ${chmod.stderr}`);
  await rm(dir, { recursive: true, force: true });
}

async function makeTemp(prefix: string) {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function writeText(filePath: string, content: string) {
  await mkdir(dirname(filePath), { recursive: true });
  await writeFile(filePath, content, "utf8");
}

const bunSqlite = "bun:sqlite";
const { Database } = (await import(bunSqlite)) as {
  Database: new (path: string) => {
    exec(sql: string): void;
    prepare(sql: string): { run(...params: unknown[]): void };
    close(): void;
  };
};

function createLegacyDb(dbPath: string, extra?: (db: InstanceType<typeof Database>) => void) {
  const db = new Database(dbPath);
  db.exec(`
    CREATE TABLE catalog_revisions (rev INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, actor TEXT NOT NULL, summary TEXT NOT NULL);
    CREATE TABLE instruction_docs (id TEXT PRIMARY KEY, name TEXT NOT NULL, body TEXT NOT NULL, enabled INTEGER NOT NULL, position INTEGER NOT NULL, origin TEXT NOT NULL, rev INTEGER NOT NULL);
    CREATE TABLE skills (name TEXT PRIMARY KEY, description TEXT NOT NULL, enabled INTEGER NOT NULL, origin TEXT NOT NULL, tree_sha TEXT NOT NULL, rev INTEGER NOT NULL);
    CREATE TABLE skill_files (skill TEXT NOT NULL, path TEXT NOT NULL, executable INTEGER NOT NULL, sha256 TEXT NOT NULL, bytes BLOB NOT NULL, PRIMARY KEY (skill, path));
    CREATE TABLE catalog_deleted (kind TEXT NOT NULL, key TEXT NOT NULL, name TEXT NOT NULL, rev INTEGER NOT NULL, at INTEGER NOT NULL, payload TEXT NOT NULL, PRIMARY KEY (kind, key));
  `);
  const skillMd = Buffer.from("---\nname: alpha\ndescription: Alpha\n---\n\nBody\n", "utf8");
  const files = [{ path: "SKILL.md", executable: false, sha256: sha256Bytes(skillMd) }];
  db.prepare("INSERT INTO instruction_docs VALUES (?, ?, ?, ?, ?, ?, ?)").run(
    "doc_1",
    "Doc One",
    "Doc 1 body.",
    1,
    0,
    "{}",
    1,
  );
  db.prepare("INSERT INTO instruction_docs VALUES (?, ?, ?, ?, ?, ?, ?)").run(
    "doc_2",
    "Doc Two",
    "Doc 2 body.",
    1,
    1,
    "{}",
    1,
  );
  db.prepare("INSERT INTO skills VALUES (?, ?, ?, ?, ?, ?)").run(
    "alpha",
    "Alpha",
    1,
    "{}",
    treeSha(files),
    1,
  );
  db.prepare("INSERT INTO skill_files VALUES (?, ?, ?, ?, ?)").run(
    "alpha",
    "SKILL.md",
    0,
    files[0]!.sha256,
    skillMd,
  );
  extra?.(db);
  db.close();
}

// #1: Truncated, symlinked, or oversized entries in walkSyncTree must NEVER trigger mass deletion.
test("#1: symlinked dir, oversized file, or truncated mirror walk never deletes server files", async () => {
  const serverDataDir = await makeTemp("safety-1-server-");
  const hostDataDir = await makeTemp("safety-1-host-");
  const outsideDir = await makeTemp("safety-1-outside-");
  const machine = experimental_createHostEntryHarness(hostEntry, {
    experimental_paths: { dataDir: hostDataDir, tempDir: join(hostDataDir, "tmp") },
  });
  cleanup.push(() => machine.experimental_dispose());

  let forceTruncated = false;
  const { bb, harness } = createFakePluginHost({
    pluginId: "agent-instructions",
    dataDir: serverDataDir,
    experimental_callHostRpc: async (call) => {
      const res = (await machine.experimental_call(call.method as never, call.input as never)) as
        | Record<string, unknown>
        | undefined;
      if (
        forceTruncated &&
        (call.method === "mirrorEnsureWatch" || call.method === "mirrorSnapshot") &&
        res
      ) {
        return { ...res, manifest: {}, truncated: true };
      }
      return res;
    },
    sdk: {
      system: { config: async () => ({ primaryHostId: "host_server" }) as never },
      hosts: {
        list: async () => [
          makeHostResponse({ id: "host_server", name: "Server", status: "connected" }),
          makeHostResponse({ id: "host_mac", name: "Mac", status: "connected" }),
        ],
      },
      providers: { list: async () => [] },
      projects: { list: async () => [] },
    },
  });
  cleanup.push(() => harness.lifecycle.dispose());
  await plugin(bb);

  const sourceDir = join(serverDataDir, "plugins/agent-instructions/source");
  const mirrorDir = join(hostDataDir, "mirror");
  await writeText(join(sourceDir, "instructions/keep.md"), "Keep me.\n");
  await writeText(
    join(sourceDir, "rules/r1.md"),
    "---\nname: Keep rule\nenabled: true\n---\n\nKeep rule.\n",
  );
  await writeText(
    join(sourceDir, "skills/alpha/SKILL.md"),
    "---\nname: alpha\ndescription: Alpha\n---\n\nKeep skill.\n",
  );

  expect((await harness.behavior.runCli(["sync"])).exitCode).toBe(0);

  // Case A: replace mirror's skills/ directory with a symlink -> server skills/alpha/SKILL.md MUST survive.
  await rm(join(mirrorDir, "skills"), { recursive: true, force: true });
  await symlink(outsideDir, join(mirrorDir, "skills"));
  await harness.behavior.runCli(["sync"]);
  expect(existsSync(join(sourceDir, "skills/alpha/SKILL.md"))).toBe(true);

  // Restore skills dir before Case B.
  await rm(join(mirrorDir, "skills"), { recursive: true, force: true });
  await mkdir(join(mirrorDir, "skills"), { recursive: true });
  await harness.behavior.runCli(["sync"]);

  // Case B: grow mirror's instructions/keep.md past MAX_SYNC_FILE_BYTES -> server keep.md MUST survive.
  await writeFile(join(mirrorDir, "instructions/keep.md"), Buffer.alloc(MAX_SYNC_FILE_BYTES + 10));
  await harness.behavior.runCli(["sync"]);
  expect(existsSync(join(sourceDir, "instructions/keep.md"))).toBe(true);

  // Case C: truncated mirror snapshot -> server rules/r1.md MUST survive.
  forceTruncated = true;
  await harness.behavior.runCli(["sync"]);
  expect(existsSync(join(sourceDir, "rules/r1.md"))).toBe(true);
});

// #2: Live server migrate CLI must not accept arbitrary --target / --source-db / --source-rules-json path flags.
test("#2: migrate CLI refuses arbitrary --target and --source-db path flags", async () => {
  const serverDataDir = await makeTemp("safety-2-server-");
  const arbitraryTarget = await makeTemp("safety-2-target-");
  const craftedDbDir = await makeTemp("safety-2-db-");
  const craftedDb = join(craftedDbDir, "payload.db");
  createLegacyDb(craftedDb);

  const { bb, harness } = createFakePluginHost({
    pluginId: "agent-instructions",
    dataDir: serverDataDir,
    sdk: {
      hosts: { list: async () => [] },
      providers: { list: async () => [] },
      projects: { list: async () => [] },
    },
  });
  cleanup.push(() => harness.lifecycle.dispose());
  await plugin(bb);

  const res = await harness.behavior.runCli([
    "migrate",
    "--source-db",
    craftedDb,
    "--target",
    arbitraryTarget,
    "--apply",
    "--force",
  ]);
  expect(res.exitCode).not.toBe(0);
  expect(existsSync(join(arbitraryTarget, "skills/alpha/SKILL.md"))).toBe(false);
});

// #3: Thread callers cannot override --host to read files from another host, and syncHostMethods has no readText.
test("#3: edit --file refuses cross-host --host override inside a thread and readText RPC is removed", async () => {
  expect("readText" in syncHostMethods).toBe(false);

  const serverDataDir = await makeTemp("safety-3-server-");
  const secretDir = await makeTemp("safety-3-secret-");
  const secretPath = join(secretDir, "id_rsa");
  await writeFile(secretPath, "PRIVATE_KEY_DATA", "utf8");

  let readCalledOnHostB = false;
  const { bb, harness } = createFakePluginHost({
    pluginId: "agent-instructions",
    dataDir: serverDataDir,
    sdk: {
      threads: {
        get: async () =>
          makeThreadResponse({ id: "thr_a", projectId: "proj_1", environmentId: "env_a" }),
      },
      environments: {
        get: async () => ({ id: "env_a", hostId: "host_a" }) as never,
      },
      files: {
        read: async (req: { hostId: string; path: string }) => {
          if (req.hostId === "host_b") readCalledOnHostB = true;
          const content = await readFile(req.path, "utf8");
          return {
            content,
            contentEncoding: "utf8",
            sizeBytes: Buffer.byteLength(content, "utf8"),
            sha256: sha256Bytes(content),
          } as never;
        },
      } as never,
      hosts: { list: async () => [] },
      providers: { list: async () => [] },
      projects: { list: async () => [] },
    },
  });
  cleanup.push(() => harness.lifecycle.dispose());
  await plugin(bb);

  await harness.behavior.runCli(["skill", "create", "notes", "--description", "Notes."]);
  const res = await harness.behavior.runCli(
    [
      "skill",
      "write",
      "notes",
      "leak.txt",
      "--host",
      "host_b",
      "--file",
      secretPath,
      "--expect",
      "new",
    ],
    { cwd: "/", threadId: "thr_a" } as never,
  );
  expect(res.exitCode).not.toBe(0);
  expect(readCalledOnHostB).toBe(false);
});

// #7: writeRulesUnlocked must NOT delete unparseable rules/*.md files on unrelated rule edits.
test("#7: unparseable rules/*.md file is preserved when adding or saving another rule", async () => {
  const serverDataDir = await makeTemp("safety-7-server-");
  const { bb, harness } = createFakePluginHost({
    pluginId: "agent-instructions",
    dataDir: serverDataDir,
    sdk: {
      hosts: { list: async () => [] },
      providers: { list: async () => [] },
      projects: { list: async () => [] },
    },
  });
  cleanup.push(() => harness.lifecycle.dispose());
  await plugin(bb);

  const sourceDir = join(serverDataDir, "plugins/agent-instructions/source");
  const brokenPath = join(sourceDir, "rules/broken.md");
  await writeText(brokenPath, "---\ninvalid: [\n---\nhi\n");

  const added = await harness.behavior.runCli(["add", "other valid rule"]);
  expect(added.exitCode).toBe(0);
  expect(existsSync(brokenPath)).toBe(true);
  expect(await readFile(brokenPath, "utf8")).toBe("---\ninvalid: [\n---\nhi\n");
});

// #8: Mid-migration partial source/ without migration.json must not silently truncate published catalog;
//     and a failed runMigration must not leave partial files in targetDir.
test("#8: partial source without migration.json refuses silent truncation and runMigration stages atomically", async () => {
  const dataDir = await makeTemp("safety-8-server-");
  const pluginDir = join(dataDir, "plugins/agent-instructions");
  await mkdir(pluginDir, { recursive: true });
  createLegacyDb(join(pluginDir, "data.db"));

  // Pre-seed a partial source/ with only 1 file and NO migration.json, plus an existing published skill link.
  await writeText(join(pluginDir, "source/instructions/doc_1.md"), "Doc 1 body.\n");
  const fakeTree = join(pluginDir, "skill-trees/alpha/existing");
  await writeText(join(fakeTree, "SKILL.md"), "---\nname: alpha\ndescription: Alpha\n---\n");
  await mkdir(join(dataDir, "skills"), { recursive: true });
  await symlink(
    "../plugins/agent-instructions/skill-trees/alpha/existing",
    join(dataDir, "skills/alpha"),
  );

  const { bb, harness } = createFakePluginHost({
    pluginId: "agent-instructions",
    dataDir,
    sdk: {
      hosts: { list: async () => [] },
      providers: { list: async () => [] },
      projects: { list: async () => [] },
    },
  });
  cleanup.push(() => harness.lifecycle.dispose());
  await plugin(bb);

  // Give startup publish a moment to run if it mistakenly tried to.
  await new Promise((r) => setTimeout(r, 150));
  // Must NOT silently unlink alpha from user-tier skills!
  expect(existsSync(join(dataDir, "skills/alpha"))).toBe(true);
  expect(existsSync(join(pluginDir, "migration.json"))).toBe(false);

  // Also verify runMigration with an error leaves targetDir untouched (no partial files).
  const stageDir = await makeTemp("safety-8-atomic-");
  const targetDir = join(stageDir, "source");
  await expect(
    runMigration({
      data: {
        docs: [{ id: "ok", name: "Ok", body: "hi", enabled: true, position: 0 }],
        rules: [],
        skills: [
          {
            name: "bad",
            description: "Bad",
            enabled: true,
            treeSha: "0".repeat(64),
            files: [
              {
                path: "SKILL.md",
                executable: false,
                sha256: sha256Bytes("mismatch"),
                bytes: Buffer.from("actual"),
              },
            ],
          },
        ],
        deleted: [],
      },
      targetDir,
      tmpDir: join(stageDir, ".tmp"),
      apply: true,
    }),
  ).rejects.toThrow();
  expect(existsSync(join(targetDir, "instructions/ok.md"))).toBe(false);
});

// #9: Startup must not crash on corrupt KV state, whitespace doc name, or .DS_Store / .disabled skill file.
test("#9: plugin startup handles corrupt KV, whitespace doc name, and .DS_Store/.disabled skill files without crashing", async () => {
  const dataDir = await makeTemp("safety-9-server-");
  const pluginDir = join(dataDir, "plugins/agent-instructions");
  await mkdir(pluginDir, { recursive: true });
  createLegacyDb(join(pluginDir, "data.db"), (db) => {
    db.prepare("UPDATE instruction_docs SET name = '  Global  ' WHERE id = 'doc_1'").run();
    const ds = Buffer.from("junk", "utf8");
    db.prepare("INSERT INTO skill_files VALUES (?, ?, ?, ?, ?)").run(
      "alpha",
      ".DS_Store",
      0,
      sha256Bytes(ds),
      ds,
    );
  });

  const { bb, harness } = createFakePluginHost({
    pluginId: "agent-instructions",
    dataDir,
    sdk: {
      hosts: { list: async () => [] },
      providers: { list: async () => [] },
      projects: { list: async () => [] },
    },
  });
  cleanup.push(() => harness.lifecycle.dispose());
  await bb.storage.kv.set("state", "corrupt-not-an-object");

  // Must boot cleanly without throwing!
  await plugin(bb);
  const catalog = await harness.behavior.runCli(["catalog", "--json"]);
  expect(catalog.exitCode).toBe(0);
});

// #19: readSyncFile refuses symlinks via O_NOFOLLOW and enforces post-read size cap.
test("#19: readSyncFile enforces O_NOFOLLOW and MAX_SYNC_FILE_BYTES", async () => {
  const dir = await makeTemp("safety-19-");
  const outside = await makeTemp("safety-19-out-");
  const secret = join(outside, "secret.txt");
  await writeFile(secret, "SECRET", "utf8");

  await mkdir(join(dir, "instructions"), { recursive: true });
  await symlink(secret, join(dir, "instructions/link.md"));
  await expect(readSyncFile(dir, "instructions/link.md")).rejects.toThrow(SymlinkRefusedError);

  // Oversized file is refused.
  await writeFile(join(dir, "instructions/huge.md"), Buffer.alloc(MAX_SYNC_FILE_BYTES + 1));
  await expect(readSyncFile(dir, "instructions/huge.md")).rejects.toThrow(/sync limit/);

  // Confirm paths.ts uses O_NOFOLLOW for reading (static guard against regression to path-based readFile).
  const pathsSrc = await readFile(
    fileURLToPath(new URL("./sync/paths.ts", import.meta.url)),
    "utf8",
  );
  expect(pathsSrc).toContain("O_NOFOLLOW");
});

// #20: conflictPathFor bounds byte length <= 512, strips nested conflict prefixes, and avoids same-second overwrites.
test("#20: conflictPathFor bounds length <= 512, avoids nesting, and disambiguates same-second conflicts", () => {
  const longRel = `skills/my-skill/${"a".repeat(480)}.md`;
  expect(isSafeSyncPath(longRel)).toBe(true);

  const c1 = conflictPathFor(longRel, "dev-mac", "20261126-043000");
  const c2 = conflictPathFor(longRel, "dev-mac", "20261126-043000");

  expect(Buffer.byteLength(c1, "utf8")).toBeLessThanOrEqual(MAX_SYNC_PATH_BYTES);
  expect(isSafeSyncPath(c1)).toBe(true);
  expect(c1).not.toBe(c2);

  // Nested conflict path does not accumulate multiple host-timestamp prefixes.
  const nested = conflictPathFor(c1, "dev-mac", "20261126-043001");
  expect(Buffer.byteLength(nested, "utf8")).toBeLessThanOrEqual(MAX_SYNC_PATH_BYTES);
  expect(isSafeSyncPath(nested)).toBe(true);
  expect(nested.match(/dev-mac-\d{8}-\d{6}/g)?.length).toBe(1);
});

// --- Review Round 2 regression tests ---

// R2 #1: Case-insensitive duplicate legacy rule IDs must NOT drop all legacy rules, and explicit migrate must fail on unreadable KV.
test("R2 #1: case-insensitive duplicate legacy rule IDs are preserved and explicit migrate fails on unreadable KV", async () => {
  const legacyDupRules = [
    {
      id: "rule_Foo",
      name: "A",
      enabled: true,
      instructions: "Alpha rule.",
      when: { ...ANYWHERE },
    },
    { id: "rule_foo", name: "B", enabled: true, instructions: "Beta rule.", when: { ...ANYWHERE } },
  ];
  const parsed = parseLegacyRules({ revision: 1, rules: legacyDupRules }, { lenient: true });
  expect(parsed).toHaveLength(2);

  const plan = planMigration({ docs: [], skills: [], rules: parsed, deleted: [] });
  expect(plan.errors).toEqual([]);
  expect(plan.rules).toHaveLength(2);
  expect(plan.rules[0]!.id.toLowerCase()).not.toBe(plan.rules[1]!.id.toLowerCase());

  // Explicit `migrate` CLI must not print PASS / exit 0 when KV state is unreadable.
  const dataDir = await makeTemp("r2-1-corrupt-kv-");
  const { bb, harness } = createFakePluginHost({
    pluginId: "agent-instructions",
    dataDir,
    sdk: {
      hosts: { list: async () => [] },
      providers: { list: async () => [] },
      projects: { list: async () => [] },
    },
  });
  cleanup.push(() => harness.lifecycle.dispose());
  await bb.storage.kv.set("state", "corrupt-not-an-object");
  await plugin(bb);

  const cliRes = await harness.behavior.runCli(["migrate"]);
  expect(cliRes.exitCode).not.toBe(0);
  expect(cliRes.stdout).not.toContain("PASS — 0 mismatches");
});

// R2 #2: Atomic swap in `migrate --apply` must restart fs.watch so subsequent direct disk edits still publish.
test("R2 #2: live fs.watch survives migrate --apply atomic directory swap", async () => {
  const dataDir = await makeTemp("r2-2-watch-");
  const pluginDir = join(dataDir, "plugins/agent-instructions");
  await mkdir(pluginDir, { recursive: true });
  // Start with an empty source/ (so boot doesn't auto-migrate yet), then seed data.db and run migrate --apply --force.
  const { bb, harness } = createFakePluginHost({
    pluginId: "agent-instructions",
    dataDir,
    sdk: {
      hosts: { list: async () => [] },
      providers: { list: async () => [] },
      projects: { list: async () => [] },
    },
  });
  cleanup.push(() => harness.lifecycle.dispose());
  await plugin(bb);

  createLegacyDb(join(pluginDir, "data.db"));
  const mig = await harness.behavior.runCli(["migrate", "--apply", "--force"]);
  expect(mig.exitCode).toBe(0);
  expect(await readFile(join(dataDir, "AGENTS.md"), "utf8")).toContain("Doc 1 body.");

  // Wait for any swap-induced debounce timer to settle before making a fresh on-disk edit.
  await new Promise((r) => setTimeout(r, 350));

  // Now edit source/instructions/doc_1.md directly on disk -> live watcher MUST republish AGENTS.md!
  await writeText(join(pluginDir, "source/instructions/doc_1.md"), "Updated after swap.\n");
  const deadline = Date.now() + 3_000;
  while (Date.now() < deadline) {
    const current = await readFile(join(dataDir, "AGENTS.md"), "utf8").catch(() => "");
    if (current.includes("Updated after swap.")) break;
    await new Promise((r) => setTimeout(r, 50));
  }
  expect(await readFile(join(dataDir, "AGENTS.md"), "utf8")).toContain("Updated after swap.");
});

// R2 #3: Unreadable/corrupt legacy data.db with EMPTY source/ must block publishing and never unlink live user-tier entries.
test("R2 #3: unreadable legacy data.db with empty source/ blocks publishing and preserves user-tier links", async () => {
  const dataDir = await makeTemp("r2-3-corrupt-db-");
  const pluginDir = join(dataDir, "plugins/agent-instructions");
  await mkdir(pluginDir, { recursive: true });
  // Corrupt SQLite file (invalid header), empty source/, no migration.json.
  await writeFile(join(pluginDir, "data.db"), "not a valid sqlite database header", "utf8");

  const fakeTree = join(pluginDir, "skill-trees/alpha/existing");
  await writeText(join(fakeTree, "SKILL.md"), "---\nname: alpha\ndescription: Alpha\n---\n");
  await mkdir(join(dataDir, "skills"), { recursive: true });
  await symlink(
    "../plugins/agent-instructions/skill-trees/alpha/existing",
    join(dataDir, "skills/alpha"),
  );
  const fakeAgents = join(pluginDir, "agents-md/existing.md");
  await writeText(fakeAgents, "Existing global doc.\n");
  await symlink("plugins/agent-instructions/agents-md/existing.md", join(dataDir, "AGENTS.md"));

  const { bb, harness } = createFakePluginHost({
    pluginId: "agent-instructions",
    dataDir,
    sdk: {
      hosts: { list: async () => [] },
      providers: { list: async () => [] },
      projects: { list: async () => [] },
    },
  });
  cleanup.push(() => harness.lifecycle.dispose());
  await plugin(bb);
  await new Promise((r) => setTimeout(r, 150));

  expect(existsSync(join(dataDir, "skills/alpha"))).toBe(true);
  expect(existsSync(join(dataDir, "AGENTS.md"))).toBe(true);

  // Explicit CLI publish must also be refused while migration is blocked.
  const pub = await harness.behavior.runCli(["publish"]);
  expect(pub.exitCode).not.toBe(0);
  expect(existsSync(join(dataDir, "skills/alpha"))).toBe(true);
});

// R2 #7: While migration is blocked, NO trigger (onChange disk edit, CLI publish, CLI sync, or mirror-sync service) may publish or mirror-sync.
test("R2 #7: blocked migration prevents publish and mirror sync across all triggers (onChange, CLI, mirror-sync)", async () => {
  const dataDir = await makeTemp("r2-7-blocked-");
  const hostDataDir = await makeTemp("r2-7-host-");
  const pluginDir = join(dataDir, "plugins/agent-instructions");
  await mkdir(pluginDir, { recursive: true });
  createLegacyDb(join(pluginDir, "data.db"));

  // Partial source/ with no migration.json + existing published skill link.
  await writeText(join(pluginDir, "source/instructions/doc_1.md"), "Partial doc.\n");
  const fakeTree = join(pluginDir, "skill-trees/alpha/existing");
  await writeText(join(fakeTree, "SKILL.md"), "---\nname: alpha\ndescription: Alpha\n---\n");
  await mkdir(join(dataDir, "skills"), { recursive: true });
  await symlink(
    "../plugins/agent-instructions/skill-trees/alpha/existing",
    join(dataDir, "skills/alpha"),
  );

  const machine = experimental_createHostEntryHarness(hostEntry, {
    experimental_paths: { dataDir: hostDataDir, tempDir: join(hostDataDir, "tmp") },
  });
  cleanup.push(() => machine.experimental_dispose());

  const { bb, harness } = createFakePluginHost({
    pluginId: "agent-instructions",
    dataDir,
    experimental_callHostRpc: (call) =>
      machine.experimental_call(call.method as never, call.input as never),
    sdk: {
      subscribe: () => () => undefined,
      system: { config: async () => ({ primaryHostId: "host_server" }) as never },
      hosts: {
        list: async () => [
          makeHostResponse({ id: "host_server", name: "Server", status: "connected" }),
          makeHostResponse({ id: "host_mac", name: "Mac", status: "connected" }),
        ],
      },
      providers: { list: async () => [] },
      projects: { list: async () => [] },
    },
  });
  cleanup.push(() => harness.lifecycle.dispose());
  await plugin(bb);

  // Trigger A: onChange via direct disk edit under source/ must NOT publish and unlink alpha.
  await writeText(join(pluginDir, "source/instructions/touched.md"), "Touched.\n");
  await new Promise((r) => setTimeout(r, 350));
  expect(existsSync(join(dataDir, "skills/alpha"))).toBe(true);

  // Trigger B: CLI sync must refuse and NOT push partial source/ to Mac mirror.
  const syncRes = await harness.behavior.runCli(["sync"]);
  expect(syncRes.exitCode).not.toBe(0);
  expect(existsSync(join(hostDataDir, "mirror/instructions/doc_1.md"))).toBe(false);

  // Trigger C: CLI publish must refuse.
  const pubRes = await harness.behavior.runCli(["publish"]);
  expect(pubRes.exitCode).not.toBe(0);
  expect(existsSync(join(dataDir, "skills/alpha"))).toBe(true);
});

// R2 #4: fetchHostFiles rejects mismatched sha256 and reconcileOnce aborts before exceeding MAX_SYNC_TOTAL_BYTES.
test("R2 #4: reconcileOnce aborts before mutating sourceDir when merged tree would exceed MAX_SYNC_TOTAL_BYTES", async () => {
  const serverDataDir = await makeTemp("r2-4-server-");
  const hostDataDir = await makeTemp("r2-4-host-");
  const machine = experimental_createHostEntryHarness(hostEntry, {
    experimental_paths: { dataDir: hostDataDir, tempDir: join(hostDataDir, "tmp") },
  });
  cleanup.push(() => machine.experimental_dispose());

  const { bb, harness } = createFakePluginHost({
    pluginId: "agent-instructions",
    dataDir: serverDataDir,
    experimental_callHostRpc: (call) =>
      machine.experimental_call(call.method as never, call.input as never),
    sdk: {
      system: { config: async () => ({ primaryHostId: "host_server" }) as never },
      hosts: {
        list: async () => [
          makeHostResponse({ id: "host_server", name: "Server", status: "connected" }),
          makeHostResponse({ id: "host_mac", name: "Mac", status: "connected" }),
        ],
      },
      providers: { list: async () => [] },
      projects: { list: async () => [] },
    },
  });
  cleanup.push(() => harness.lifecycle.dispose());
  await plugin(bb);

  const sourceDir = join(serverDataDir, "plugins/agent-instructions/source");
  const mirrorDir = join(hostDataDir, "mirror");
  await mkdir(join(sourceDir, "skills/s1"), { recursive: true });
  await mkdir(join(mirrorDir, "skills/s2"), { recursive: true });

  // Seed ~27 MiB on server and ~27 MiB of distinct files on mirror (each < 50 MiB, merged = 54 MiB > 50 MiB).
  const chunk = Buffer.alloc(4.5 * 1024 * 1024, 0x61);
  for (let i = 0; i < 6; i++) {
    await writeFile(join(sourceDir, `skills/s1/a-${i}.bin`), chunk);
    await writeFile(join(mirrorDir, `skills/s2/b-${i}.bin`), chunk);
  }

  const res = await harness.behavior.runCli(["sync"]);
  expect(res.exitCode).not.toBe(0);
  // Server sourceDir must NOT have been mutated into a truncated 54 MiB state!
  expect(existsSync(join(sourceDir, "skills/s2/b-0.bin"))).toBe(false);
});

// R2 #5: edit --file inside a thread confines reads to the thread's workspace or editable instructions root.
test("R2 #5: edit --file inside a thread rejects paths outside workspace/editable root and passes trusted rootPath", async () => {
  const serverDataDir = await makeTemp("r2-5-server-");
  const workspaceDir = await makeTemp("r2-5-workspace-");
  const outsideDir = await makeTemp("r2-5-outside-");
  const insideFile = join(workspaceDir, "draft.md");
  const outsideFile = join(outsideDir, "id_rsa");
  await writeFile(insideFile, "Inside workspace.\n", "utf8");
  await writeFile(outsideFile, "SECRET_OUTSIDE\n", "utf8");

  const readCalls: Array<{ hostId?: string; path: string; rootPath?: string }> = [];
  const { bb, harness } = createFakePluginHost({
    pluginId: "agent-instructions",
    dataDir: serverDataDir,
    sdk: {
      system: { config: async () => ({ primaryHostId: "host_a" }) as never },
      threads: {
        get: async () =>
          makeThreadResponse({ id: "thr_a", projectId: "proj_1", environmentId: "env_a" }),
      },
      environments: {
        get: async () => ({ id: "env_a", hostId: "host_a", path: workspaceDir }) as never,
      },
      files: {
        read: async (req: { hostId?: string; path: string; rootPath?: string }) => {
          readCalls.push(req);
          const content = await readFile(req.path, "utf8");
          return {
            content,
            contentEncoding: "utf8",
            sizeBytes: Buffer.byteLength(content, "utf8"),
            sha256: sha256Bytes(content),
          } as never;
        },
      } as never,
      hosts: { list: async () => [] },
      providers: { list: async () => [] },
      projects: { list: async () => [] },
    },
  });
  cleanup.push(() => harness.lifecycle.dispose());
  await plugin(bb);
  await harness.behavior.runCli(["skill", "create", "notes", "--description", "Notes."]);

  // Outside workspace must be rejected WITHOUT calling files.read!
  const blocked = await harness.behavior.runCli(
    ["skill", "write", "notes", "leak.txt", "--file", outsideFile, "--expect", "new"],
    { cwd: workspaceDir, threadId: "thr_a" } as never,
  );
  expect(blocked.exitCode).not.toBe(0);
  expect(readCalls).toHaveLength(0);

  // Inside workspace succeeds and passes workspaceDir as trusted rootPath (never dirname(file)).
  const nestedDir = join(workspaceDir, "sub");
  const nestedFile = join(nestedDir, "ok.md");
  await writeText(nestedFile, "Allowed draft.\n");
  const ok = await harness.behavior.runCli(
    ["skill", "write", "notes", "ok.md", "--file", nestedFile, "--expect", "new"],
    { cwd: workspaceDir, threadId: "thr_a" } as never,
  );
  expect(ok.exitCode).toBe(0);
  expect(readCalls).toHaveLength(1);
  expect(readCalls[0]!.rootPath).toBe(workspaceDir);
});

// R2 #6 & #8: Doc name with trailing space at 80-char boundary round-trips cleanly, and >5 MiB legacy file fails in planMigration dry-run.
test("R2 #6 & #8: 80-char boundary doc name trims cleanly and >5 MiB legacy file is caught in planMigration", () => {
  const plan6 = planMigration({
    docs: [
      { id: "d1", name: `${"a".repeat(79)}   extra`, body: "hello", enabled: true, position: 0 },
    ],
    rules: [],
    skills: [],
    deleted: [],
  });
  expect(plan6.errors).toEqual([]);
  expect(plan6.docs[0]!.name).toBe("a".repeat(79));

  const huge = Buffer.alloc(MAX_SYNC_FILE_BYTES + 1, 0x78);
  const plan8 = planMigration({
    docs: [],
    rules: [],
    skills: [
      {
        name: "huge",
        description: "Huge",
        enabled: true,
        treeSha: "0".repeat(64),
        files: [{ path: "big.bin", executable: false, sha256: sha256Bytes(huge), bytes: huge }],
      },
    ],
    deleted: [],
  });
  expect(plan8.errors.some((e) => e.includes("exceeds") || e.includes("sync limit"))).toBe(true);
});

async function waitFor(check: () => boolean | Promise<boolean>, timeoutMs = 3_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error("timed out waiting for condition");
}

/** Relative path -> sha256 for every file under `dir`. */
async function treeDigest(dir: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  const entries = await fsPromises.readdir(dir, { recursive: true, withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const full = join(entry.parentPath, entry.name);
    out[full.slice(dir.length + 1)] = sha256Bytes(await readFile(full));
  }
  return out;
}

/** Boots the plugin beside a connected remote host `host_mac`, recording every host RPC it makes. */
async function bootWithRemoteHost(dataDir: string, hostDataDir: string) {
  const machine = experimental_createHostEntryHarness(hostEntry, {
    experimental_paths: { dataDir: hostDataDir, tempDir: join(hostDataDir, "tmp") },
  });
  cleanup.push(() => machine.experimental_dispose());
  const calls: string[] = [];
  let inFlight = 0;
  const { bb, harness } = createFakePluginHost({
    pluginId: "agent-instructions",
    dataDir,
    experimental_callHostRpc: async (call) => {
      calls.push(`${call.hostId}:${call.method}`);
      inFlight++;
      try {
        return await machine.experimental_call(call.method as never, call.input as never);
      } finally {
        inFlight--;
      }
    },
    sdk: {
      subscribe: () => () => undefined,
      system: { config: async () => ({ primaryHostId: "host_server" }) as never },
      hosts: {
        list: async () => [
          makeHostResponse({ id: "host_server", name: "Server", status: "connected" }),
          makeHostResponse({ id: "host_mac", name: "Mac", status: "connected" }),
        ],
      },
      providers: { list: async () => [] },
      projects: { list: async () => [] },
    },
  });
  cleanup.push(() => harness.lifecycle.dispose());
  await plugin(bb);
  const service = harness.behavior.runService("mirror-sync");
  cleanup.push(async () => {
    service.controller.abort();
    await service.done;
  });
  return { harness, calls, idle: () => inFlight === 0 };
}

// R3 #1: `migrate --apply` that lifts a boot-time block must mirror-sync and re-watch every
// connected host, both when the export changed source/ and when it already matched.
for (const variant of ["changed", "matching"] as const) {
  test(`R3 #1: migrate --apply after a blocked boot re-watches remote mirrors (source ${variant})`, async () => {
    const dataDir = await makeTemp(`r3-1-${variant}-server-`);
    const hostDataDir = await makeTemp(`r3-1-${variant}-host-`);
    const pluginDir = join(dataDir, "plugins/agent-instructions");
    await mkdir(pluginDir, { recursive: true });
    createLegacyDb(join(pluginDir, "data.db"));
    if (variant === "changed") {
      await writeText(join(pluginDir, "source/instructions/doc_1.md"), "Partial doc.\n");
    } else {
      // Write exactly what migration exports from data.db, then drop the marker so boot sees partial state.
      const opened = await openReadOnlySqlite(join(pluginDir, "data.db"));
      const legacy = readLegacySqlite(opened.db);
      opened.close();
      const seed = await runMigration({
        data: { ...legacy, rules: [] },
        targetDir: join(pluginDir, "source"),
        tmpDir: join(pluginDir, ".tmp"),
        markerPath: join(pluginDir, "migration.json"),
        apply: true,
      });
      expect(seed.applied).toBe(true);
      await fsPromises.rm(join(pluginDir, "migration.json"));
    }

    const { harness, calls, idle } = await bootWithRemoteHost(dataDir, hostDataDir);
    await new Promise((r) => setTimeout(r, 100));
    // Blocked boot: the mirror is neither synced nor watched.
    expect(calls.filter((c) => c.startsWith("host_mac:"))).toEqual([]);

    const treeBefore = await treeDigest(join(pluginDir, "source"));
    const mig = await harness.behavior.runCli(["migrate", "--apply", "--force"]);
    expect(mig.exitCode).toBe(0);
    // "matching" must leave source/ byte-identical, so the reload after the swap emits nothing.
    if (variant === "matching") {
      expect(await treeDigest(join(pluginDir, "source"))).toEqual(treeBefore);
    }
    await waitFor(() => calls.includes("host_mac:mirrorEnsureWatch"));
    await waitFor(async () => existsSync(join(hostDataDir, "mirror/instructions/doc_1.md")));
    await waitFor(idle);
    expect(await readFile(join(hostDataDir, "mirror/instructions/doc_1.md"), "utf8")).toContain(
      "Doc 1 body.",
    );
  });
}

const noHostsSdk = {
  hosts: { list: async () => [] },
  providers: { list: async () => [] },
  projects: { list: async () => [] },
};

/**
 * Migrates and publishes the legacy catalog, "crashes" a swap with source/ moved aside and its
 * restore marker written, then boots with the restore rename failing. Returns the still-running
 * blocked instance.
 */
async function bootWithUnrestoredBackup(prefix: string, options: { legacyMarker?: boolean } = {}) {
  const { dataDir, pluginDir, sourceDir, instance } = await bootMigrated(prefix);
  const backupDir = join(pluginDir, ".source-backup-aaaaaa");
  await instance.harness.lifecycle.dispose();
  expect(existsSync(join(dataDir, "skills/alpha"))).toBe(true);
  // A swap "crashes" right after moving source/ aside: its marker names the backup to restore.
  // BBP-136 wrote `{ backup }` alone, which still reads as a restore.
  const marker = options.legacyMarker
    ? { backup: ".source-backup-aaaaaa" }
    : { backup: ".source-backup-aaaaaa", state: "restore" };
  await writeText(join(pluginDir, "restore-pending.json"), JSON.stringify(marker));
  await fsPromises.rename(sourceDir, backupDir);

  // The restore rename fails; mkdir would still succeed.
  const realRename = fsPromises.rename;
  const renameSpy = spyOn(fsPromises, "rename").mockImplementation(async (from, to) => {
    if (String(from) === backupDir && String(to) === sourceDir) throw injected();
    return realRename(from, to);
  });
  cleanup.push(() => renameSpy.mockRestore());
  const second = await bootAgain(dataDir);
  renameSpy.mockRestore();
  return { dataDir, pluginDir, sourceDir, backupDir, blocked: second };
}

/** Boots a fresh legacy catalog, lets it auto-migrate and publish, and returns the instance. */
async function bootMigrated(prefix: string) {
  const dataDir = await makeTemp(prefix);
  const pluginDir = join(dataDir, "plugins/agent-instructions");
  await mkdir(pluginDir, { recursive: true });
  createLegacyDb(join(pluginDir, "data.db"));
  const instance = await bootAgain(dataDir);
  // Let the boot publish finish; disposing mid-run would stop it before AGENTS.md.
  await publishesSettled(dataDir, "agent-instructions");
  expect(await readFile(join(dataDir, "AGENTS.md"), "utf8")).toContain("Doc 1 body.");
  return { dataDir, pluginDir, sourceDir: join(pluginDir, "source"), instance };
}

const injected = () => Object.assign(new Error("EBUSY: injected"), { code: "EBUSY" });

async function bootAgain(dataDir: string) {
  const next = createFakePluginHost({ pluginId: "agent-instructions", dataDir, sdk: noHostsSdk });
  cleanup.push(() => next.harness.lifecycle.dispose());
  await plugin(next.bb);
  return next;
}

// R3 #2: When boot cannot move an interrupted swap's backup back to source/, nothing may create
// an empty source/, publish, or mirror-sync; the next boot restores the backup instead of deleting it.
test("R3 #2: failed backup restore blocks boot without creating source/, and the next boot restores it", async () => {
  const { dataDir, pluginDir, sourceDir, backupDir, blocked } =
    await bootWithUnrestoredBackup("r3-2-server-");
  const cli = blocked.harness.behavior;
  await new Promise((r) => setTimeout(r, 150));

  expect(existsSync(sourceDir)).toBe(false);
  expect(existsSync(backupDir)).toBe(true);
  expect(existsSync(join(dataDir, "skills/alpha"))).toBe(true);
  expect(await readFile(join(dataDir, "AGENTS.md"), "utf8")).toContain("Doc 1 body.");
  const snapshot = async () => ({
    entries: (await fsPromises.readdir(pluginDir)).sort(),
    revisions: await readFile(join(pluginDir, "revisions.json"), "utf8").catch(() => null),
  });
  const before = await snapshot();
  expect(before.entries).toContain("restore-pending.json");

  // `path` still answers but warns that the folder must not be edited yet.
  const path = await cli.runCli(["path"]);
  expect(path.exitCode).toBe(0);
  expect(path.stderr).toContain("do not edit this folder yet");
  // No trigger may publish, re-migrate, or write source/.
  expect((await cli.runCli(["publish"])).exitCode).not.toBe(0);
  expect((await cli.runCli(["migrate", "--apply", "--force"])).exitCode).not.toBe(0);
  expect((await cli.runCli(["add", "a new rule"])).exitCode).not.toBe(0);
  expect((await cli.runCli(["sync"])).exitCode).not.toBe(0);
  expect((await cli.runCli(["catalog", "--json"])).exitCode).toBe(0);
  expect(await snapshot()).toEqual(before);
  expect(existsSync(join(dataDir, "skills/alpha"))).toBe(true);
  // The watcher never started on the absent folder.
  expect(
    blocked.harness.inspection.logEntries.some((l) => l.message.includes("source folder watch")),
  ).toBe(false);
  await blocked.harness.lifecycle.dispose();
  expect(existsSync(backupDir)).toBe(true);

  // Next boot: the restore succeeds, the backup and marker are gone, and publishing resumes.
  const next = await bootAgain(dataDir);
  expect(existsSync(join(sourceDir, "instructions/doc_1.md"))).toBe(true);
  expect(existsSync(backupDir)).toBe(false);
  expect(existsSync(join(pluginDir, "restore-pending.json"))).toBe(false);
  expect((await next.harness.behavior.runCli(["publish"])).exitCode).toBe(0);
  expect(await readFile(join(dataDir, "AGENTS.md"), "utf8")).toContain("Doc 1 body.");
  expect(existsSync(join(dataDir, "skills/alpha"))).toBe(true);
});

// R3 #4: A source/ that something outside the plugin created while the restore was pending
// must not cost the backup: the next boot restores the backup and sets the stray folder aside.
// The marker has BBP-136's `{ backup }` shape, which reads as a restore.
test("R3 #4: a source/ created while a restore is pending is set aside, and the backup is restored", async () => {
  const { dataDir, pluginDir, sourceDir, backupDir, blocked } = await bootWithUnrestoredBackup(
    "r3-4-server-",
    { legacyMarker: true },
  );
  await blocked.harness.lifecycle.dispose();
  await writeText(join(sourceDir, "instructions/a.md"), "Stray edit.\n");

  const next = await bootAgain(dataDir);
  expect(existsSync(backupDir)).toBe(false);
  expect(existsSync(join(pluginDir, "restore-pending.json"))).toBe(false);
  expect(await readFile(join(sourceDir, "instructions/doc_1.md"), "utf8")).toContain("Doc 1 body.");
  expect(existsSync(join(sourceDir, "instructions/a.md"))).toBe(false);
  const strays = (await fsPromises.readdir(pluginDir)).filter((e) =>
    e.startsWith(".source-stray-"),
  );
  expect(strays).toHaveLength(1);
  expect(await readFile(join(pluginDir, strays[0]!, "instructions/a.md"), "utf8")).toBe(
    "Stray edit.\n",
  );
  expect((await next.harness.behavior.runCli(["publish"])).exitCode).toBe(0);
  expect(await readFile(join(dataDir, "AGENTS.md"), "utf8")).toContain("Doc 1 body.");

  // The set-aside folder is named in `path` and in the boot warning, and migrate never deletes it.
  const strayPath = join(pluginDir, strays[0]!);
  const path = await next.harness.behavior.runCli(["path", "--json"]);
  expect(JSON.parse(path.stdout).strays).toEqual([strayPath]);
  expect(path.stderr).toContain(strayPath);
  const mig = await next.harness.behavior.runCli(["migrate", "--apply", "--force"]);
  expect(mig.exitCode).toBe(0);
  expect(mig.stderr).toContain(strayPath);
  expect(existsSync(join(strayPath, "instructions/a.md"))).toBe(true);
  const again = await bootAgain(dataDir);
  expect(
    again.harness.inspection.logEntries.some(
      (l) => l.message.includes("set aside") && l.message.includes(strayPath),
    ),
  ).toBe(true);
});

// R3 #5: A backup no restore marker names, beside a source/ nothing vouches for, blocks publishing
// and mirror sync until the operator keeps one copy; neither copy is restored or deleted.
test("R3 #5: an unvouched source/ beside a marker-less backup never publishes over the catalog", async () => {
  const { dataDir, pluginDir, sourceDir, backupDir, blocked } =
    await bootWithUnrestoredBackup("r3-5-server-");
  await blocked.harness.lifecycle.dispose();
  await fsPromises.rm(join(pluginDir, "restore-pending.json"));
  await writeText(join(sourceDir, "instructions/a.md"), "Stray edit.\n");

  const next = await bootAgain(dataDir);
  await publishesSettled(dataDir, "agent-instructions");
  await new Promise((r) => setTimeout(r, 200));
  // The user tier still holds the backup's catalog, and both copies survive.
  expect(existsSync(join(dataDir, "skills/alpha"))).toBe(true);
  expect(await readFile(join(dataDir, "AGENTS.md"), "utf8")).toContain("Doc 1 body.");
  expect(existsSync(join(backupDir, "instructions/doc_1.md"))).toBe(true);
  expect(await readFile(join(sourceDir, "instructions/a.md"), "utf8")).toBe("Stray edit.\n");
  const cli = next.harness.behavior;
  const publish = await cli.runCli(["publish"]);
  expect(publish.exitCode).not.toBe(0);
  expect(`${publish.stdout}${publish.stderr}`).toContain(backupDir);
  expect((await cli.runCli(["sync"])).exitCode).not.toBe(0);
  expect((await cli.runCli(["migrate", "--apply", "--force"])).exitCode).not.toBe(0);
  const path = await cli.runCli(["path", "--json"]);
  expect(JSON.parse(path.stdout).backups).toEqual([backupDir]);
  expect(path.stderr).toContain("do not edit this folder yet");
  await next.harness.lifecycle.dispose();
  expect(existsSync(backupDir)).toBe(true);

  // The operator keeps the backup as source/ and reloads: publishing resumes from it.
  await removeTree(sourceDir);
  await fsPromises.rename(backupDir, sourceDir);
  const resolved = await bootAgain(dataDir);
  expect((await resolved.harness.behavior.runCli(["publish"])).exitCode).toBe(0);
  expect(await readFile(join(dataDir, "AGENTS.md"), "utf8")).toContain("Doc 1 body.");
  expect(existsSync(join(dataDir, "skills/alpha"))).toBe(true);
});

// R3 #6 (reviewer's "OLD rule body" repro): a marker-less backup is never restored, so deleting
// source/ later cannot bring back the stale catalog it holds.
test("R3 #6: a marker-less backup never comes back stale after source/ is deleted", async () => {
  const dataDir = await makeTemp("r3-6-server-");
  const pluginDir = join(dataDir, "plugins/agent-instructions");
  const sourceDir = join(pluginDir, "source");
  const backupDir = join(pluginDir, ".source-backup-aaaaaa");
  const first = await bootAgain(dataDir);
  expect((await first.harness.behavior.runCli(["add", "OLD rule body"])).exitCode).toBe(0);
  await first.harness.lifecycle.dispose();
  await fsPromises.cp(sourceDir, backupDir, { recursive: true });

  const second = await bootAgain(dataDir);
  expect(existsSync(backupDir)).toBe(true);
  expect((await second.harness.behavior.runCli(["publish"])).exitCode).not.toBe(0);
  await second.harness.lifecycle.dispose();

  await removeTree(sourceDir);
  const third = await bootAgain(dataDir);
  const list = await third.harness.behavior.runCli(["list"]);
  expect(list.stdout).not.toContain("OLD rule body");
  expect(existsSync(sourceDir)).toBe(false);
  expect(existsSync(backupDir)).toBe(true);
  expect((await third.harness.behavior.runCli(["publish"])).exitCode).not.toBe(0);
});

/**
 * Fails both renames into source/ (stage -> source/, then backup -> source/), and records the
 * restore marker as it stood when source/ moved aside.
 */
function failSwapRenames(pluginDir: string, sourceDir: string) {
  const realRename = fsPromises.rename;
  const markerAtMoveAside: unknown[] = [];
  const spy = spyOn(fsPromises, "rename").mockImplementation(async (from, to) => {
    const target = String(to).slice(pluginDir.length + 1);
    if (String(from) === sourceDir && target.startsWith(".source-backup-")) {
      const text = await readFile(join(pluginDir, "restore-pending.json"), "utf8").catch(
        () => "null",
      );
      markerAtMoveAside.push(JSON.parse(text));
    }
    const name = String(from).slice(pluginDir.length + 1);
    if (String(to) === sourceDir && /^\.source-(migrating|backup)-/.test(name)) throw injected();
    return realRename(from, to);
  });
  cleanup.push(() => spy.mockRestore());
  return { spy, markerAtMoveAside };
}

// R3 #7: The swap's two renames both fail (stage -> source/, then backup -> source/). The marker
// written before the swap keeps the running instance and the next boot from publishing empty.
test("R3 #7: a double rename failure in the migrate swap blocks at once and restores on reboot", async () => {
  const { dataDir, pluginDir, sourceDir, instance } = await bootMigrated("r3-7-server-");
  const renameSpy = failSwapRenames(pluginDir, sourceDir);
  const cli = instance.harness.behavior;
  const mig = await cli.runCli(["migrate", "--apply", "--force"]);
  renameSpy.spy.mockRestore();
  expect(mig.exitCode).not.toBe(0);
  // The marker was already in place, as `restore`, when source/ moved aside.
  expect(renameSpy.markerAtMoveAside).toEqual([expect.objectContaining({ state: "restore" })]);

  expect(existsSync(sourceDir)).toBe(false);
  const marker = JSON.parse(await readFile(join(pluginDir, "restore-pending.json"), "utf8"));
  expect(marker.state).toBe("restore");
  expect(existsSync(join(pluginDir, marker.backup, "instructions/doc_1.md"))).toBe(true);
  // Past the watch debounce, nothing has published the missing source/ as an empty catalog.
  await new Promise((r) => setTimeout(r, 400));
  await publishesSettled(dataDir, "agent-instructions");
  expect(await readFile(join(dataDir, "AGENTS.md"), "utf8")).toContain("Doc 1 body.");
  expect(existsSync(join(dataDir, "skills/alpha"))).toBe(true);
  expect((await cli.runCli(["publish"])).exitCode).not.toBe(0);
  expect(existsSync(sourceDir)).toBe(false);
  await instance.harness.lifecycle.dispose();

  const next = await bootAgain(dataDir);
  expect(await readFile(join(sourceDir, "instructions/doc_1.md"), "utf8")).toContain("Doc 1 body.");
  expect(existsSync(join(pluginDir, marker.backup))).toBe(false);
  expect(existsSync(join(pluginDir, "restore-pending.json"))).toBe(false);
  expect((await next.harness.behavior.runCli(["publish"])).exitCode).toBe(0);
  expect(await readFile(join(dataDir, "AGENTS.md"), "utf8")).toContain("Doc 1 body.");
});

// R3 #8: A committed swap whose backup removal keeps failing says so, keeps a `drop` marker, and
// the next boot removes the backup; migrate never deletes it behind the operator's back.
test("R3 #8: a backup whose removal failed is reported, never silently deleted by migrate, and dropped on boot", async () => {
  const { dataDir, pluginDir, sourceDir, instance } = await bootMigrated("r3-8-server-");
  const realRm = fsPromises.rm;
  const rmSpy = spyOn(fsPromises, "rm").mockImplementation(async (path, options) => {
    if (String(path).startsWith(join(pluginDir, ".source-backup-"))) throw injected();
    return realRm(path, options);
  });
  cleanup.push(() => rmSpy.mockRestore());
  const cli = instance.harness.behavior;
  const mig = await cli.runCli(["migrate", "--apply", "--force"]);
  rmSpy.mockRestore();
  expect(mig.exitCode).toBe(0);
  const marker = JSON.parse(await readFile(join(pluginDir, "restore-pending.json"), "utf8"));
  expect(marker.state).toBe("drop");
  const backupDir = join(pluginDir, marker.backup);
  expect(existsSync(backupDir)).toBe(true);
  expect(mig.stdout).toContain(`could not remove the replaced folder's backup ${backupDir}`);
  // Unblocked, the committed source/ holds the catalog, so the backup may go.
  expect(keptLine(mig.stderr)).toBe(
    `Kept beside source/: migration backups: ${backupDir}; inspect them and delete them by hand`,
  );
  expect(await readFile(join(sourceDir, "instructions/doc_1.md"), "utf8")).toContain("Doc 1 body.");

  // A second migrate refuses rather than replacing the marker and orphaning the backup.
  const again = await cli.runCli(["migrate", "--apply", "--force"]);
  expect(again.exitCode).not.toBe(0);
  const refusal = `${again.stdout}${again.stderr}`;
  expect(refusal).toContain(join(pluginDir, "restore-pending.json"));
  expect(refusal).toContain("delete what you no longer need by hand");
  expect(existsSync(backupDir)).toBe(true);
  await instance.harness.lifecycle.dispose();

  // The next boot trusts the committed source/ and removes the backup its marker calls disposable.
  const next = await bootAgain(dataDir);
  expect(existsSync(backupDir)).toBe(false);
  expect(existsSync(join(pluginDir, "restore-pending.json"))).toBe(false);
  expect((await next.harness.behavior.runCli(["publish"])).exitCode).toBe(0);
  expect((await next.harness.behavior.runCli(["migrate", "--apply", "--force"])).exitCode).toBe(0);
});

// R3 #9: A `drop` marker vouches only beside a present source/; with source/ gone its backup is
// the only copy, so boot keeps it and blocks instead of deleting it.
test("R3 #9: a drop marker with source/ missing never deletes the backup", async () => {
  const { dataDir, pluginDir, sourceDir, instance } = await bootMigrated("r3-9-server-");
  await instance.harness.lifecycle.dispose();
  const backupDir = join(pluginDir, ".source-backup-bbbbbb");
  await fsPromises.rename(sourceDir, backupDir);
  await writeText(
    join(pluginDir, "restore-pending.json"),
    JSON.stringify({ backup: ".source-backup-bbbbbb", state: "drop" }),
  );

  const next = await bootAgain(dataDir);
  expect(existsSync(join(backupDir, "instructions/doc_1.md"))).toBe(true);
  expect(existsSync(sourceDir)).toBe(false);
  const publish = await next.harness.behavior.runCli(["publish"]);
  expect(publish.exitCode).not.toBe(0);
  expect(`${publish.stdout}${publish.stderr}`).toContain(
    "source/ is missing although its last migration committed",
  );
  await new Promise((r) => setTimeout(r, 200));
  expect(await readFile(join(dataDir, "AGENTS.md"), "utf8")).toContain("Doc 1 body.");
  expect(existsSync(join(dataDir, "skills/alpha"))).toBe(true);
});

// R3 #8b: The backup removal retries: failing twice then succeeding leaves no backup, no marker,
// and no warning.
test("R3 #8b: a backup removal that fails twice and then succeeds is retried to completion", async () => {
  const { pluginDir, instance } = await bootMigrated("r3-8b-server-");
  const realRm = fsPromises.rm;
  let failures = 0;
  const rmSpy = spyOn(fsPromises, "rm").mockImplementation(async (path, options) => {
    if (String(path).startsWith(join(pluginDir, ".source-backup-")) && failures < 2) {
      failures++;
      throw injected();
    }
    return realRm(path, options);
  });
  cleanup.push(() => rmSpy.mockRestore());
  const mig = await instance.harness.behavior.runCli(["migrate", "--apply", "--force"]);
  rmSpy.mockRestore();
  expect(mig.exitCode).toBe(0);
  expect(failures).toBe(2);
  expect(mig.stdout).not.toContain("WARN");
  expect(mig.stderr ?? "").toBe("");
  const entries = await fsPromises.readdir(pluginDir);
  expect(entries.filter((e) => e.startsWith(".source-backup-"))).toEqual([]);
  expect(entries).not.toContain("restore-pending.json");
});

// R3 #10 (round-1 finding 1): an unnamed backup beside a good source/, as an upgrade from main
// can leave, blocks publishing but keeps serving source/'s rules and catalog, and says so.
test("R3 #10: a blocked store with source/ present still serves its rules and reports the block", async () => {
  // A migrated catalog (docs doc_1/doc_2, skill alpha) plus one rule.
  const { dataDir, pluginDir, instance: first } = await bootMigrated("r3-10-server-");
  expect((await first.harness.behavior.runCli(["add", "Always say hi"])).exitCode).toBe(0);
  expect(resolveFor(first)).toContain("Always say hi");
  await first.harness.lifecycle.dispose();
  const revisionsBefore = await readFile(join(pluginDir, "revisions.json"), "utf8");
  await fsPromises.cp(join(pluginDir, "source"), join(pluginDir, ".source-backup-aaaaaa"), {
    recursive: true,
  });

  const next = await bootAgain(dataDir);
  const cli = next.harness.behavior;
  expect(resolveFor(next)).toContain("Always say hi");
  const list = await cli.runCli(["list"]);
  expect(list.exitCode).toBe(0);
  expect(list.stdout).toContain("Always say hi");
  expect(list.stderr).toContain("Blocked: Interrupted migration backups");
  // The catalog CLI reads the store's listing: docs and skills are served, with the block.
  const catalog = JSON.parse((await cli.runCli(["catalog", "--json"])).stdout);
  expect(catalog.blocked).toContain(".source-backup-aaaaaa");
  expect(catalog.docs.map((d: { id: string }) => d.id)).toEqual(["doc_1", "doc_2"]);
  expect(catalog.skills.map((sk: { name: string }) => sk.name)).toEqual(["alpha"]);
  const text = await cli.runCli(["catalog"]);
  expect(text.stdout).toContain("doc   doc_1");
  expect(text.stderr).toContain("Blocked: Interrupted migration backups");
  const listJson = JSON.parse((await cli.runCli(["list", "--json"])).stdout);
  expect(listJson.blocked).toContain(".source-backup-aaaaaa");
  expect(listJson.readOnly).toBe(true);
  expect(catalog.readOnly).toBe(true);
  // The app's RPCs carry the block and say edits are refused.
  const listing = (await next.harness.behavior.callRpc("catalog", null)) as {
    blocked?: string;
    readOnly?: boolean;
    docs: unknown[];
  };
  expect(listing.blocked).toContain(".source-backup-aaaaaa");
  expect(listing.readOnly).toBe(true);
  expect(listing.docs).toHaveLength(2);
  const rules = (await next.harness.behavior.callRpc("rules", null)) as {
    revision: number;
    readOnly?: boolean;
  };
  expect(rules.readOnly).toBe(true);
  // The app's edits are refused as read-only, which is how it knows to revert; even a stale
  // revision is refused rather than offered as a conflict to overwrite.
  for (const revision of [rules.revision, rules.revision - 1]) {
    const save = next.harness.behavior.callRpc("saveRules", { rules: [], revision });
    expect(isReadOnlyRefusal(await save.catch((error: unknown) => error))).toBe(true);
  }
  const create = next.harness.behavior.callRpc("changeCatalog", { op: "createDoc", name: "New" });
  expect(isReadOnlyRefusal(await create.catch((error: unknown) => error))).toBe(true);
  // Read-only: writes, publishing, and migrate are refused, and nothing on disk changes.
  const refusedAdd = await cli.runCli(["add", "another"]);
  expect(refusedAdd.exitCode).not.toBe(0);
  // The CLI still prints the block's reason for a refused edit.
  expect(`${refusedAdd.stdout}${refusedAdd.stderr}`).toContain("Interrupted migration backups");
  expect((await cli.runCli(["publish"])).exitCode).not.toBe(0);
  expect((await cli.runCli(["migrate", "--apply", "--force"])).exitCode).not.toBe(0);
  expect(await readFile(join(pluginDir, "revisions.json"), "utf8")).toBe(revisionsBefore);
  expect(existsSync(join(pluginDir, ".source-backup-aaaaaa"))).toBe(true);
});

// R3 #13: while blocked, boot's read-only snapshot is the only walk: it writes no revisions.json
// even when the rules changed on disk, and a later edit to source/ is not picked up.
test("R3 #13: a blocked store writes no revisions.json and ignores later edits to source/", async () => {
  const dataDir = await makeTemp("r3-13-server-");
  const pluginDir = join(dataDir, "plugins/agent-instructions");
  const rulesDir = join(pluginDir, "source/rules");
  const first = await bootAgain(dataDir);
  expect((await first.harness.behavior.runCli(["add", "First body"])).exitCode).toBe(0);
  await first.harness.lifecycle.dispose();
  const revisionsBefore = await readFile(join(pluginDir, "revisions.json"), "utf8");
  // Change the rule while bb is down, so the blocked boot sees new rules.
  const [ruleFile] = await fsPromises.readdir(rulesDir);
  const rulePath = join(rulesDir, ruleFile!);
  await writeFile(
    rulePath,
    (await readFile(rulePath, "utf8")).replace("First body", "Second body"),
  );
  await fsPromises.cp(join(pluginDir, "source"), join(pluginDir, ".source-backup-aaaaaa"), {
    recursive: true,
  });

  const blocked = await bootAgain(dataDir);
  const cli = blocked.harness.behavior;
  expect((await cli.runCli(["list", "--json"])).stdout).toContain("Second body");
  expect(await readFile(join(pluginDir, "revisions.json"), "utf8")).toBe(revisionsBefore);
  await writeFile(
    rulePath,
    (await readFile(rulePath, "utf8")).replace("Second body", "Stray body"),
  );
  const list = await cli.runCli(["list", "--json"]);
  expect(list.stdout).toContain("Second body");
  expect(list.stdout).not.toContain("Stray body");
  expect(await readFile(join(pluginDir, "revisions.json"), "utf8")).toBe(revisionsBefore);
});

// R3 #14: a startup auto-migrate whose backup removal keeps failing says so at once.
test("R3 #14: the startup auto-migrate warns when it cannot remove the replaced folder's backup", async () => {
  const dataDir = await makeTemp("r3-14-server-");
  const pluginDir = join(dataDir, "plugins/agent-instructions");
  await mkdir(pluginDir, { recursive: true });
  createLegacyDb(join(pluginDir, "data.db"));
  for (const dir of ["instructions", "rules", "skills"]) {
    await mkdir(join(pluginDir, "source", dir), { recursive: true });
  }
  const realRm = fsPromises.rm;
  const rmSpy = spyOn(fsPromises, "rm").mockImplementation(async (path, options) => {
    if (String(path).startsWith(join(pluginDir, ".source-backup-"))) throw injected();
    return realRm(path, options);
  });
  cleanup.push(() => rmSpy.mockRestore());
  const instance = await bootAgain(dataDir);
  rmSpy.mockRestore();
  const marker = JSON.parse(await readFile(join(pluginDir, "restore-pending.json"), "utf8"));
  expect(marker.state).toBe("drop");
  expect(
    instance.harness.inspection.logEntries.some(
      (l) =>
        l.level === "warn" &&
        l.message.includes("could not remove the replaced folder's backup") &&
        l.message.includes(marker.backup),
    ),
  ).toBe(true);
  // The migration itself committed and publishes.
  await publishesSettled(dataDir, "agent-instructions");
  expect(await readFile(join(dataDir, "AGENTS.md"), "utf8")).toContain("Doc 1 body.");
});

// R3 #11: the boot-path twin of R3 #7. A startup auto-migrate whose swap loses both renames keeps
// its backup, blocks without publishing, and the next boot restores it and migrates.
test("R3 #11: a double rename failure in the startup auto-migrate swap restores on the next boot", async () => {
  const dataDir = await makeTemp("r3-11-server-");
  const pluginDir = join(dataDir, "plugins/agent-instructions");
  const sourceDir = join(pluginDir, "source");
  await mkdir(pluginDir, { recursive: true });
  createLegacyDb(join(pluginDir, "data.db"));
  // An empty skeleton with no migration.json: boot auto-migrates by swapping it out.
  for (const dir of ["instructions", "rules", "skills"]) {
    await mkdir(join(sourceDir, dir), { recursive: true });
  }
  const renames = failSwapRenames(pluginDir, sourceDir);
  const blocked = await bootAgain(dataDir);
  renames.spy.mockRestore();
  expect(renames.markerAtMoveAside).toEqual([expect.objectContaining({ state: "restore" })]);
  expect(existsSync(sourceDir)).toBe(false);
  const marker = JSON.parse(await readFile(join(pluginDir, "restore-pending.json"), "utf8"));
  expect(marker.state).toBe("restore");
  expect(existsSync(join(pluginDir, marker.backup))).toBe(true);
  await new Promise((r) => setTimeout(r, 200));
  expect(existsSync(join(dataDir, "AGENTS.md"))).toBe(false);
  expect((await blocked.harness.behavior.runCli(["publish"])).exitCode).not.toBe(0);
  // Recovery froze the store, so no edit recreates source/ in front of the backup.
  expect((await blocked.harness.behavior.runCli(["add", "a new rule"])).exitCode).not.toBe(0);
  expect(existsSync(sourceDir)).toBe(false);
  await blocked.harness.lifecycle.dispose();

  const next = await bootAgain(dataDir);
  await publishesSettled(dataDir, "agent-instructions");
  expect(existsSync(join(pluginDir, marker.backup))).toBe(false);
  expect(existsSync(join(pluginDir, "restore-pending.json"))).toBe(false);
  expect(await readFile(join(sourceDir, "instructions/doc_1.md"), "utf8")).toContain("Doc 1 body.");
  expect(await readFile(join(dataDir, "AGENTS.md"), "utf8")).toContain("Doc 1 body.");
  expect((await next.harness.behavior.runCli(["publish"])).exitCode).toBe(0);
});

// R3 #12: an unreadable marker is cleared with a warning naming it, never acted on, so the
// backup beside source/ is kept and blocks as unnamed; migrate is not refused forever.
test("R3 #12: boot clears an unreadable restore marker with a warning and keeps the backup", async () => {
  const { dataDir, pluginDir, instance } = await bootMigrated("r3-12-server-");
  await instance.harness.lifecycle.dispose();
  const markerPath = join(pluginDir, "restore-pending.json");
  const backupDir = join(pluginDir, ".source-backup-cccccc");
  await fsPromises.cp(join(pluginDir, "source"), backupDir, { recursive: true });
  await writeText(markerPath, "{not json");

  const next = await bootAgain(dataDir);
  expect(existsSync(markerPath)).toBe(false);
  expect(existsSync(backupDir)).toBe(true);
  expect(
    next.harness.inspection.logEntries.some(
      (l) => l.message.includes(markerPath) && l.message.includes("could not be read"),
    ),
  ).toBe(true);
  expect((await next.harness.behavior.runCli(["publish"])).exitCode).not.toBe(0);
  await next.harness.lifecycle.dispose();

  // The operator keeps source/ by deleting the backup; migrate works again.
  await removeTree(backupDir);
  const resolved = await bootAgain(dataDir);
  expect((await resolved.harness.behavior.runCli(["migrate", "--apply", "--force"])).exitCode).toBe(
    0,
  );
});

/** Instructions the plugin's agent configuration gives a session on the server host. */
function resolveFor(instance: Awaited<ReturnType<typeof bootAgain>>): string {
  const provider = instance.harness.registrations.agentConfigurationProvider!;
  const config = provider({
    pluginMetadata: {},
    thread: { id: "thr_1", title: null, parentThreadId: null, sourceThreadId: null },
    project: { id: "proj_1", kind: "standard", name: "p", gitRemoteUrl: null },
    environment: { id: "env_1", name: null, path: null, branchName: null },
    host: { id: "host_server", name: "Server" },
    provider: { id: "claude-code", model: "m", capabilities: {} },
  } as never);
  return config.instructions ?? "";
}

// R3 #3: Falsy-but-present KV values are unreadable legacy state, not "no rules".
for (const raw of ["", 0, false] as const) {
  test(`R3 #3: KV state ${JSON.stringify(raw)} fails explicit migrate but still boots`, async () => {
    const dataDir = await makeTemp("r3-3-falsy-kv-");
    const { bb, harness } = createFakePluginHost({
      pluginId: "agent-instructions",
      dataDir,
      sdk: {
        hosts: { list: async () => [] },
        providers: { list: async () => [] },
        projects: { list: async () => [] },
      },
    });
    cleanup.push(() => harness.lifecycle.dispose());
    await bb.storage.kv.set("state", raw);
    await plugin(bb);

    // Lenient boot ignores it and stays unblocked.
    expect((await harness.behavior.runCli(["publish"])).exitCode).toBe(0);
    const cliRes = await harness.behavior.runCli(["migrate"]);
    expect(cliRes.exitCode).not.toBe(0);
    expect(cliRes.stdout).not.toContain("PASS — 0 mismatches");
  });
}

/** The `Kept beside source/` line in `stderr`, which names the backups and set-aside folders. */
function keptLine(stderr: string): string | undefined {
  return stderr.split("\n").find((line) => line.startsWith("Kept beside source/"));
}

// R4 #1: While a block holds, a backup can be the only copy of the catalog, so neither `path`
// nor `migrate` advises deleting it; the block's own text says which copy to keep.
const onlyCopyStates = {
  "a restore marker whose restore failed": async (prefix: string) => {
    const { dataDir, pluginDir, backupDir, blocked } = await bootWithUnrestoredBackup(prefix);
    return { dataDir, pluginDir, backupDir, instance: blocked };
  },
  "a drop marker with source/ missing": async (prefix: string) => {
    const { dataDir, pluginDir, sourceDir, instance } = await bootMigrated(prefix);
    await instance.harness.lifecycle.dispose();
    const backupDir = join(pluginDir, ".source-backup-bbbbbb");
    await fsPromises.rename(sourceDir, backupDir);
    await writeText(
      join(pluginDir, "restore-pending.json"),
      JSON.stringify({ backup: ".source-backup-bbbbbb", state: "drop" }),
    );
    return { dataDir, pluginDir, backupDir, instance: await bootAgain(dataDir) };
  },
  "an unnamed backup with source/ missing": async (prefix: string) => {
    const { dataDir, pluginDir, sourceDir, instance } = await bootMigrated(prefix);
    await instance.harness.lifecycle.dispose();
    const backupDir = join(pluginDir, ".source-backup-cccccc");
    await fsPromises.rename(sourceDir, backupDir);
    return { dataDir, pluginDir, backupDir, instance: await bootAgain(dataDir) };
  },
};
for (const [state, boot] of Object.entries(onlyCopyStates)) {
  test(`R4 #1: path and migrate never advise deleting the only copy (${state})`, async () => {
    const { backupDir, instance } = await boot(`r4-1-${state.split(" ")[1]}-`);
    const cli = instance.harness.behavior;
    expect(existsSync(join(backupDir, "instructions/doc_1.md"))).toBe(true);
    for (const args of [["path"], ["migrate"], ["path", "--json"]]) {
      const run = await cli.runCli(args);
      expect(keptLine(run.stderr)).toBe(`Kept beside source/: migration backups: ${backupDir}`);
    }
    // migrate says what blocks it, which is the advice for the backup.
    expect((await cli.runCli(["migrate"])).stderr).toContain("Blocked: ");
    expect(existsSync(backupDir)).toBe(true);
  });
}

// R4 #7: Blocks that only stop publishing leave edits on: `readOnly` stays unset, and the
// CLI, `saveRules`, and `changeCatalog` all write, each reply still naming the block.
const publishOnlyBlocks: Record<string, [RegExp, (pluginDir: string) => Promise<void> | void]> = {
  "a partial source/ without migration.json": [
    /^Partial source\/ folder found/,
    async (pluginDir) => {
      createLegacyDb(join(pluginDir, "data.db"));
      await writeText(join(pluginDir, "source/instructions/doc_1.md"), "Partial doc.\n");
    },
  ],
  "an unreadable legacy data.db": [
    /^Failed to read legacy catalog/,
    async (pluginDir) => {
      await writeFile(join(pluginDir, "data.db"), "not a valid sqlite database header", "utf8");
    },
  ],
  "a failed startup migration": [
    /^Startup migration failed/,
    (pluginDir) => {
      // A skill file whose bytes do not match its recorded hash fails the export's verification.
      createLegacyDb(join(pluginDir, "data.db"), (db) => {
        db.prepare("UPDATE skill_files SET sha256 = ? WHERE skill = 'alpha'").run("0".repeat(64));
      });
    },
  ],
};
for (const [state, [reason, seed]] of Object.entries(publishOnlyBlocks)) {
  test(`R4 #7: ${state} blocks publishing but leaves edits on`, async () => {
    const dataDir = await makeTemp(`r4-7-${state.split(" ")[1]}-`);
    const pluginDir = join(dataDir, "plugins/agent-instructions");
    await mkdir(pluginDir, { recursive: true });
    await seed(pluginDir);
    const instance = await bootAgain(dataDir);
    const rpc = instance.harness.behavior;
    const rules = (await rpc.callRpc("rules", null)) as {
      revision: number;
      blocked?: string;
      readOnly?: boolean;
    };
    expect(rules.blocked).toMatch(reason);
    expect(rules.readOnly).toBeUndefined();
    const listing = (await rpc.callRpc("catalog", null)) as {
      blocked?: string;
      readOnly?: boolean;
    };
    expect(listing.blocked).toBe(rules.blocked);
    expect(listing.readOnly).toBeUndefined();

    const saved = (await rpc.callRpc("saveRules", {
      revision: rules.revision,
      rules: [{ id: "rule_ok", name: "Ok", enabled: true, instructions: "Hi.", when: ANYWHERE }],
    })) as { saved: boolean; blocked?: string; readOnly?: boolean };
    expect(saved.saved).toBe(true);
    // The save reply keeps the block, so the app's banner survives an autosave.
    expect(saved.blocked).toBe(rules.blocked);
    expect(saved.readOnly).toBeUndefined();
    expect((await rpc.runCli(["add", "From the CLI"])).exitCode).toBe(0);
    const created = (await rpc.callRpc("changeCatalog", { op: "createDoc", name: "New doc" })) as {
      outcome: string;
    };
    expect(created.outcome).toBe("saved");
    expect(resolveFor(instance)).toContain("From the CLI");
    // Publishing stays blocked throughout.
    expect((await rpc.runCli(["publish"])).exitCode).not.toBe(0);
  });
}

/** The block reason `list --json` reports, or undefined. */
async function blockOfInstance(instance: Awaited<ReturnType<typeof bootAgain>>) {
  const list = JSON.parse((await instance.harness.behavior.runCli(["list", "--json"])).stdout);
  return {
    blocked: list.blocked as string | undefined,
    readOnly: list.readOnly as boolean | undefined,
  };
}

/** Disposes `instance` and boots again, letting any boot publish finish. */
async function reboot(dataDir: string, instance: Awaited<ReturnType<typeof bootAgain>>) {
  await instance.harness.lifecycle.dispose();
  const next = await bootAgain(dataDir);
  await publishesSettled(dataDir, "agent-instructions");
  return next;
}

/** The published catalog is still the migrated one: nothing empty replaced it. */
async function expectCatalogPublished(dataDir: string) {
  expect(await readFile(join(dataDir, "AGENTS.md"), "utf8")).toContain("Doc 1 body.");
  expect(existsSync(join(dataDir, "skills/alpha"))).toBe(true);
}

// R5 #1: The reviewer's repro. With the drop marker's backup and the marker both deleted,
// source/ is missing and data.db still holds the catalog, so boot stays blocked rather than
// publishing an empty catalog; `migrate --apply` then exports it and lifts the block.
test("R5 #1: deleting a drop marker's backup and marker keeps boot blocked until migrate --apply", async () => {
  const { dataDir, pluginDir, sourceDir, instance } = await bootMigrated("r5-1-");
  await instance.harness.lifecycle.dispose();
  const backupDir = join(pluginDir, ".source-backup-bbbbbb");
  const markerPath = join(pluginDir, "restore-pending.json");
  await fsPromises.rename(sourceDir, backupDir);
  await writeText(markerPath, JSON.stringify({ backup: ".source-backup-bbbbbb", state: "drop" }));
  let current = await bootAgain(dataDir);
  expect((await blockOfInstance(current)).readOnly).toBe(true);

  await fsPromises.rm(backupDir, { recursive: true });
  await fsPromises.rm(markerPath);
  current = await reboot(dataDir, current);
  const block = await blockOfInstance(current);
  expect(block.blocked).toBe(legacyAdvice(pluginDir));
  expect(block.readOnly).toBe(true);
  expect(existsSync(sourceDir)).toBe(false);
  await expectCatalogPublished(dataDir);
  // Edits would create source/, so they are refused too.
  expect((await current.harness.behavior.runCli(["add", "a rule"])).exitCode).not.toBe(0);
  expect(existsSync(sourceDir)).toBe(false);

  // The advice's command works here and lifts the block.
  const mig = await current.harness.behavior.runCli(["migrate", "--apply"]);
  expect(mig.exitCode).toBe(0);
  expect(await blockOfInstance(current)).toEqual({ blocked: undefined, readOnly: undefined });
  expect(await readFile(join(sourceDir, "instructions/doc_1.md"), "utf8")).toContain("Doc 1 body.");
  expect((await current.harness.behavior.runCli(["add", "a rule"])).exitCode).toBe(0);
  await publishesSettled(dataDir, "agent-instructions");
  await expectCatalogPublished(dataDir);
  // Lifting the block starts the source/ watcher, so a direct edit publishes.
  await expectWatcherPublishes(dataDir, sourceDir);
});

// R5 #2: The unnamed-backup block's start-empty steps, stopped part-way with a reload, stay
// blocked with the published catalog intact; only moving data.db away as well publishes
// nothing. R5 #3–#5 follow the other restore-block reasons the same way.
test("R5 #2: an unnamed backup with source/ missing starts empty only once data.db is moved away", async () => {
  const { dataDir, pluginDir, sourceDir, instance } = await bootMigrated("r5-2-");
  await instance.harness.lifecycle.dispose();
  const backupDir = join(pluginDir, ".source-backup-cccccc");
  await fsPromises.rename(sourceDir, backupDir);
  let current = await bootAgain(dataDir);
  const { blocked } = await blockOfInstance(current);
  const dbPath = join(pluginDir, "data.db");
  expect(blocked).toContain(
    `To start empty instead, delete every backup, move ${dbPath} (if present) out of ${pluginDir}, and reload the plugin.`,
  );

  // Stopped part-way: the backups are gone but data.db remains, so boot stays blocked.
  await fsPromises.rm(backupDir, { recursive: true });
  current = await reboot(dataDir, current);
  expect((await blockOfInstance(current)).blocked).toStartWith("source/ is missing, and");
  expect(existsSync(sourceDir)).toBe(false);
  await expectCatalogPublished(dataDir);

  // The explicit choice: with data.db moved away nothing could restore it, so boot starts empty.
  await fsPromises.rename(dbPath, join(dataDir, "data.db.moved"));
  current = await reboot(dataDir, current);
  expect(await blockOfInstance(current)).toEqual({ blocked: undefined, readOnly: undefined });
  expect(existsSync(sourceDir)).toBe(true);
  expect(await readFile(join(dataDir, "AGENTS.md"), "utf8").catch(() => "")).not.toContain(
    "Doc 1 body.",
  );
});

test("R5 #3: an unnamed backup with source/ missing restores by its printed step", async () => {
  const { dataDir, pluginDir, sourceDir, instance } = await bootMigrated("r5-3-");
  await instance.harness.lifecycle.dispose();
  const backupDir = join(pluginDir, ".source-backup-cccccc");
  await fsPromises.rename(sourceDir, backupDir);
  let current = await bootAgain(dataDir);
  expect((await blockOfInstance(current)).blocked).toContain(
    `Move the right backup to ${sourceDir}, delete the rest, and reload the plugin.`,
  );
  await fsPromises.rename(backupDir, sourceDir);
  current = await reboot(dataDir, current);
  expect(await blockOfInstance(current)).toEqual({ blocked: undefined, readOnly: undefined });
  await expectCatalogPublished(dataDir);
});

test("R5 #4: a drop marker with source/ missing restores, or starts empty only explicitly", async () => {
  const { dataDir, pluginDir, sourceDir, instance } = await bootMigrated("r5-4-");
  await instance.harness.lifecycle.dispose();
  const backupDir = join(pluginDir, ".source-backup-bbbbbb");
  const markerPath = join(pluginDir, "restore-pending.json");
  const dbPath = join(pluginDir, "data.db");
  await fsPromises.rename(sourceDir, backupDir);
  await writeText(markerPath, JSON.stringify({ backup: ".source-backup-bbbbbb", state: "drop" }));
  let current = await bootAgain(dataDir);
  const { blocked } = await blockOfInstance(current);
  expect(blocked).toContain(
    `To restore it, move ${backupDir} to ${sourceDir} and reload the plugin.`,
  );
  expect(blocked).toContain(
    `To start empty instead, delete ${backupDir} and ${markerPath}, move ${dbPath} (if present) out of ${pluginDir}, and reload the plugin.`,
  );
  expect(blocked).not.toContain("migrate --apply");

  // Start-empty steps out of order: data.db first, then a reload, keeps the backup's block.
  await fsPromises.rename(dbPath, join(dataDir, "data.db.moved"));
  current = await reboot(dataDir, current);
  expect((await blockOfInstance(current)).readOnly).toBe(true);
  // Only the marker deleted: the backup is now unnamed, still blocked.
  await fsPromises.rm(markerPath);
  current = await reboot(dataDir, current);
  expect((await blockOfInstance(current)).blocked).toStartWith("source/ is missing, and no");
  await expectCatalogPublished(dataDir);
  // The restore step, even after the detour, brings the catalog back.
  await fsPromises.rename(backupDir, sourceDir);
  current = await reboot(dataDir, current);
  expect(await blockOfInstance(current)).toEqual({ blocked: undefined, readOnly: undefined });
  await expectCatalogPublished(dataDir);
});

test("R5 #5: a failed restore and a backup beside source/ name steps that keep the catalog", async () => {
  const failed = await bootWithUnrestoredBackup("r5-5a-");
  const failedReason = (await blockOfInstance(failed.blocked)).blocked;
  expect(failedReason).toContain(
    `reload the plugin to retry, or move the backup to ${failed.sourceDir} and reload.`,
  );
  expect(failedReason).not.toContain("migrate --apply");

  const { dataDir, pluginDir, sourceDir, instance } = await bootMigrated("r5-5b-");
  await instance.harness.lifecycle.dispose();
  const backupDir = join(pluginDir, ".source-backup-dddddd");
  await fsPromises.cp(sourceDir, backupDir, { recursive: true });
  let current = await bootAgain(dataDir);
  expect((await blockOfInstance(current)).blocked).toContain(
    `Keep the right copy: delete the backups to keep source/, or move ${sourceDir} away, move one backup to ${sourceDir}, and delete the rest; then reload the plugin.`,
  );
  // Replacing source/ stopped part-way (moved away, backup not yet moved in) stays blocked.
  await fsPromises.rename(sourceDir, join(dataDir, "source.moved"));
  current = await reboot(dataDir, current);
  expect((await blockOfInstance(current)).readOnly).toBe(true);
  expect(existsSync(sourceDir)).toBe(false);
  await fsPromises.rename(backupDir, sourceDir);
  current = await reboot(dataDir, current);
  expect(await blockOfInstance(current)).toEqual({ blocked: undefined, readOnly: undefined });
  await expectCatalogPublished(dataDir);
});

test("R5 #6: a missing source/ without data.db starts empty as before", async () => {
  const { dataDir, pluginDir, sourceDir, instance } = await bootMigrated("r5-6-");
  await fsPromises.rm(join(pluginDir, "data.db"));
  await fsPromises.rm(sourceDir, { recursive: true });
  const current = await reboot(dataDir, instance);
  expect(await blockOfInstance(current)).toEqual({ blocked: undefined, readOnly: undefined });
  expect(existsSync(sourceDir)).toBe(true);
});

/** The legacy block's whole text when data.db holds a catalog to export. */
function legacyAdvice(pluginDir: string): string {
  const db = join(pluginDir, "data.db");
  return (
    `source/ is missing, and ${db} still holds the catalog it was exported from. ` +
    "Publishing, mirror sync, and edits stay blocked so an empty catalog never replaces the published one. " +
    "Run `bb agent-instructions migrate --apply` to export it again; changes made after that export are not in data.db. " +
    `To start empty instead, move ${db} out of ${pluginDir} and reload the plugin.`
  );
}

/** A direct edit to a doc in source/ reaches AGENTS.md through the watcher alone. */
async function expectWatcherPublishes(dataDir: string, sourceDir: string) {
  const docPath = join(sourceDir, "instructions/doc_1.md");
  const text = await readFile(docPath, "utf8");
  await writeFile(docPath, text.replace("Doc 1 body.", "Doc 1 edited on disk."), "utf8");
  await waitFor(
    async () =>
      (await readFile(join(dataDir, "AGENTS.md"), "utf8")).includes("Doc 1 edited on disk."),
    5_000,
  );
}

/** What `migrate --apply` prints when it refuses a thin export; `said` ends with its full stop. */
const refusedThin = (said: string, pluginDir: string) =>
  `Refusing to migrate: ${said} To start empty, move ${join(pluginDir, "data.db")} out of ${pluginDir} and reload the plugin, or pass --force.\n`;

/** Empties a legacy data.db's catalog tables, keeping its schema. */
const emptySchemaDb = (dbPath: string) =>
  createLegacyDb(dbPath, (db) => {
    db.exec("DELETE FROM skill_files; DELETE FROM skills; DELETE FROM instruction_docs;");
  });

// R6 #1: data.db that holds no catalog is no copy to restore from: the block says so and offers
// only the start-empty step, and `migrate --apply` refuses the empty export unless --force.
// A zero-byte file and one with no tables open as empty SQLite databases; a garbage file
// cannot be read at all.
const emptyExport = (dbPath: string) =>
  `${dbPath} holds no docs, skills, or rules, so an export would be empty.`;
const catalogFreeDbs: Record<
  string,
  [(dbPath: string) => string, (dbPath: string) => Promise<void> | void]
> = {
  "an empty schema": [emptyExport, emptySchemaDb],
  "a zero-byte file": [emptyExport, (dbPath) => writeFile(dbPath, "")],
  "a database with no tables": [
    emptyExport,
    (dbPath) => {
      const db = new Database(dbPath);
      db.exec("CREATE TABLE unrelated (x INTEGER)");
      db.close();
    },
  ],
  "garbage bytes": [
    (dbPath) =>
      `${dbPath} cannot be read (file is not a database), so there is no catalog to export from it.`,
    (dbPath) => writeFile(dbPath, "this is not a sqlite database, just text padding ".repeat(20)),
  ],
};
for (const [shape, [said, write]] of Object.entries(catalogFreeDbs)) {
  test(`R6 #1: a data.db with ${shape} never re-exports an empty catalog`, async () => {
    const { dataDir, pluginDir, sourceDir, instance } = await bootMigrated(
      `r6-1-${shape.split(" ")[1]}-`,
    );
    const dbPath = join(pluginDir, "data.db");
    await fsPromises.rm(dbPath);
    await write(dbPath);
    await fsPromises.rm(sourceDir, { recursive: true });
    const current = await reboot(dataDir, instance);
    const { blocked, readOnly } = await blockOfInstance(current);
    expect(readOnly).toBe(true);
    expect(blocked).toBe(
      `source/ is missing, and ${said(dbPath)} ` +
        "Publishing, mirror sync, and edits stay blocked so an empty catalog never replaces the published one. " +
        `To start empty, move ${dbPath} out of ${pluginDir} and reload the plugin.`,
    );
    expect(blocked).not.toContain("migrate --apply");

    const mig = await current.harness.behavior.runCli(["migrate", "--apply"]);
    expect(mig.exitCode).not.toBe(0);
    expect(existsSync(sourceDir)).toBe(false);
    expect((await blockOfInstance(current)).readOnly).toBe(true);
    await publishesSettled(dataDir, "agent-instructions");
    await expectCatalogPublished(dataDir);
  });
}

test("R6 #2: --force exports an empty data.db on purpose and lifts the block", async () => {
  const { dataDir, pluginDir, sourceDir, instance } = await bootMigrated("r6-2-");
  const dbPath = join(pluginDir, "data.db");
  await fsPromises.rm(dbPath);
  emptySchemaDb(dbPath);
  await fsPromises.rm(sourceDir, { recursive: true });
  const current = await reboot(dataDir, instance);
  const refused = await current.harness.behavior.runCli(["migrate", "--apply"]);
  expect(refused.stderr).toBe(refusedThin(emptyExport(dbPath), pluginDir));
  await expectCatalogPublished(dataDir);
  const forced = await current.harness.behavior.runCli(["migrate", "--apply", "--force"]);
  expect(forced.exitCode).toBe(0);
  expect(await blockOfInstance(current)).toEqual({ blocked: undefined, readOnly: undefined });
});

// R6 #3: The reviewer's watch repro. Before, `migrate --apply` lifted the legacy block but left
// the watcher unstarted, so direct edits to source/ were never published.
test("R6 #3: migrate --apply that lifts the legacy block starts the source/ watcher", async () => {
  const { dataDir, sourceDir, instance } = await bootMigrated("r6-3-");
  await fsPromises.rm(sourceDir, { recursive: true });
  const current = await reboot(dataDir, instance);
  expect((await blockOfInstance(current)).readOnly).toBe(true);
  expect((await current.harness.behavior.runCli(["migrate", "--apply"])).exitCode).toBe(0);
  await publishesSettled(dataDir, "agent-instructions");
  await expectWatcherPublishes(dataDir, sourceDir);
});

/** Boots with the legacy KV rules a pre-migration bb kept, which the plugin never deletes. */
async function bootWithKvRules(dataDir: string) {
  const next = createFakePluginHost({ pluginId: "agent-instructions", dataDir, sdk: noHostsSdk });
  cleanup.push(() => next.harness.lifecycle.dispose());
  await next.bb.storage.kv.set("state", {
    revision: 1,
    rules: [{ id: "rule_kv", name: "KV", enabled: true, instructions: "KV rule.", when: ANYWHERE }],
  });
  await plugin(next.bb);
  await publishesSettled(dataDir, "agent-instructions");
  return next;
}

// R6 #4: The reviewer's KV repro. Legacy KV rules survive migration, so an emptied data.db
// plus those rules must not count as a catalog to restore: re-exporting would bring back only
// the rules and remove the published docs and skills, so it takes --force.
test("R6 #4: legacy KV rules alone never make an empty data.db a restore source", async () => {
  const dataDir = await makeTemp("r6-4-");
  const pluginDir = join(dataDir, "plugins/agent-instructions");
  const sourceDir = join(pluginDir, "source");
  const dbPath = join(pluginDir, "data.db");
  await mkdir(pluginDir, { recursive: true });
  createLegacyDb(dbPath);
  const first = await bootWithKvRules(dataDir);
  await expectCatalogPublished(dataDir);
  await first.harness.lifecycle.dispose();
  await fsPromises.rm(dbPath);
  emptySchemaDb(dbPath);
  await fsPromises.rm(sourceDir, { recursive: true });

  const current = await bootWithKvRules(dataDir);
  const onlyRules = `${dbPath} holds no docs or skills, so an export would bring back only 1 legacy rule and remove the published docs and skills.`;
  expect(await blockOfInstance(current)).toEqual({
    blocked:
      `source/ is missing, and ${onlyRules} ` +
      "Publishing, mirror sync, and edits stay blocked so an empty catalog never replaces the published one. " +
      `To start empty, move ${dbPath} out of ${pluginDir} and reload the plugin. ` +
      "To restore only those rules anyway, run `bb agent-instructions migrate --apply --force`.",
    readOnly: true,
  });
  const refused = await current.harness.behavior.runCli(["migrate", "--apply"]);
  expect(refused.exitCode).toBe(1);
  expect(refused.stderr).toBe(refusedThin(onlyRules, pluginDir));
  expect(existsSync(sourceDir)).toBe(false);
  await publishesSettled(dataDir, "agent-instructions");
  await expectCatalogPublished(dataDir);

  // --force is the explicit choice to keep only the rules.
  expect((await current.harness.behavior.runCli(["migrate", "--apply", "--force"])).exitCode).toBe(
    0,
  );
  expect(resolveFor(current)).toContain("KV rule.");
});

// R6 #5: The thin-export refusal applies only while legacy-blocked. A first install whose
// data.db is empty is not blocked, and `migrate --apply` there exports normally.
test("R6 #5: an empty data.db outside a legacy block is not refused as a thin export", async () => {
  const dataDir = await makeTemp("r6-5-");
  const pluginDir = join(dataDir, "plugins/agent-instructions");
  await mkdir(pluginDir, { recursive: true });
  emptySchemaDb(join(pluginDir, "data.db"));
  const instance = await bootAgain(dataDir);
  expect(await blockOfInstance(instance)).toEqual({ blocked: undefined, readOnly: undefined });
  const mig = await instance.harness.behavior.runCli(["migrate", "--apply"]);
  expect(mig.stderr).not.toContain("Refusing to migrate");
  expect(mig.exitCode).toBe(0);
});

// R7 #1: The `--force` hint follows the export's rule count, not its wording, so a data
// directory whose path reads "legacy rule" gets no hint when there are no rules to restore.
test("R7 #1: a data dir named like a legacy rule gets no --force hint for an empty export", async () => {
  const { dataDir, pluginDir, sourceDir, instance } = await bootMigrated("r7-1 legacy rule-");
  expect(pluginDir).toContain("legacy rule");
  const dbPath = join(pluginDir, "data.db");
  await fsPromises.rm(dbPath);
  emptySchemaDb(dbPath);
  await fsPromises.rm(sourceDir, { recursive: true });
  const current = await reboot(dataDir, instance);
  expect(await blockOfInstance(current)).toEqual({
    blocked:
      `source/ is missing, and ${emptyExport(dbPath)} ` +
      "Publishing, mirror sync, and edits stay blocked so an empty catalog never replaces the published one. " +
      `To start empty, move ${dbPath} out of ${pluginDir} and reload the plugin.`,
    readOnly: true,
  });
  const refused = await current.harness.behavior.runCli(["migrate", "--apply"]);
  expect(refused.exitCode).toBe(1);
  expect(refused.stderr).toBe(refusedThin(emptyExport(dbPath), pluginDir));
  await expectCatalogPublished(dataDir);
});

// R7 #2: Docs alone, or skills alone, are a catalog data.db can restore; each is offered and
// exported like the full one.
const halfCatalogs: Record<string, [string, string]> = {
  "docs only": ["DELETE FROM skill_files; DELETE FROM skills;", "instructions/doc_1.md"],
  "skills only": ["DELETE FROM instruction_docs;", "skills/alpha/SKILL.md"],
};
for (const [shape, [sql, exported]] of Object.entries(halfCatalogs)) {
  test(`R7 #2: a data.db with ${shape} still restores source/`, async () => {
    const { dataDir, pluginDir, sourceDir, instance } = await bootMigrated(
      `r7-2-${shape.split(" ")[0]}-`,
    );
    const dbPath = join(pluginDir, "data.db");
    await fsPromises.rm(dbPath);
    createLegacyDb(dbPath, (db) => db.exec(sql));
    await fsPromises.rm(sourceDir, { recursive: true });
    const current = await reboot(dataDir, instance);
    expect(await blockOfInstance(current)).toEqual({
      blocked: legacyAdvice(pluginDir),
      readOnly: true,
    });
    const mig = await current.harness.behavior.runCli(["migrate", "--apply"]);
    expect(mig.exitCode).toBe(0);
    expect(existsSync(join(sourceDir, exported))).toBe(true);
    expect(await blockOfInstance(current)).toEqual({ blocked: undefined, readOnly: undefined });
  });
}

// R7 #3: The thin-export text names published docs and skills only when the first export had
// some; after a rules-only first export, anything published was added since.
test("R7 #3: a rules-only first export is not said to remove published docs and skills", async () => {
  const dataDir = await makeTemp("r7-3-");
  const pluginDir = join(dataDir, "plugins/agent-instructions");
  const dbPath = join(pluginDir, "data.db");
  await mkdir(pluginDir, { recursive: true });
  emptySchemaDb(dbPath);
  const first = await bootWithKvRules(dataDir);
  expect(JSON.parse(await readFile(join(pluginDir, "migration.json"), "utf8"))).toMatchObject({
    docs: 0,
    skills: 0,
    rules: 1,
  });
  await first.harness.lifecycle.dispose();
  await fsPromises.rm(join(pluginDir, "source"), { recursive: true });
  const current = await bootWithKvRules(dataDir);
  const said = `${dbPath} holds no docs or skills, so an export would bring back only 1 legacy rule and remove any docs and skills added since the migration.`;
  expect((await blockOfInstance(current)).blocked).toBe(
    `source/ is missing, and ${said} ` +
      "Publishing, mirror sync, and edits stay blocked so an empty catalog never replaces the published one. " +
      `To start empty, move ${dbPath} out of ${pluginDir} and reload the plugin. ` +
      "To restore only those rules anyway, run `bb agent-instructions migrate --apply --force`.",
  );
  expect((await current.harness.behavior.runCli(["migrate", "--apply"])).stderr).toBe(
    refusedThin(said, pluginDir),
  );
});

/** Boots with legacy KV state that cannot be parsed as rules. */
async function bootWithUnreadableKv(dataDir: string) {
  const next = createFakePluginHost({ pluginId: "agent-instructions", dataDir, sdk: noHostsSdk });
  cleanup.push(() => next.harness.lifecycle.dispose());
  await next.bb.storage.kv.set("state", "corrupt-not-an-object");
  await plugin(next.bb);
  await publishesSettled(dataDir, "agent-instructions");
  return next;
}

// R7 #4: With unreadable legacy KV rules and a data.db holding docs, the block's advice is the
// command that works there: plain `migrate --apply` refuses, and `--force` exports data.db
// without the rules, saying so. Outside the block, unreadable rules still fail even with --force.
test("R7 #4: unreadable KV rules beside a restorable data.db: the offered command succeeds", async () => {
  const { dataDir, pluginDir, sourceDir, instance } = await bootMigrated("r7-4-");
  await instance.harness.lifecycle.dispose();
  await fsPromises.rm(sourceDir, { recursive: true });
  const current = await bootWithUnreadableKv(dataDir);
  const db = join(pluginDir, "data.db");
  expect(await blockOfInstance(current)).toEqual({
    blocked:
      `source/ is missing, and ${db} still holds the catalog it was exported from. ` +
      "Publishing, mirror sync, and edits stay blocked so an empty catalog never replaces the published one. " +
      "The legacy rules saved before the migration cannot be read, so run `bb agent-instructions migrate --apply --force` to export it again without them; changes made after that export are not in data.db. " +
      `To start empty instead, move ${db} out of ${pluginDir} and reload the plugin.`,
    readOnly: true,
  });
  // The dry run previews the same choice.
  const preview = await current.harness.behavior.runCli(["migrate"]);
  expect(preview.exitCode).toBe(1);
  expect(preview.stderr).toContain("To export data.db without them, pass --force.");
  const forcedPreview = await current.harness.behavior.runCli(["migrate", "--force"]);
  expect(forcedPreview.exitCode).toBe(0);
  expect(forcedPreview.stderr).toContain(
    "Skipped the legacy rules saved before the migration: they cannot be read.",
  );
  expect(existsSync(sourceDir)).toBe(false);

  const plain = await current.harness.behavior.runCli(["migrate", "--apply"]);
  expect(plain.exitCode).toBe(1);
  expect(plain.stderr).toBe(
    "Refusing to migrate: the legacy rules saved before the migration cannot be read. To export data.db without them, pass --force.\n",
  );
  expect(existsSync(sourceDir)).toBe(false);
  await expectCatalogPublished(dataDir);

  const forced = await current.harness.behavior.runCli(["migrate", "--apply", "--force"]);
  expect(forced.exitCode).toBe(0);
  expect(forced.stderr).toContain(
    "Skipped the legacy rules saved before the migration: they cannot be read.",
  );
  expect(await blockOfInstance(current)).toEqual({ blocked: undefined, readOnly: undefined });
  expect(await readFile(join(sourceDir, "instructions/doc_1.md"), "utf8")).toContain("Doc 1 body.");

  // Unblocked now, so an explicit migrate is strict again, --force or not.
  const strict = await current.harness.behavior.runCli(["migrate", "--apply", "--force"]);
  expect(strict.exitCode).not.toBe(0);
  expect(strict.stderr).not.toContain("Skipped the legacy rules");
});

// R7 #5: Unreadable KV rules beside a data.db that holds no catalog: `migrate --apply` refuses
// it as the thin export it is, not as unreadable rules that --force would skip.
test("R7 #5: unreadable KV rules beside an empty data.db are refused as a thin export", async () => {
  const { dataDir, pluginDir, sourceDir, instance } = await bootMigrated("r7-5-");
  await instance.harness.lifecycle.dispose();
  const dbPath = join(pluginDir, "data.db");
  await fsPromises.rm(dbPath);
  emptySchemaDb(dbPath);
  await fsPromises.rm(sourceDir, { recursive: true });
  const current = await bootWithUnreadableKv(dataDir);
  const { blocked } = await blockOfInstance(current);
  expect(blocked).toContain(emptyExport(dbPath));
  expect(blocked).not.toContain("--force");
  const refused = await current.harness.behavior.runCli(["migrate", "--apply"]);
  expect(refused.exitCode).toBe(1);
  expect(refused.stderr).toBe(refusedThin(emptyExport(dbPath), pluginDir));
  expect(existsSync(sourceDir)).toBe(false);

  // With a data.db that cannot be read at all, nothing is exported either.
  await fsPromises.rm(dbPath);
  await writeFile(dbPath, "this is not a sqlite database, just text padding ".repeat(20));
  const garbage = await current.harness.behavior.runCli(["migrate", "--apply"]);
  expect(garbage.exitCode).not.toBe(0);
  expect(garbage.stderr).not.toContain("pass --force");
  expect(existsSync(sourceDir)).toBe(false);
  await expectCatalogPublished(dataDir);
});
