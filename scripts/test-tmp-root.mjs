// Gives one test run a private temp root and removes it when the run ends.
//
// Test helpers create temp dirs and never remove them: the Plugin SDK's
// `createFakePluginHost` makes a `bb-fake-plugin-host-*` dir for every host, and
// only `harness.dispose()` removes it. Tens of thousands of those filled the
// user-quota /tmp. Pointing TMPDIR at a per-run root collects every such dir,
// whoever creates it, and one rm at the end removes them all.
//
// Vitest calls global setup for every project. The SDK isolates the Git config
// and process temp paths inside one owned directory. If a run dies before
// teardown, reclaim that directory after STALE_MS when its owner no longer runs.
import { experimental_sandboxTempDir } from "@get-bb/plugin-sdk/testing/vitest-global-setup";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Worker } from "node:worker_threads";

const MARKER = "BB_TEST_TMP_ROOT";
const PREFIX = "bbt-";
/** Holds the pid of the process that claimed the root. */
const OWNER_FILE = ".bbt-owner";
/** No test run lasts this long, so an older root belongs to a run that never cleaned up. */
const STALE_MS = 6 * 60 * 60 * 1000;

/**
 * Points TMPDIR at a new root under the current temp dir. Returns the function
 * that removes the root and restores the environment, or undefined when an
 * outer process already owns a live root.
 */
export function claimTestTmpRoot() {
  const inherited = process.env[MARKER];
  const previousTmpdir = process.env.TMPDIR;
  // An empty value counts as unset; dirname("") would put the root in the cwd.
  const marked = inherited || undefined;
  if (marked !== undefined && existsSync(marked)) return undefined;
  // A marker whose root is gone usually came with a TMPDIR that points at it.
  const base = marked !== undefined && previousTmpdir === marked ? dirname(marked) : tmpdir();
  sweepStaleRoots(base);
  const root = mkdtempSync(join(base, PREFIX));
  writeFileSync(join(root, OWNER_FILE), `${process.pid}\n`);
  process.env[MARKER] = root;
  process.env.TMPDIR = root;
  let released = false;
  return () => {
    if (released) return;
    try {
      released = removeTree(root);
    } finally {
      restoreEnv("TMPDIR", previousTmpdir);
      restoreEnv(MARKER, inherited);
    }
  };
}

function sweepStaleRoots(base) {
  let entries;
  try {
    entries = readdirSync(base, { withFileTypes: true });
  } catch {
    return;
  }
  const cutoff = Date.now() - STALE_MS;
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.startsWith(PREFIX)) continue;
    const path = join(base, entry.name);
    try {
      if (statSync(path).mtimeMs >= cutoff) continue;
      const owner = Number.parseInt(readFileSync(join(path, OWNER_FILE), "utf8"), 10);
      if (Number.isInteger(owner) && !isRunning(owner)) removeTree(path);
    } catch {
      // No owner file, so not a root of ours, or another run removed it first.
    }
  }
}

/** Removes `path`, making read-only dirs writable when a plain rm fails. Warns instead of throwing. */
function removeTree(path) {
  try {
    rmSync(path, { recursive: true, force: true });
    return true;
  } catch {
    makeWritable(path);
  }
  try {
    rmSync(path, { recursive: true, force: true });
    return true;
  } catch (error) {
    console.warn(`test-tmp-root: could not remove ${path}: ${error.message}`);
    return false;
  }
}

function makeWritable(dir) {
  try {
    chmodSync(dir, 0o700);
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) makeWritable(join(dir, entry.name));
    }
  } catch {
    // Not ours to change; the second rm reports what is left.
  }
}

function isRunning(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: the pid exists but belongs to another user.
    return error.code === "EPERM";
  }
}

function restoreEnv(name, value) {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

/** A full run with 4 workers peaks at 2.5 GB. GitHub's test machine has 16 GB. */
const MEMORY_GB = 8;

function readMemoryLimit() {
  const limitGb = Number(process.env.BB_TEST_MEMORY_GB || MEMORY_GB);
  if (!Number.isFinite(limitGb) || limitGb <= 0)
    throw new Error("BB_TEST_MEMORY_GB must be a number of gigabytes above 0.");
  return limitGb;
}

/** Watches the whole run's memory. Returns the function that ends the watch. */
function limitMemory(limitGb) {
  const watch = new Worker(new URL("./test-memory-watch.mjs", import.meta.url), {
    workerData: { limitGb },
  });
  const stops = [];
  watch.on("message", (text) => stops.push(text));
  watch.unref();
  return async () => {
    await watch.terminate();
    // Again below Vitest's summary, where a reader of the last lines finds it.
    for (const text of stops) console.error(text);
  };
}

// Setup modules can be loaded separately by each project in the same process.
const RUN = Symbol.for("bb-plugins.test-run");
export default function setup() {
  if (!globalThis[RUN]) {
    const limitGb = readMemoryLimit(); // Before the claim, which a throw would leave behind.
    const release = claimTestTmpRoot();
    globalThis[RUN] = {
      projects: 0,
      release,
      endWatch: limitMemory(limitGb),
      teardown: experimental_sandboxTempDir(),
    };
  }
  const run = globalThis[RUN];
  run.projects++;
  return async () => {
    if (--run.projects !== 0) return;
    delete globalThis[RUN];
    try {
      await run.endWatch();
      await run.teardown();
    } finally {
      run.release?.();
    }
  };
}
