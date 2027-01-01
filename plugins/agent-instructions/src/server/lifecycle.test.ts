// Dispose and reload with a publish held part way through. The hold sits in
// `folder.skillFiles`, which only publishing calls, so a folder's load and sync
// run normally while its publish waits.
import { afterEach, expect, test, vi } from "vite-plus/test";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { turnsEnded } from "./publish/turns.ts";
import { pluginFolder } from "./publish/user-tier.ts";
import { within } from "./test/within.ts";
import * as folderModule from "./source/folder.ts";

type Folder = ReturnType<typeof folderModule.openSourceFolder>;

/** Every source folder opened, in order, with how often its publish started. */
const opened: { folder: Folder; publishes: number }[] = [];
/** When set, the next `skillFiles` call waits until its signal aborts or `release` runs. */
let hold: {
  reached: () => void;
  released: Promise<void>;
  signal?: AbortSignal;
} | null = null;

/** When set, reading the folder waits for it, as on a disk that hangs. */
let stuck: Promise<void> | null = null;

const realOpen = folderModule.openSourceFolder;
// A pass-through unless a test arms `hold` or `stuck`.
vi.doMock("./source/folder.ts", () => ({
  ...folderModule,
  openSourceFolder(...args: Parameters<typeof realOpen>) {
    const folder = realOpen(...args);
    const entry = { folder, publishes: 0 };
    opened.push(entry);
    const publishable = folder.publishable.bind(folder);
    const skillFiles = folder.skillFiles.bind(folder);
    const boot = folder.boot.bind(folder);
    const reload = folder.reload.bind(folder);
    folder.boot = async () => {
      await stuck;
      return boot();
    };
    folder.reload = async () => {
      await stuck;
      return reload();
    };
    folder.publishable = () => {
      entry.publishes++;
      return publishable();
    };
    folder.skillFiles = async (name, signal) => {
      const armed = hold;
      if (armed && !armed.signal) {
        armed.signal = signal ?? new AbortController().signal;
        armed.reached();
        const aborted = new Promise<void>((resolve) =>
          signal?.addEventListener("abort", () => resolve(), { once: true }),
        );
        await Promise.race([aborted, armed.released]);
      }
      return skillFiles(name, signal);
    };
    return folder;
  },
}));
const { createPlugin } = await import("./server.ts");
// Long enough that a dispose which waits out a held publish, instead of
// aborting it, fails `within`'s 1 s by a wide margin.
const plugin = createPlugin({ disposeDeadlineMs: 4_000 });

function armHold() {
  let reached!: () => void;
  let release!: () => void;
  const reachedP = new Promise<void>((resolve) => (reached = resolve));
  const released = new Promise<void>((resolve) => (release = resolve));
  hold = { reached, released };
  return { reached: reachedP, release, signal: () => hold?.signal };
}

const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  hold = null;
  stuck = null;
  opened.length = 0;
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

async function writeText(filePath: string, content: string) {
  await mkdir(dirname(filePath), { recursive: true });
  await writeFile(filePath, content, "utf8");
}

const sdk = {
  hosts: { list: async () => [] },
  providers: { list: async () => [] },
  projects: { list: async () => [] },
};

/** A data dir with a doc and two skills, and a fake host for it. */
async function catalog(prefix: string) {
  const dataDir = await mkdtemp(join(tmpdir(), prefix));
  cleanup.push(async () => {
    spawnSync("chmod", ["-R", "u+w", dataDir]);
    await rm(dataDir, { recursive: true, force: true });
  });
  const sourceDir = join(dataDir, "plugins/agent-instructions/source");
  await writeText(join(sourceDir, "instructions/doc_1.md"), "OLD_DOC\n");
  for (const name of ["alpha", "beta"])
    await writeText(
      join(sourceDir, `skills/${name}/SKILL.md`),
      `---\nname: ${name}\ndescription: Skill ${name}\n---\n\nBody.\n`,
    );
  return { dataDir, sourceDir, ...host(dataDir) };
}

function host(dataDir: string) {
  return createFakePluginHost({ pluginId: "agent-instructions", dataDir, sdk });
}

const listing = async (dir: string) => (await readdir(dir, { recursive: true })).map(String).sort();

test("dispose aborts the running publish at once, and it writes nothing after", async () => {
  const { dataDir, bb, harness } = await catalog("dispose-publish-");
  const held = armHold();
  await plugin(bb);
  await held.reached;

  // Waiting out the publish instead of aborting it would never end the hold.
  expect(await within(harness.lifecycle.dispose().then(() => "disposed"))).toBe("disposed");
  expect(held.signal()?.aborted).toBe(true);
  expect(existsSync(join(dataDir, "skills"))).toBe(false);
  expect(existsSync(join(dataDir, "AGENTS.md"))).toBe(false);

  const atDispose = await listing(dataDir);
  await turnsEnded(pluginFolder(dataDir, "agent-instructions"));
  expect(await listing(dataDir)).toEqual(atDispose);
});

test("reload stops the old instance's publish, so it never relinks a disabled skill or rolls back AGENTS.md", async () => {
  const { dataDir, sourceDir, bb, harness } = await catalog("reload-publish-");
  const held = armHold();
  await plugin(bb);
  await held.reached;

  await writeText(join(sourceDir, "skills/beta/.disabled"), "");
  await writeText(join(sourceDir, "instructions/doc_1.md"), "NEW_DOC\n");
  const reloaded = await harness.reload(plugin);
  cleanup.push(() => reloaded.harness.lifecycle.dispose());
  expect(held.signal()?.aborted).toBe(true);

  // Only the new instance's boot publish can still be queued; no fresh publish
  // is started here, since one would hide a rollback.
  await turnsEnded(pluginFolder(dataDir, "agent-instructions"));
  expect(existsSync(join(dataDir, "skills/alpha"))).toBe(true);
  expect(existsSync(join(dataDir, "skills/beta"))).toBe(false);
  expect(await readFile(join(dataDir, "AGENTS.md"), "utf8")).toBe("NEW_DOC\n");
});

test("a second instance's publish waits for the first instance's run, while both are alive", async () => {
  const { dataDir, bb, harness } = await catalog("overlap-publish-");
  cleanup.push(() => harness.lifecycle.dispose());
  const held = armHold();
  await plugin(bb);
  await held.reached;

  // bb's reload has a window like this: the new instance is loaded, the old
  // one not yet disposed.
  const second = host(dataDir);
  cleanup.push(() => second.harness.lifecycle.dispose());
  await plugin(second.bb);
  const newer = opened.at(-1)!;
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(newer.publishes).toBe(0);

  held.release();
  await turnsEnded(pluginFolder(dataDir, "agent-instructions"));
  expect(newer.publishes).toBe(1);
});

test("dispose stops waiting for a disk read that hangs at the dispose deadline", async () => {
  const { bb, harness } = await catalog("dispose-stuck-");
  await createPlugin({ disposeDeadlineMs: 50 })(bb);
  await turnsEnded(pluginFolder(bb.server.experimental_dataDir, "agent-instructions"));
  const release = Promise.withResolvers<void>();
  cleanup.push(async () => release.resolve());
  stuck = release.promise;
  const listing = harness.behavior.runCli(["list"]).catch(() => "refused");

  const disposed = harness.lifecycle.dispose().then(() => "disposed");
  expect(await within(disposed)).toBe("disposed");
  release.resolve();
  await within(Promise.resolve(listing));
});

test("an instance bb drops while its source folder still loads ends quietly and writes nothing", async () => {
  const { dataDir, bb, harness } = await catalog("dispose-loading-");
  const release = Promise.withResolvers<void>();
  cleanup.push(async () => release.resolve());
  stuck = release.promise;
  const loading = createPlugin({ disposeDeadlineMs: 50 })(bb).then(() => "loaded");
  await vi.waitFor(() => expect(opened).toHaveLength(1));

  const disposed = harness.lifecycle.dispose().then(() => "disposed");
  expect(await within(disposed)).toBe("disposed");
  release.resolve();
  expect(await within(loading)).toBe("loaded");

  await turnsEnded(pluginFolder(dataDir, "agent-instructions"));
  expect(opened[0]!.publishes).toBe(0);
  expect(existsSync(join(dataDir, "skills"))).toBe(false);
  expect(existsSync(join(dataDir, "AGENTS.md"))).toBe(false);
});
