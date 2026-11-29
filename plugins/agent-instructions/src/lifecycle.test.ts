// Dispose and reload with a publish held part way through. The hold sits in
// `store.skillFiles`, which only publishing calls, so a store's load and sync
// run normally while its publish waits.
import { afterEach, expect, mock, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { publishesSettled } from "./catalog/publish.ts";
import * as storeModule from "./source/store.ts";

type Store = ReturnType<typeof storeModule.openSourceStore>;

/** Every store opened, in order, with how often its publish started. */
const opened: { store: Store; publishes: number }[] = [];
/** When set, the next `skillFiles` call waits until its signal aborts or `release` runs. */
let hold: {
  reached: () => void;
  released: Promise<void>;
  signal?: AbortSignal;
} | null = null;

/** When true, `idle` never settles, as with a load or disk write that hangs. */
let stuckIdle = false;

const realOpen = storeModule.openSourceStore;
// A pass-through unless a test arms `hold`; bun may share module mocks across files.
mock.module("./source/store.ts", () => ({
  ...storeModule,
  openSourceStore(...args: Parameters<typeof realOpen>) {
    const store = realOpen(...args);
    const entry = { store, publishes: 0 };
    opened.push(entry);
    const publishable = store.publishable.bind(store);
    const skillFiles = store.skillFiles.bind(store);
    const idle = store.idle.bind(store);
    store.idle = () => (stuckIdle ? new Promise<void>(() => {}) : idle());
    store.publishable = () => {
      entry.publishes++;
      return publishable();
    };
    store.skillFiles = async (name, signal) => {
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
    return store;
  },
}));
const { default: plugin } = await import("./server/server.ts");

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
  stuckIdle = false;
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

/** `promise`'s outcome, or "pending" if it has not settled within `ms`, so a hang fails fast. */
async function within<T>(promise: Promise<T>, ms = 2_000): Promise<T | "pending"> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const pending = new Promise<"pending">((resolve) => {
    timer = setTimeout(() => resolve("pending"), ms);
  });
  return Promise.race([promise, pending]).finally(() => clearTimeout(timer));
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
  await publishesSettled(dataDir, "agent-instructions");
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
  await publishesSettled(dataDir, "agent-instructions");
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
  await publishesSettled(dataDir, "agent-instructions");
  expect(newer.publishes).toBe(1);
});

test("dispose stops waiting for a store that never goes idle at the dispose deadline", async () => {
  const { bb, harness } = await catalog("dispose-idle-");
  await plugin(bb);
  await publishesSettled(bb.server.experimental_dataDir, "agent-instructions");
  // As when bb discards a candidate whose `store.load()` still holds the store.
  stuckIdle = true;

  const disposed = harness.lifecycle.dispose().then(() => "disposed");
  expect(await within(disposed, 6_000)).toBe("disposed");
});
