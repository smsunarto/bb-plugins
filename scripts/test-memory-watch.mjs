// Stops a test run that goes over its memory limit. test-tmp-root.mjs starts this
// thread in the main Vitest process, once per run.
//
// Node's own heap limit cannot do this: a runaway may hold little JavaScript heap
// and many gigabytes of typed arrays, as the line diff of a failed node:assert
// check does. So this reads what the system gave every process of the run. It has
// its own thread because Vitest can keep the main one busy for seconds.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, writeSync } from "node:fs";
import { parentPort, workerData } from "node:worker_threads";

const KB_PER_GB = 1024 * 1024;
const { limitGb } = workerData;
const root = process.pid;
/** Processes already stopped. Their memory takes a moment to come back. */
const stopped = new Set();

/** Memory of one Linux process that nothing else can reclaim, swap included. */
function linuxKb(pid) {
  const status = readFileSync(`/proc/${pid}/status`, "utf8");
  let kb = 0;
  for (const [, value] of status.matchAll(/^(?:RssAnon|RssShmem|VmSwap):\s+(\d+)/gm))
    kb += Number(value);
  return kb;
}

function linuxChildren(pid) {
  return readdirSync(`/proc/${pid}/task`).flatMap((thread) => {
    try {
      const children = readFileSync(`/proc/${pid}/task/${thread}/children`, "utf8");
      return children.split(" ").filter(Boolean).map(Number);
    } catch {
      return []; // The thread ended.
    }
  });
}

/** macOS, and a Linux without the `children` files. */
function psTable() {
  const kb = new Map();
  const children = new Map();
  const { status, stdout } = spawnSync("ps", ["-axo", "pid=,ppid=,rss="], { encoding: "utf8" });
  // Without an answer the run counts as 0 GB, which stops nothing.
  for (const line of status === 0 ? stdout.split("\n") : []) {
    const [pid, parent, rss] = line.trim().split(/\s+/).map(Number);
    if (![pid, parent, rss].every(Number.isSafeInteger) || pid <= 0) continue;
    kb.set(pid, rss);
    children.set(parent, [...(children.get(parent) ?? []), pid]);
  }
  return { kb: (pid) => kb.get(pid) ?? 0, children: (pid) => children.get(pid) ?? [] };
}

const hasProc = existsSync(`/proc/${root}/task/${root}/children`);

/** `pid` and everything below it. */
function readBranch(pid, table, below = true) {
  const branch = { pids: [], kb: 0 };
  const queue = [pid];
  for (let next = queue.pop(); next !== undefined; next = queue.pop()) {
    if (stopped.has(next)) continue;
    try {
      branch.kb += table.kb(next);
      branch.pids.push(next);
      if (below) queue.push(...table.children(next));
    } catch {
      // The process ended.
    }
  }
  return branch;
}

function kill(pid) {
  if (!(pid > 1)) return; // 0, 1 and below name a group, the system or everything.
  stopped.add(pid);
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // It ended by itself.
  }
}

function check() {
  const table = hasProc ? { kb: linuxKb, children: linuxChildren } : psTable();
  const main = readBranch(root, table, false);
  const workers = table.children(root).map((pid) => readBranch(pid, table));
  const usedKb = workers.reduce((sum, { kb }) => sum + kb, main.kb);
  if (usedKb <= limitGb * KB_PER_GB) return;

  const largest = workers.reduce((a, b) => (b.kb > a.kb ? b : a), main);
  const gb = (kb) => (kb / KB_PER_GB).toFixed(1);
  const what =
    largest === main
      ? `Its main process held ${gb(main.kb)} GB, so the whole run was stopped.`
      : `Its largest worker held ${gb(largest.kb)} GB and was stopped. Vitest names that worker's test file under "Worker exited unexpectedly".`;
  const text = `
Test memory limit: this run used ${gb(usedKb)} GB, over its limit of ${limitGb} GB.
${what}
If the tests really need more, raise the limit: BB_TEST_MEMORY_GB=${limitGb * 2} vp test run <file>
`;
  if (largest !== main) for (const pid of largest.pids) kill(pid);
  try {
    writeSync(2, text);
  } catch {
    // A full or closed pipe must not keep the run alive.
  }
  if (largest === main)
    for (const { pids } of [...workers, main]) for (const pid of pids) kill(pid);
  parentPort.postMessage(text);
}

setInterval(check, hasProc ? 50 : 250);
