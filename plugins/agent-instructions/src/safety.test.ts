import { afterEach, expect, test } from "vite-plus/test";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import * as fsPromises from "node:fs/promises";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  createFakePluginHost,
  makeHostResponse,
  makeThreadResponse,
} from "@get-bb/plugin-sdk/testing";
import { experimental_createHostEntryHarness } from "@get-bb/plugin-sdk/testing/host";
import { turnsEnded } from "./server/publish/turns.ts";
import { pluginFolder } from "./server/publish/user-tier.ts";
import hostEntry from "./host.ts";
import plugin from "./server/server.ts";
import { isReadOnlyRefusal } from "./core/block.ts";
import { ANYWHERE } from "./core/rules.ts";
import { syncHostMethods } from "./contract/mirror.ts";
import {
  conflictPathFor,
  isSafeSyncPath,
  MAX_SYNC_FILE_BYTES,
  MAX_SYNC_PATH_BYTES,
  sha256Bytes,
} from "./core/sync-paths.ts";
import { readSyncFile, SymlinkRefusedError } from "./files/sync-tree.ts";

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

// #8: Partial source/ beside data.db without migration.json must not silently truncate published catalog.
test("#8: partial source/ beside data.db without migration.json blocks without truncating published catalog", async () => {
  const dataDir = await makeTemp("safety-8-server-");
  const pluginDir = join(dataDir, "plugins/agent-instructions");
  const sourceDir = join(pluginDir, "source");
  const dbPath = join(pluginDir, "data.db");
  await writeText(dbPath, "legacy-db-placeholder-never-opened");

  // Pre-seed a partial source/ with only 1 file and NO migration.json, plus existing published links.
  await writeText(join(sourceDir, "instructions/doc_1.md"), "Doc 1 body.\n");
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

  let current = await bootAgain(dataDir);
  await new Promise((r) => setTimeout(r, 150));
  await turnsEnded(pluginFolder(dataDir, "agent-instructions"));

  // Must NOT silently unlink alpha or overwrite AGENTS.md, and must not write migration.json.
  expect(existsSync(join(dataDir, "skills/alpha"))).toBe(true);
  expect(existsSync(join(dataDir, "AGENTS.md"))).toBe(true);
  expect(await readFile(join(dataDir, "AGENTS.md"), "utf8")).toBe("Existing global doc.\n");
  expect(existsSync(join(pluginDir, "migration.json"))).toBe(false);

  const { blocked, readOnly } = await blockOfInstance(current);
  expect(readOnly).toBe(true);
  expect(blocked).not.toContain("migration.json");
  expect(blocked).toContain(
    `Confirm ${sourceDir} holds the right catalog, move ${dbPath} out of ${pluginDir}, and reload the plugin.`,
  );
  expect(blocked).toContain(
    `If ${sourceDir} is empty or not the right catalog, restore ${sourceDir} from a backup or another machine's mirror first, then move ${dbPath} out of ${pluginDir} and reload the plugin.`,
  );
  expect((await current.harness.behavior.runCli(["publish"])).exitCode).not.toBe(0);
  expect((await current.harness.behavior.runCli(["add", "nope"])).exitCode).not.toBe(0);
  expect(existsSync(join(dataDir, "skills/alpha"))).toBe(true);
  expect(existsSync(join(dataDir, "AGENTS.md"))).toBe(true);
  expect(await readFile(join(dataDir, "AGENTS.md"), "utf8")).toBe("Existing global doc.\n");

  // Following the printed step (move data.db out of pluginDir and reload) lifts the block.
  await fsPromises.rename(dbPath, join(dataDir, "data.db.moved"));
  current = await reboot(dataDir, current);
  expect(await blockOfInstance(current)).toEqual({ blocked: undefined, readOnly: undefined });
  expect((await current.harness.behavior.runCli(["publish"])).exitCode).toBe(0);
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

// R2 #3: Unreadable/corrupt data.db with missing source/ and no migration.json must block without opening data.db or unlinking live user-tier entries.
test("R2 #3: unreadable legacy data.db with missing source/ blocks publishing and preserves user-tier links", async () => {
  const dataDir = await makeTemp("r2-3-corrupt-db-");
  const pluginDir = join(dataDir, "plugins/agent-instructions");
  const sourceDir = join(pluginDir, "source");
  const dbPath = join(pluginDir, "data.db");
  await mkdir(pluginDir, { recursive: true });
  // Corrupt SQLite file (invalid header), missing source/, no migration.json.
  await writeFile(dbPath, "not a valid sqlite database header", "utf8");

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

  let current = await bootAgain(dataDir);
  await new Promise((r) => setTimeout(r, 150));
  await turnsEnded(pluginFolder(dataDir, "agent-instructions"));

  expect(existsSync(sourceDir)).toBe(false);
  expect(existsSync(join(dataDir, "skills/alpha"))).toBe(true);
  expect(existsSync(join(dataDir, "AGENTS.md"))).toBe(true);

  const { blocked, readOnly } = await blockOfInstance(current);
  expect(readOnly).toBe(true);
  expect(blocked).not.toContain("migration.json");
  expect(blocked).toContain(
    `To start empty on purpose, move ${dbPath} out of ${pluginDir} and reload the plugin.`,
  );

  // Explicit CLI publish and edits must also be refused while blocked.
  expect((await current.harness.behavior.runCli(["publish"])).exitCode).not.toBe(0);
  expect((await current.harness.behavior.runCli(["add", "blocked"])).exitCode).not.toBe(0);
  expect(existsSync(sourceDir)).toBe(false);
  expect(existsSync(join(dataDir, "skills/alpha"))).toBe(true);
  expect(existsSync(join(dataDir, "AGENTS.md"))).toBe(true);

  // Following the printed start-empty step lifts the block.
  await fsPromises.rename(dbPath, join(dataDir, "data.db.moved"));
  current = await reboot(dataDir, current);
  expect(await blockOfInstance(current)).toEqual({ blocked: undefined, readOnly: undefined });
  expect(existsSync(sourceDir)).toBe(true);
});

// R2 #7: While the source guard blocks boot on partial source/ + data.db without migration.json,
// the file watcher stays off and no trigger (boot, CLI sync, CLI publish, or mirror-sync service)
// may publish or mirror-sync.
test("R2 #7: blocked source guard keeps watcher off and refuses CLI publish, CLI sync, and mirror-sync", async () => {
  const dataDir = await makeTemp("r2-7-blocked-");
  const hostDataDir = await makeTemp("r2-7-host-");
  const pluginDir = join(dataDir, "plugins/agent-instructions");
  await mkdir(pluginDir, { recursive: true });
  await writeText(join(pluginDir, "data.db"), "legacy-db-placeholder-never-opened");

  // Original R2 #7 fixture: partial source/ with no migration.json + existing published links.
  await writeText(join(pluginDir, "source/instructions/doc_1.md"), "Partial doc.\n");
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
  const service = harness.behavior.runService("mirror-sync");
  cleanup.push(async () => {
    service.controller.abort();
    await service.done;
  });

  // Direct disk edit under source/ must not trigger a publish (watcher stays off while blocked).
  await writeText(join(pluginDir, "source/instructions/touched.md"), "Touched.\n");
  await new Promise((r) => setTimeout(r, 350));
  expect(existsSync(join(dataDir, "skills/alpha"))).toBe(true);
  expect(existsSync(join(dataDir, "AGENTS.md"))).toBe(true);
  expect(await readFile(join(dataDir, "AGENTS.md"), "utf8")).toBe("Existing global doc.\n");

  // CLI sync must refuse and NOT push partial source/ to Mac mirror.
  const syncRes = await harness.behavior.runCli(["sync"]);
  expect(syncRes.exitCode).not.toBe(0);
  expect(existsSync(join(hostDataDir, "mirror/instructions/doc_1.md"))).toBe(false);

  // CLI publish must refuse and keep the published catalog intact.
  const pubRes = await harness.behavior.runCli(["publish"]);
  expect(pubRes.exitCode).not.toBe(0);
  expect(existsSync(join(dataDir, "skills/alpha"))).toBe(true);
  expect(existsSync(join(dataDir, "AGENTS.md"))).toBe(true);
  expect(await readFile(join(dataDir, "AGENTS.md"), "utf8")).toBe("Existing global doc.\n");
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

const noHostsSdk = {
  hosts: { list: async () => [] },
  providers: { list: async () => [] },
  projects: { list: async () => [] },
};

async function bootAgain(dataDir: string) {
  const next = createFakePluginHost({ pluginId: "agent-instructions", dataDir, sdk: noHostsSdk });
  cleanup.push(() => next.harness.lifecycle.dispose());
  await plugin(next.bb);
  return next;
}

/**
 * Seeds a post-migration plugin dir (`source/` with 2 docs and 1 skill, plus `migration.json`
 * and an untouched `data.db` placeholder), boots, and waits for its publish to finish.
 */
async function bootSeededCatalog(prefix: string) {
  const dataDir = await makeTemp(prefix);
  const pluginDir = join(dataDir, "plugins/agent-instructions");
  const sourceDir = join(pluginDir, "source");
  await writeText(
    join(sourceDir, "instructions/doc_1.md"),
    "---\nname: Doc One\nenabled: true\norder: 0\n---\n\nDoc 1 body.",
  );
  await writeText(
    join(sourceDir, "instructions/doc_2.md"),
    "---\nname: Doc Two\nenabled: true\norder: 1\n---\n\nDoc 2 body.",
  );
  await writeText(
    join(sourceDir, "skills/alpha/SKILL.md"),
    "---\nname: alpha\ndescription: Alpha\n---\n\nBody\n",
  );
  await writeText(
    join(pluginDir, "migration.json"),
    JSON.stringify({ version: 1, migratedAt: "2026-11-26T00:00:00.000Z", docs: 2, skills: 1 }),
  );
  // Plain non-SQLite bytes prove nothing opens or parses data.db.
  await writeText(join(pluginDir, "data.db"), "legacy-db-placeholder-never-opened");

  const instance = await bootAgain(dataDir);
  await turnsEnded(pluginFolder(dataDir, "agent-instructions"));
  expect(await readFile(join(dataDir, "AGENTS.md"), "utf8")).toContain("Doc 1 body.");
  expect(existsSync(join(dataDir, "skills/alpha"))).toBe(true);
  return { dataDir, pluginDir, sourceDir, instance };
}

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
  await turnsEnded(pluginFolder(dataDir, "agent-instructions"));
  return next;
}

/** The published catalog is still the seeded one: nothing empty replaced it. */
async function expectCatalogPublished(dataDir: string) {
  expect(await readFile(join(dataDir, "AGENTS.md"), "utf8")).toContain("Doc 1 body.");
  expect(existsSync(join(dataDir, "skills/alpha"))).toBe(true);
}

// R3 #5: A backup no restore marker names, beside a source/ nothing vouches for, blocks publishing
// and mirror sync until the operator keeps one copy; neither copy is restored or deleted.
test("R3 #5: an unvouched source/ beside a marker-less backup never publishes over the catalog", async () => {
  const { dataDir, pluginDir, sourceDir, instance } = await bootSeededCatalog("r3-5-server-");
  await instance.harness.lifecycle.dispose();
  const backupDir = join(pluginDir, ".source-backup-aaaaaa");
  await fsPromises.rename(sourceDir, backupDir);
  await writeText(join(sourceDir, "instructions/a.md"), "Stray edit.\n");

  const next = await bootAgain(dataDir);
  await turnsEnded(pluginFolder(dataDir, "agent-instructions"));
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
  const path = await cli.runCli(["path", "--json"]);
  expect(JSON.parse(path.stdout).blocked).toContain(backupDir);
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

// R3 #9: A `drop` marker with source/ missing never deletes the backup or creates source/.
test("R3 #9: a drop marker with source/ missing never deletes the backup", async () => {
  const { dataDir, pluginDir, sourceDir, instance } = await bootSeededCatalog("r3-9-server-");
  await instance.harness.lifecycle.dispose();
  const backupDir = join(pluginDir, ".source-backup-bbbbbb");
  const markerPath = join(pluginDir, "restore-pending.json");
  await fsPromises.rename(sourceDir, backupDir);
  await writeText(markerPath, JSON.stringify({ backup: ".source-backup-bbbbbb", state: "drop" }));

  const next = await bootAgain(dataDir);
  expect(existsSync(join(backupDir, "instructions/doc_1.md"))).toBe(true);
  expect(existsSync(markerPath)).toBe(true);
  expect(existsSync(sourceDir)).toBe(false);
  const publish = await next.harness.behavior.runCli(["publish"]);
  expect(publish.exitCode).not.toBe(0);
  expect(`${publish.stdout}${publish.stderr}`).toContain(backupDir);
  await new Promise((r) => setTimeout(r, 200));
  expect(await readFile(join(dataDir, "AGENTS.md"), "utf8")).toContain("Doc 1 body.");
  expect(existsSync(join(dataDir, "skills/alpha"))).toBe(true);
});

// R3 #10: a leftover backup beside a good source/ blocks publishing and edits,
// keeps serving source/'s rules and catalog read-only, and reports the block.
test("R3 #10: a blocked store with source/ present still serves its rules and reports the block", async () => {
  const { dataDir, pluginDir, instance: first } = await bootSeededCatalog("r3-10-server-");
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
  expect(list.stderr).toContain("Blocked: Leftover backup folder(s)");
  // The catalog CLI reads the store's listing: docs and skills are served, with the block.
  const catalog = JSON.parse((await cli.runCli(["catalog", "--json"])).stdout);
  expect(catalog.blocked).toContain(".source-backup-aaaaaa");
  expect(catalog.docs.map((d: { id: string }) => d.id)).toEqual(["doc_1", "doc_2"]);
  expect(catalog.skills.map((sk: { name: string }) => sk.name)).toEqual(["alpha"]);
  const text = await cli.runCli(["catalog"]);
  expect(text.stdout).toContain("doc   doc_1");
  expect(text.stderr).toContain("Blocked: Leftover backup folder(s)");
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
  // Read-only: writes and publishing are refused, and nothing on disk changes.
  const refusedAdd = await cli.runCli(["add", "another"]);
  expect(refusedAdd.exitCode).not.toBe(0);
  // The CLI still prints the block's reason for a refused edit.
  expect(`${refusedAdd.stdout}${refusedAdd.stderr}`).toContain("Leftover backup folder(s)");
  expect((await cli.runCli(["publish"])).exitCode).not.toBe(0);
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

// R5 #2: The backup-block start-empty steps, stopped part-way with a reload, stay blocked
// with the published catalog intact; only moving data.db away as well starts empty.
test("R5 #2: an unnamed backup with source/ missing starts empty only once data.db is moved away", async () => {
  const { dataDir, pluginDir, sourceDir, instance } = await bootSeededCatalog("r5-2-");
  await instance.harness.lifecycle.dispose();
  const backupDir = join(pluginDir, ".source-backup-cccccc");
  await fsPromises.rename(sourceDir, backupDir);
  let current = await bootAgain(dataDir);
  const { blocked } = await blockOfInstance(current);
  const dbPath = join(pluginDir, "data.db");
  expect(blocked).toContain(
    `To start empty on purpose, delete every backup, move ${dbPath} (if present) out of ${pluginDir}, and reload the plugin.`,
  );

  // Stopped part-way: the backups are gone but data.db remains, so boot stays blocked.
  await fsPromises.rm(backupDir, { recursive: true });
  current = await reboot(dataDir, current);
  expect((await blockOfInstance(current)).blocked?.startsWith("source/ is missing in")).toBe(true);
  expect(existsSync(sourceDir)).toBe(false);
  await expectCatalogPublished(dataDir);

  // The explicit choice: with data.db moved away, boot starts empty.
  await fsPromises.rename(dbPath, join(dataDir, "data.db.moved"));
  current = await reboot(dataDir, current);
  expect(await blockOfInstance(current)).toEqual({ blocked: undefined, readOnly: undefined });
  expect(existsSync(sourceDir)).toBe(true);
  expect(await readFile(join(dataDir, "AGENTS.md"), "utf8").catch(() => "")).not.toContain(
    "Doc 1 body.",
  );
});

test("R5 #3: an unnamed backup with source/ missing restores by its printed step", async () => {
  const { dataDir, pluginDir, sourceDir, instance } = await bootSeededCatalog("r5-3-");
  await instance.harness.lifecycle.dispose();
  const backupDir = join(pluginDir, ".source-backup-cccccc");
  await fsPromises.rename(sourceDir, backupDir);
  let current = await bootAgain(dataDir);
  expect((await blockOfInstance(current)).blocked).toContain(
    `To restore a backup, move the right backup to ${sourceDir}, delete any remaining backups, and reload the plugin.`,
  );
  await fsPromises.rename(backupDir, sourceDir);
  current = await reboot(dataDir, current);
  expect(await blockOfInstance(current)).toEqual({ blocked: undefined, readOnly: undefined });
  await expectCatalogPublished(dataDir);
});

test("R5 #4: a drop marker with source/ missing restores, or starts empty only explicitly", async () => {
  const { dataDir, pluginDir, sourceDir, instance } = await bootSeededCatalog("r5-4-");
  await instance.harness.lifecycle.dispose();
  const backupDir = join(pluginDir, ".source-backup-bbbbbb");
  const markerPath = join(pluginDir, "restore-pending.json");
  const dbPath = join(pluginDir, "data.db");
  await fsPromises.rename(sourceDir, backupDir);
  await writeText(markerPath, JSON.stringify({ backup: ".source-backup-bbbbbb", state: "drop" }));
  let current = await bootAgain(dataDir);
  const { blocked } = await blockOfInstance(current);
  expect(blocked).toContain(`Open ${markerPath} and check its "state":`);
  expect(blocked).toContain(
    `if "state" is "restore" or "drop" (with source/ missing, the backup is the only copy, so restore it), move the named backup to ${sourceDir}, delete any remaining backups and ${markerPath}, and reload the plugin;`,
  );
  expect(blocked).toContain(
    `if ${markerPath} is empty, unreadable, or names nothing, choose the right backup by hand, move it to ${sourceDir}, delete any remaining backups and ${markerPath}, and reload the plugin.`,
  );
  expect(blocked).toContain(
    `To start empty on purpose, delete every backup and ${markerPath}, move ${dbPath} (if present) out of ${pluginDir}, and reload the plugin.`,
  );

  // Start-empty steps out of order: data.db first, then a reload, keeps the backup's block.
  await fsPromises.rename(dbPath, join(dataDir, "data.db.moved"));
  current = await reboot(dataDir, current);
  expect((await blockOfInstance(current)).readOnly).toBe(true);
  // Only the marker deleted: the backup is still present, still blocked.
  await fsPromises.rm(markerPath);
  current = await reboot(dataDir, current);
  expect((await blockOfInstance(current)).blocked?.startsWith("source/ is missing in")).toBe(true);
  await expectCatalogPublished(dataDir);
  // The restore step, even after the detour, brings the catalog back.
  await fsPromises.rename(backupDir, sourceDir);
  current = await reboot(dataDir, current);
  expect(await blockOfInstance(current)).toEqual({ blocked: undefined, readOnly: undefined });
  await expectCatalogPublished(dataDir);
});

test("R5 #5: a backup beside source/ names steps that keep the catalog", async () => {
  const { dataDir, pluginDir, sourceDir, instance } = await bootSeededCatalog("r5-5b-");
  await instance.harness.lifecycle.dispose();
  const backupDir = join(pluginDir, ".source-backup-dddddd");
  await fsPromises.cp(sourceDir, backupDir, { recursive: true });
  let current = await bootAgain(dataDir);
  expect((await blockOfInstance(current)).blocked).toContain(
    `To use a backup instead, move ${sourceDir} away, move the right backup to ${sourceDir}, delete any remaining backups, and reload the plugin.`,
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
  const { dataDir, pluginDir, sourceDir, instance } = await bootSeededCatalog("r5-6-");
  await fsPromises.rm(join(pluginDir, "data.db"));
  await fsPromises.rm(sourceDir, { recursive: true });
  const current = await reboot(dataDir, instance);
  expect(await blockOfInstance(current)).toEqual({ blocked: undefined, readOnly: undefined });
  expect(existsSync(sourceDir)).toBe(true);
});

// R4 #7: All three data.db-without-migration.json states (partial source/, unreadable data.db
// with missing source/, empty source/) block publishing, mirror sync, and edits while keeping
// the published user-tier catalog intact.
const unmigratedDbStates: Record<
  string,
  { sourcePresent: boolean; seed: (pluginDir: string) => Promise<void> }
> = {
  "a partial source/ without migration.json": {
    sourcePresent: true,
    seed: async (pluginDir) => {
      await writeText(join(pluginDir, "data.db"), "legacy-db-placeholder-never-opened");
      await writeText(join(pluginDir, "source/instructions/doc_1.md"), "Partial doc.\n");
    },
  },
  "an unreadable legacy data.db": {
    sourcePresent: false,
    seed: async (pluginDir) => {
      await writeFile(join(pluginDir, "data.db"), "not a valid sqlite database header", "utf8");
    },
  },
  "an empty source/ alongside data.db without migration.json": {
    sourcePresent: true,
    seed: async (pluginDir) => {
      await writeText(join(pluginDir, "data.db"), "legacy-db-placeholder-never-opened");
      for (const dir of ["instructions", "rules", "skills"]) {
        await mkdir(join(pluginDir, "source", dir), { recursive: true });
      }
    },
  },
};
for (const [state, { sourcePresent, seed }] of Object.entries(unmigratedDbStates)) {
  test(`R4 #7: ${state} blocks publishing, mirror sync, and edits and preserves published catalog`, async () => {
    const dataDir = await makeTemp(`r4-7-${state.split(" ")[1]}-`);
    const pluginDir = join(dataDir, "plugins/agent-instructions");
    const sourceDir = join(pluginDir, "source");
    const dbPath = join(pluginDir, "data.db");
    await mkdir(pluginDir, { recursive: true });
    await seed(pluginDir);

    // Pre-seed published user-tier links that must survive boot.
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

    let current = await bootAgain(dataDir);
    await turnsEnded(pluginFolder(dataDir, "agent-instructions"));
    const rpc = current.harness.behavior;

    const rules = (await rpc.callRpc("rules", null)) as {
      revision: number;
      blocked?: string;
      readOnly?: boolean;
    };
    expect(rules.blocked).toBeDefined();
    expect(rules.blocked).not.toContain("migration.json");
    expect(rules.readOnly).toBe(true);
    const listing = (await rpc.callRpc("catalog", null)) as {
      blocked?: string;
      readOnly?: boolean;
    };
    expect(listing.blocked).toBe(rules.blocked);
    expect(listing.readOnly).toBe(true);

    if (sourcePresent) {
      expect(rules.blocked).toContain(
        `Confirm ${sourceDir} holds the right catalog, move ${dbPath} out of ${pluginDir}, and reload the plugin.`,
      );
      expect(rules.blocked).toContain(
        `If ${sourceDir} is empty or not the right catalog, restore ${sourceDir} from a backup or another machine's mirror first, then move ${dbPath} out of ${pluginDir} and reload the plugin.`,
      );
    } else {
      expect(existsSync(sourceDir)).toBe(false);
      expect(rules.blocked).toContain(
        `To put source/ back, restore ${sourceDir} from a backup or another machine's mirror, move ${dbPath} out of ${pluginDir}, and reload the plugin.`,
      );
      expect(rules.blocked).toContain(
        `To start empty on purpose, move ${dbPath} out of ${pluginDir} and reload the plugin.`,
      );
    }

    // Edits, publishing, and mirror sync are refused and published catalog survives.
    const saveErr = await rpc
      .callRpc("saveRules", {
        revision: rules.revision,
        rules: [{ id: "rule_ok", name: "Ok", enabled: true, instructions: "Hi.", when: ANYWHERE }],
      })
      .catch((error: unknown) => error);
    expect(isReadOnlyRefusal(saveErr)).toBe(true);
    const createErr = await rpc
      .callRpc("changeCatalog", { op: "createDoc", name: "New doc" })
      .catch((error: unknown) => error);
    expect(isReadOnlyRefusal(createErr)).toBe(true);
    expect((await rpc.runCli(["add", "From the CLI"])).exitCode).not.toBe(0);
    expect((await rpc.runCli(["publish"])).exitCode).not.toBe(0);
    expect((await rpc.runCli(["sync"])).exitCode).not.toBe(0);
    expect(existsSync(join(dataDir, "skills/alpha"))).toBe(true);
    expect(existsSync(join(dataDir, "AGENTS.md"))).toBe(true);
    expect(await readFile(join(dataDir, "AGENTS.md"), "utf8")).toBe("Existing global doc.\n");
    expect(existsSync(sourceDir)).toBe(sourcePresent);

    // Moving data.db out of pluginDir and reloading lifts the block.
    await fsPromises.rename(dbPath, join(dataDir, "data.db.moved"));
    current = await reboot(dataDir, current);
    expect(await blockOfInstance(current)).toEqual({ blocked: undefined, readOnly: undefined });
    expect((await current.harness.behavior.runCli(["publish"])).exitCode).toBe(0);
  });
}

// --- Source-guard tests (missing source/ with migration.json + data.db, leftover backups, restore markers, fresh install) ---

test("guard: fresh install with no files starts empty and works", async () => {
  const dataDir = await makeTemp("guard-fresh-");
  const pluginDir = join(dataDir, "plugins/agent-instructions");
  const sourceDir = join(pluginDir, "source");
  const instance = await bootAgain(dataDir);
  await turnsEnded(pluginFolder(dataDir, "agent-instructions"));

  expect(await blockOfInstance(instance)).toEqual({ blocked: undefined, readOnly: undefined });
  expect(existsSync(sourceDir)).toBe(true);
  expect((await instance.harness.behavior.runCli(["add", "Fresh rule"])).exitCode).toBe(0);
  expect((await instance.harness.behavior.runCli(["publish"])).exitCode).toBe(0);
  expect(resolveFor(instance)).toContain("Fresh rule");
});

test("guard: missing source/ with migration.json and data.db blocks without touching legacy files, and putting source/ back recovers", async () => {
  const { dataDir, pluginDir, sourceDir, instance } = await bootSeededCatalog("guard-restore-");
  const hostDataDir = await makeTemp("guard-restore-host-");
  const backupCopy = join(dataDir, "external-backup-source");
  const dbPath = join(pluginDir, "data.db");
  const markerPath = join(pluginDir, "migration.json");
  const dbShaBefore = sha256Bytes(await readFile(dbPath));
  const markerShaBefore = sha256Bytes(await readFile(markerPath));

  await instance.harness.lifecycle.dispose();
  await fsPromises.rename(sourceDir, backupCopy);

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
  const legacyKv = { revision: 1, rules: [] };
  await bb.storage.kv.set("state", legacyKv);
  await plugin(bb);
  const service = harness.behavior.runService("mirror-sync");
  cleanup.push(async () => {
    service.controller.abort();
    await service.done;
  });

  await new Promise((r) => setTimeout(r, 150));
  await turnsEnded(pluginFolder(dataDir, "agent-instructions"));

  // Guard blocks without creating source/ or unlinking published user-tier catalog.
  expect(existsSync(sourceDir)).toBe(false);
  await expectCatalogPublished(dataDir);

  const listJson = JSON.parse((await harness.behavior.runCli(["list", "--json"])).stdout);
  expect(listJson.readOnly).toBe(true);
  expect(listJson.blocked).toContain(
    `To put source/ back, restore ${sourceDir} from a backup or another machine's mirror and reload the plugin.`,
  );
  expect(listJson.blocked).toContain(
    `To start empty on purpose, move ${dbPath} out of ${pluginDir} and reload the plugin.`,
  );

  // Publishing, mirror sync, and edits are all refused.
  expect((await harness.behavior.runCli(["publish"])).exitCode).not.toBe(0);
  expect((await harness.behavior.runCli(["sync"])).exitCode).not.toBe(0);
  expect((await harness.behavior.runCli(["add", "blocked rule"])).exitCode).not.toBe(0);
  const saveErr = await harness.behavior
    .callRpc("saveRules", { rules: [], revision: 0 })
    .catch((e: unknown) => e);
  expect(isReadOnlyRefusal(saveErr)).toBe(true);
  const createErr = await harness.behavior
    .callRpc("changeCatalog", { op: "createDoc", name: "Nope" })
    .catch((e: unknown) => e);
  expect(isReadOnlyRefusal(createErr)).toBe(true);
  expect(existsSync(sourceDir)).toBe(false);
  expect(existsSync(join(hostDataDir, "mirror/instructions/doc_1.md"))).toBe(false);
  await expectCatalogPublished(dataDir);

  // Legacy files and KV value are completely untouched.
  expect(sha256Bytes(await readFile(dbPath))).toBe(dbShaBefore);
  expect(sha256Bytes(await readFile(markerPath))).toBe(markerShaBefore);
  expect(await bb.storage.kv.get("state")).toEqual(legacyKv);
  // The file watcher must never start while blocked (F8).
  expect(harness.inspection.logEntries.some((l) => l.message.includes("source folder watch"))).toBe(
    false,
  );

  // Stop the blocked instance and its background service before reloading (F6).
  service.controller.abort();
  await service.done;
  await harness.lifecycle.dispose();

  // Following step 1 (put source/ back and reload) lifts the block and resumes normal operation.
  await fsPromises.rename(backupCopy, sourceDir);
  const recovered = await bootAgain(dataDir);
  await turnsEnded(pluginFolder(dataDir, "agent-instructions"));
  expect(await blockOfInstance(recovered)).toEqual({ blocked: undefined, readOnly: undefined });
  await expectCatalogPublished(dataDir);
  expect((await recovered.harness.behavior.runCli(["add", "after restore"])).exitCode).toBe(0);
  expect((await recovered.harness.behavior.runCli(["publish"])).exitCode).toBe(0);
});

test("guard: missing source/ with migration.json and data.db starts empty when moving data.db away", async () => {
  const { dataDir, pluginDir, sourceDir, instance } = await bootSeededCatalog("guard-empty-");
  const dbPath = join(pluginDir, "data.db");
  await instance.harness.lifecycle.dispose();
  await fsPromises.rm(sourceDir, { recursive: true });

  let current = await bootAgain(dataDir);
  const { blocked, readOnly } = await blockOfInstance(current);
  expect(readOnly).toBe(true);
  expect(blocked).toContain(
    `To start empty on purpose, move ${dbPath} out of ${pluginDir} and reload the plugin.`,
  );
  expect(existsSync(sourceDir)).toBe(false);
  await expectCatalogPublished(dataDir);

  // Follow the printed start-empty step: move data.db out of pluginDir and reload.
  await fsPromises.rename(dbPath, join(dataDir, "data.db.archived"));
  current = await reboot(dataDir, current);
  expect(await blockOfInstance(current)).toEqual({ blocked: undefined, readOnly: undefined });
  expect(existsSync(sourceDir)).toBe(true);
  expect(existsSync(join(dataDir, "AGENTS.md"))).toBe(false);
  expect(existsSync(join(dataDir, "skills/alpha"))).toBe(false);
  expect((await current.harness.behavior.runCli(["add", "Fresh after empty"])).exitCode).toBe(0);
});

test("guard: leftover restore-pending.json without a backup blocks with source/ present and never deletes the marker", async () => {
  for (const content of [
    JSON.stringify({ backup: ".source-backup-gone", state: "restore" }),
    JSON.stringify({ backup: ".source-backup-gone", state: "drop" }),
    "{not valid json",
  ]) {
    const { dataDir, pluginDir, sourceDir, instance } = await bootSeededCatalog("guard-marker-on-");
    await instance.harness.lifecycle.dispose();
    const markerPath = join(pluginDir, "restore-pending.json");
    await writeText(markerPath, content);

    let current = await bootAgain(dataDir);
    const { blocked, readOnly } = await blockOfInstance(current);
    expect(readOnly).toBe(true);
    expect(blocked).toContain(markerPath);
    expect(blocked).toContain(
      `Confirm ${sourceDir} holds the right catalog, delete ${markerPath}, and reload the plugin.`,
    );
    // Marker is never deleted or modified; source/ is served read-only.
    expect(await readFile(markerPath, "utf8")).toBe(content);
    expect((await current.harness.behavior.runCli(["publish"])).exitCode).not.toBe(0);
    expect((await current.harness.behavior.runCli(["add", "nope"])).exitCode).not.toBe(0);
    expect((await current.harness.behavior.runCli(["sync"])).exitCode).not.toBe(0);
    const cat = JSON.parse((await current.harness.behavior.runCli(["catalog", "--json"])).stdout);
    expect(cat.docs.map((d: { id: string }) => d.id)).toEqual(["doc_1", "doc_2"]);

    // Following the printed step lifts the block.
    await fsPromises.rm(markerPath);
    current = await reboot(dataDir, current);
    expect(await blockOfInstance(current)).toEqual({ blocked: undefined, readOnly: undefined });
    expect((await current.harness.behavior.runCli(["publish"])).exitCode).toBe(0);
  }
});

test("guard: leftover restore-pending.json without a backup blocks with source/ missing and never deletes the marker", async () => {
  const { dataDir, pluginDir, sourceDir, instance } = await bootSeededCatalog("guard-marker-off-");
  const backupCopy = join(dataDir, "saved-source");
  const markerPath = join(pluginDir, "restore-pending.json");
  const dbPath = join(pluginDir, "data.db");
  await instance.harness.lifecycle.dispose();
  await fsPromises.rename(sourceDir, backupCopy);
  await fsPromises.rm(dbPath);
  const rawMarker = JSON.stringify({ backup: ".source-backup-gone", state: "restore" });
  await writeText(markerPath, rawMarker);

  let current = await bootAgain(dataDir);
  const { blocked, readOnly } = await blockOfInstance(current);
  expect(readOnly).toBe(true);
  expect(blocked).toContain(markerPath);
  expect(blocked).toContain(
    `To put source/ back, restore ${sourceDir} from a backup or another machine's mirror, delete ${markerPath}, and reload the plugin.`,
  );
  // source/ is not created, marker is not deleted, published catalog stays intact.
  expect(existsSync(sourceDir)).toBe(false);
  expect(await readFile(markerPath, "utf8")).toBe(rawMarker);
  await expectCatalogPublished(dataDir);
  expect((await current.harness.behavior.runCli(["publish"])).exitCode).not.toBe(0);
  expect((await current.harness.behavior.runCli(["add", "nope"])).exitCode).not.toBe(0);
  expect((await current.harness.behavior.runCli(["sync"])).exitCode).not.toBe(0);

  // Following the printed step puts source/ back and deletes the marker -> unblocked.
  await fsPromises.rename(backupCopy, sourceDir);
  await fsPromises.rm(markerPath);
  current = await reboot(dataDir, current);
  expect(await blockOfInstance(current)).toEqual({ blocked: undefined, readOnly: undefined });
  await expectCatalogPublished(dataDir);
});

test("guard: leftover backup folder and restore-pending.json together block with source/ present and missing, never deleting either", async () => {
  const markerCases = [
    {
      label: "restore",
      raw: JSON.stringify({ backup: ".source-backup-111111", state: "restore" }),
    },
    { label: "drop", raw: JSON.stringify({ backup: ".source-backup-111111", state: "drop" }) },
    { label: "garbage", raw: "{not valid json" },
  ] as const;

  for (const { label, raw } of markerCases) {
    // Case A: source/ present beside backup + restore-pending.json.
    {
      const { dataDir, pluginDir, sourceDir, instance } = await bootSeededCatalog("guard-both-on-");
      await instance.harness.lifecycle.dispose();
      const backupDir = join(pluginDir, ".source-backup-111111");
      const markerPath = join(pluginDir, "restore-pending.json");
      await fsPromises.cp(sourceDir, backupDir, { recursive: true });
      await writeText(markerPath, raw);

      let current = await bootAgain(dataDir);
      const { blocked, readOnly } = await blockOfInstance(current);
      expect(readOnly).toBe(true);
      expect(blocked).toContain(backupDir);
      expect(blocked).toContain(markerPath);
      expect(blocked).toContain(`Open ${markerPath} and check its "state":`);
      expect(blocked).toContain(
        `if "state" is "restore", move ${sourceDir} away, move the named backup to ${sourceDir}, delete any remaining backups and ${markerPath}, and reload the plugin;`,
      );
      expect(blocked).toContain(
        `if "state" is "drop", keep ${sourceDir}, delete the backup folder(s) and ${markerPath}, and reload the plugin;`,
      );
      expect(blocked).toContain(
        `if ${markerPath} is empty, unreadable, or names nothing, choose the right backup or ${sourceDir} by hand (keep ${sourceDir}, or move ${sourceDir} away and move the chosen backup to ${sourceDir}), delete any remaining backups and ${markerPath}, and reload the plugin.`,
      );
      expect(existsSync(backupDir)).toBe(true);
      expect(await readFile(markerPath, "utf8")).toBe(raw);
      expect((await current.harness.behavior.runCli(["publish"])).exitCode).not.toBe(0);
      expect((await current.harness.behavior.runCli(["add", "nope"])).exitCode).not.toBe(0);

      // Follow the printed step matching this marker's state.
      if (label === "restore") {
        await fsPromises.rename(sourceDir, join(dataDir, "source.moved"));
        await fsPromises.rename(backupDir, sourceDir);
      } else {
        await removeTree(backupDir);
      }
      await fsPromises.rm(markerPath);
      current = await reboot(dataDir, current);
      expect(await blockOfInstance(current)).toEqual({ blocked: undefined, readOnly: undefined });
      await expectCatalogPublished(dataDir);
    }

    // Case B: source/ missing with backup + restore-pending.json.
    {
      const { dataDir, pluginDir, sourceDir, instance } =
        await bootSeededCatalog("guard-both-off-");
      await instance.harness.lifecycle.dispose();
      const backupDir = join(pluginDir, ".source-backup-222222");
      const markerPath = join(pluginDir, "restore-pending.json");
      await fsPromises.rename(sourceDir, backupDir);
      const rawOff = raw.replace(".source-backup-111111", ".source-backup-222222");
      await writeText(markerPath, rawOff);

      let current = await bootAgain(dataDir);
      const { blocked, readOnly } = await blockOfInstance(current);
      expect(readOnly).toBe(true);
      expect(blocked).toContain(backupDir);
      expect(blocked).toContain(markerPath);
      expect(blocked).toContain(`Open ${markerPath} and check its "state":`);
      expect(blocked).toContain(
        `if "state" is "restore" or "drop" (with source/ missing, the backup is the only copy, so restore it), move the named backup to ${sourceDir}, delete any remaining backups and ${markerPath}, and reload the plugin;`,
      );
      expect(blocked).toContain(
        `if ${markerPath} is empty, unreadable, or names nothing, choose the right backup by hand, move it to ${sourceDir}, delete any remaining backups and ${markerPath}, and reload the plugin.`,
      );
      expect(existsSync(sourceDir)).toBe(false);
      expect(existsSync(backupDir)).toBe(true);
      expect(await readFile(markerPath, "utf8")).toBe(rawOff);
      await expectCatalogPublished(dataDir);
      expect((await current.harness.behavior.runCli(["publish"])).exitCode).not.toBe(0);
      expect((await current.harness.behavior.runCli(["add", "nope"])).exitCode).not.toBe(0);

      // Follow printed step to restore backup.
      await fsPromises.rename(backupDir, sourceDir);
      await fsPromises.rm(markerPath);
      current = await reboot(dataDir, current);
      expect(await blockOfInstance(current)).toEqual({ blocked: undefined, readOnly: undefined });
      await expectCatalogPublished(dataDir);
    }
  }
});
