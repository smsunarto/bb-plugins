import { execFile } from "node:child_process";
import { readFile, readlink, realpath } from "node:fs/promises";
import { basename } from "node:path";
import { promisify } from "node:util";
import { MAX_DEV_SERVERS, type DevServer } from "../shared/worktree-lifecycle.ts";

const execFileAsync = promisify(execFile);

const PROBE_CMD_TIMEOUT_MS = 2_500;
const STOP_POLL_INTERVAL_MS = 100;
const STOP_GRACE_MS = 1_500;
const MAX_ANCESTOR_DEPTH = 4;

export interface ListeningSocket {
  pid: number;
  port: number;
  command: string;
  address: string;
}

export function normalizeCheckoutRoot(rawPath: string): string | null {
  const trimmed = rawPath.trim();
  if (!trimmed) return null;
  const cleaned = trimmed.replace(/\/+$/, "");
  if (!cleaned || cleaned === "/") return null;
  return cleaned;
}

/** True when `candidatePath` equals one of `roots` or lives inside a subdirectory of one. */
export function isPathWithinRoots(candidatePath: string, roots: readonly string[]): boolean {
  const normalized = normalizeCheckoutRoot(candidatePath);
  if (!normalized) return false;
  for (const root of roots) {
    const cleanRoot = normalizeCheckoutRoot(root);
    if (!cleanRoot) continue;
    if (normalized === cleanRoot || normalized.startsWith(`${cleanRoot}/`)) return true;
  }
  return false;
}

/**
 * Parse a socket local address (e.g. `127.0.0.1:3000`, `[::1]:5173`, `*:8080`, `[::]:4000`)
 * and return its listening TCP port if reachable via localhost, otherwise `null`.
 */
export function parseLocalListeningPort(rawAddress: string): number | null {
  const trimmed = rawAddress.trim();
  if (!trimmed) return null;

  let host: string;
  let portText: string;

  if (trimmed.startsWith("[")) {
    const closeBracket = trimmed.indexOf("]:");
    if (closeBracket < 0) return null;
    host = trimmed.slice(1, closeBracket);
    portText = trimmed.slice(closeBracket + 2);
  } else {
    const lastColon = trimmed.lastIndexOf(":");
    if (lastColon < 0) return null;
    host = trimmed.slice(0, lastColon);
    portText = trimmed.slice(lastColon + 1);
  }

  // Strip IPv6 scope or ss interface suffix such as `127.0.0.1%lo` or `::1%lo0`.
  const percent = host.indexOf("%");
  if (percent >= 0) host = host.slice(0, percent);
  host = host.toLowerCase();

  const port = Number(portText);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;

  const isLocalHost =
    host === "127.0.0.1" ||
    host.startsWith("127.") ||
    host === "localhost" ||
    host === "::1" ||
    host === "::" ||
    host === "0.0.0.0" ||
    host === "*" ||
    host === "::ffff:127.0.0.1" ||
    host === "::ffff:0.0.0.0";

  return isLocalHost ? port : null;
}

/** Parse `ss -tlnpH` output on Linux into listening localhost TCP sockets with owning PIDs. */
export function parseLinuxSsOutput(stdout: string): ListeningSocket[] {
  const results: ListeningSocket[] = [];
  for (const rawLine of stdout.split("\n")) {
    const line = rawLine.trim();
    if (!line || !line.startsWith("LISTEN")) continue;
    const fields = line.split(/\s+/);
    // Format: LISTEN Recv-Q Send-Q Local-Address:Port Peer-Address:Port [users:(...)]
    if (fields.length < 6) continue;
    const localAddress = fields[3] ?? "";
    const port = parseLocalListeningPort(localAddress);
    if (port === null) continue;

    const usersColumn = fields.slice(5).join(" ");
    const pattern = /\("([^"]+)",pid=(\d+)/g;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(usersColumn)) !== null) {
      const command = (match[1] ?? "server").slice(0, 120);
      const pid = Number(match[2]);
      if (!Number.isInteger(pid) || pid <= 1) continue;
      results.push({ pid, port, command, address: localAddress });
    }
  }
  return results;
}

/** Parse parent PID from Linux `/proc/<pid>/stat` safely (handles spaces/parens in comm). */
export function parseLinuxProcStatPpid(statContent: string): number | null {
  const closeParen = statContent.lastIndexOf(")");
  if (closeParen < 0) return null;
  const rest = statContent
    .slice(closeParen + 1)
    .trim()
    .split(/\s+/);
  // After `)`: field 0 is state, field 1 is ppid.
  const ppid = Number(rest[1]);
  return Number.isInteger(ppid) && ppid >= 0 ? ppid : null;
}

/** Parse `lsof -nP -iTCP -sTCP:LISTEN -F pcPn` output on macOS. */
export function parseMacOsLsofListenOutput(stdout: string): ListeningSocket[] {
  const results: ListeningSocket[] = [];
  let currentPid: number | null = null;
  let currentCommand = "server";

  for (const rawLine of stdout.split("\n")) {
    if (!rawLine) continue;
    const prefix = rawLine[0];
    const value = rawLine.slice(1).trim();
    if (prefix === "p") {
      const pid = Number(value);
      currentPid = Number.isInteger(pid) && pid > 1 ? pid : null;
      currentCommand = "server";
    } else if (prefix === "c") {
      if (value) currentCommand = value.slice(0, 120);
    } else if (prefix === "n" && currentPid !== null) {
      // Strip optional trailing " (LISTEN)" if present.
      const address = value.replace(/\s+\(LISTEN\)$/, "");
      const port = parseLocalListeningPort(address);
      if (port === null) continue;
      results.push({ pid: currentPid, port, command: currentCommand, address });
    }
  }

  return results;
}

/** Parse `lsof -a -d cwd -Fn -p <pids>` output into a pid -> cwd map. */
export function parseMacOsLsofCwdOutput(stdout: string): Map<number, string> {
  const cwds = new Map<number, string>();
  let currentPid: number | null = null;
  for (const rawLine of stdout.split("\n")) {
    if (!rawLine) continue;
    const prefix = rawLine[0];
    const value = rawLine.slice(1).trim();
    if (prefix === "p") {
      const pid = Number(value);
      currentPid = Number.isInteger(pid) && pid > 1 ? pid : null;
    } else if (prefix === "n" && currentPid !== null && value) {
      cwds.set(currentPid, value);
    }
  }
  return cwds;
}

/** Parse `ps -o pid=,ppid= -p <pids>` output into a pid -> ppid map. */
export function parsePsPpidOutput(stdout: string): Map<number, number> {
  const parents = new Map<number, number>();
  for (const rawLine of stdout.split("\n")) {
    const parts = rawLine.trim().split(/\s+/);
    if (parts.length < 2) continue;
    const pid = Number(parts[0]);
    const ppid = Number(parts[1]);
    if (Number.isInteger(pid) && pid > 1 && Number.isInteger(ppid) && ppid >= 0) {
      parents.set(pid, ppid);
    }
  }
  return parents;
}

/** Collapse duplicate IPv4/IPv6 sockets on the same port and sort by port ascending. */
export function normalizeDevServers(sockets: readonly ListeningSocket[]): DevServer[] {
  const byPort = new Map<number, DevServer>();
  for (const socket of sockets) {
    if (byPort.has(socket.port)) continue;
    byPort.set(socket.port, {
      port: socket.port,
      url: `http://localhost:${socket.port}`,
      pid: socket.pid,
      command: socket.command.slice(0, 120) || "server",
    });
  }
  return [...byPort.values()].sort((a, b) => a.port - b.port).slice(0, MAX_DEV_SERVERS);
}

async function expandRoots(paths: readonly string[]): Promise<string[]> {
  const normalizedList = paths
    .map((raw) => normalizeCheckoutRoot(raw))
    .filter((entry): entry is string => entry !== null);
  const resolvedList = await Promise.all(
    normalizedList.map(async (normalized) => {
      try {
        return normalizeCheckoutRoot(await realpath(normalized));
      } catch {
        return null;
      }
    }),
  );
  const unique = new Set<string>(normalizedList);
  for (const resolved of resolvedList) {
    if (resolved) unique.add(resolved);
  }
  return [...unique];
}

async function runBoundedCommand(
  file: string,
  args: readonly string[],
  signal?: AbortSignal,
): Promise<string> {
  const combined = signal
    ? AbortSignal.any([signal, AbortSignal.timeout(PROBE_CMD_TIMEOUT_MS)])
    : AbortSignal.timeout(PROBE_CMD_TIMEOUT_MS);
  const { stdout } = await execFileAsync(file, [...args], {
    encoding: "utf8",
    maxBuffer: 2 * 1024 * 1024,
    signal: combined,
  });
  return stdout;
}

async function readLinuxPidCwd(pid: number): Promise<string | null> {
  try {
    const target = await readlink(`/proc/${pid}/cwd`);
    return normalizeCheckoutRoot(target);
  } catch {
    return null;
  }
}

async function readLinuxPidCommand(pid: number, fallback: string): Promise<string> {
  try {
    const raw = await readFile(`/proc/${pid}/cmdline`, "utf8");
    const parts = raw.split("\0").filter(Boolean);
    if (parts.length === 0) return fallback;
    const exe = basename(parts[0] ?? fallback);
    if ((exe === "node" || exe === "bun" || exe === "python3" || exe === "python") && parts[1]) {
      const arg = basename(parts[1]);
      if (arg && !arg.startsWith("-")) return `${exe} ${arg}`.slice(0, 120);
    }
    return exe.slice(0, 120) || fallback;
  } catch {
    return fallback;
  }
}

async function linuxPidMatchesRoots(
  pid: number,
  roots: readonly string[],
  cwdCache: Map<number, string | null>,
  ppidCache: Map<number, number | null>,
): Promise<boolean> {
  let current = pid;
  for (let depth = 0; depth <= MAX_ANCESTOR_DEPTH; depth += 1) {
    if (current <= 1 || current === process.pid) return false;
    let cwd = cwdCache.get(current);
    if (cwd === undefined) {
      cwd = await readLinuxPidCwd(current);
      cwdCache.set(current, cwd);
    }
    if (cwd && isPathWithinRoots(cwd, roots)) return true;

    let ppid = ppidCache.get(current);
    if (ppid === undefined) {
      try {
        const stat = await readFile(`/proc/${current}/stat`, "utf8");
        ppid = parseLinuxProcStatPpid(stat);
      } catch {
        ppid = null;
      }
      ppidCache.set(current, ppid);
    }
    if (!ppid || ppid <= 1 || ppid === current) return false;
    current = ppid;
  }
  return false;
}

async function probeLinuxDevServers(
  roots: readonly string[],
  signal?: AbortSignal,
): Promise<DevServer[]> {
  let stdout: string;
  try {
    stdout = await runBoundedCommand("ss", ["-tlnpH"], signal);
  } catch {
    return [];
  }

  const sockets = parseLinuxSsOutput(stdout);
  if (sockets.length === 0) return [];

  const cwdCache = new Map<number, string | null>();
  const ppidCache = new Map<number, number | null>();
  const matchedPids = new Map<number, boolean>();
  const uniquePids = [...new Set(sockets.map((socket) => socket.pid))];

  await Promise.all(
    uniquePids.map(async (pid) => {
      if (signal?.aborted) return;
      const ok = await linuxPidMatchesRoots(pid, roots, cwdCache, ppidCache);
      matchedPids.set(pid, ok);
    }),
  );

  const matchedSockets: ListeningSocket[] = [];
  for (const socket of sockets) {
    if (!matchedPids.get(socket.pid)) continue;
    const command = await readLinuxPidCommand(socket.pid, socket.command);
    matchedSockets.push({ ...socket, command });
  }

  return normalizeDevServers(matchedSockets);
}

async function readMacOsCwds(
  pids: readonly number[],
  signal?: AbortSignal,
): Promise<Map<number, string>> {
  if (pids.length === 0) return new Map();
  try {
    const stdout = await runBoundedCommand(
      "lsof",
      ["-a", "-d", "cwd", "-Fn", "-p", pids.join(",")],
      signal,
    );
    return parseMacOsLsofCwdOutput(stdout);
  } catch {
    return new Map();
  }
}

async function readMacOsPpids(
  pids: readonly number[],
  signal?: AbortSignal,
): Promise<Map<number, number>> {
  if (pids.length === 0) return new Map();
  try {
    const stdout = await runBoundedCommand(
      "ps",
      ["-o", "pid=,ppid=", "-p", pids.join(",")],
      signal,
    );
    return parsePsPpidOutput(stdout);
  } catch {
    return new Map();
  }
}

interface AncestorFrontierEntry {
  rootPid: number;
  currentPid: number;
}

async function resolveNextMacOsParents(
  frontier: readonly AncestorFrontierEntry[],
  signal?: AbortSignal,
): Promise<AncestorFrontierEntry[]> {
  const ppids = await readMacOsPpids(
    [...new Set(frontier.map((entry) => entry.currentPid))],
    signal,
  );
  const nextParents: AncestorFrontierEntry[] = [];
  for (const entry of frontier) {
    const ppid = ppids.get(entry.currentPid);
    if (ppid && ppid > 1 && ppid !== process.pid && ppid !== entry.currentPid) {
      nextParents.push({ rootPid: entry.rootPid, currentPid: ppid });
    }
  }
  return nextParents;
}

async function matchMacOsAncestors(
  unresolvedPids: readonly number[],
  roots: readonly string[],
  matchedPids: Set<number>,
  signal?: AbortSignal,
): Promise<void> {
  let frontier: AncestorFrontierEntry[] = unresolvedPids.map((pid) => ({
    rootPid: pid,
    currentPid: pid,
  }));
  for (let depth = 0; depth < 2; depth += 1) {
    if (frontier.length === 0 || signal?.aborted) break;
    const nextParents = await resolveNextMacOsParents(frontier, signal);
    if (nextParents.length === 0 || signal?.aborted) break;

    const parentCwds = await readMacOsCwds(
      [...new Set(nextParents.map((entry) => entry.currentPid))],
      signal,
    );
    const stillUnresolved: AncestorFrontierEntry[] = [];
    for (const entry of nextParents) {
      const cwd = parentCwds.get(entry.currentPid);
      if (cwd && isPathWithinRoots(cwd, roots)) matchedPids.add(entry.rootPid);
      else stillUnresolved.push(entry);
    }
    frontier = stillUnresolved;
  }
}

async function probeMacOsDevServers(
  roots: readonly string[],
  signal?: AbortSignal,
): Promise<DevServer[]> {
  let stdout: string;
  try {
    stdout = await runBoundedCommand(
      "lsof",
      ["-nP", "-iTCP", "-sTCP:LISTEN", "-F", "pcPn"],
      signal,
    );
  } catch {
    return [];
  }

  const sockets = parseMacOsLsofListenOutput(stdout).filter((socket) => socket.pid !== process.pid);
  if (sockets.length === 0) return [];

  const uniquePids = [...new Set(sockets.map((socket) => socket.pid))];
  const cwds = await readMacOsCwds(uniquePids, signal);
  const matchedPids = new Set<number>();
  const unresolved: number[] = [];

  for (const pid of uniquePids) {
    const cwd = cwds.get(pid);
    if (cwd && isPathWithinRoots(cwd, roots)) matchedPids.add(pid);
    else unresolved.push(pid);
  }

  await matchMacOsAncestors(unresolved, roots, matchedPids, signal);
  return normalizeDevServers(sockets.filter((socket) => matchedPids.has(socket.pid)));
}

/**
 * Detect localhost listening TCP dev servers owned by processes running inside
 * any of `paths` (portable Linux `ss` + `/proc`, macOS `lsof`).
 */
export async function probeListeningDevServers(
  paths: readonly string[],
  signal?: AbortSignal,
): Promise<DevServer[]> {
  const roots = await expandRoots(paths);
  if (roots.length === 0 || signal?.aborted) return [];

  if (process.platform === "linux") {
    return probeLinuxDevServers(roots, signal);
  }
  if (process.platform === "darwin") {
    return probeMacOsDevServers(roots, signal);
  }
  return [];
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    return code === "EPERM";
  }
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Stop a listening dev server only after re-verifying it belongs to one of `paths`.
 * Sends SIGTERM first, then escalates to SIGKILL after a brief bounded grace window.
 */
export async function stopListeningDevServer(
  args: { paths: readonly string[]; port: number; pid?: number },
  signal?: AbortSignal,
): Promise<{ stopped: boolean; port: number }> {
  const servers = await probeListeningDevServers(args.paths, signal);
  const target =
    (args.pid !== undefined
      ? servers.find((entry) => entry.port === args.port && entry.pid === args.pid)
      : undefined) ?? servers.find((entry) => entry.port === args.port);

  if (!target || target.pid <= 1 || target.pid === process.pid) {
    return { stopped: false, port: args.port };
  }

  try {
    process.kill(target.pid, "SIGTERM");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (code === "ESRCH") return { stopped: true, port: args.port };
    return { stopped: false, port: args.port };
  }

  const deadline = Date.now() + STOP_GRACE_MS;
  while (Date.now() < deadline) {
    if (signal?.aborted) break;
    if (!isPidAlive(target.pid)) return { stopped: true, port: args.port };
    await sleep(STOP_POLL_INTERVAL_MS, signal);
  }

  if (isPidAlive(target.pid)) {
    try {
      process.kill(target.pid, "SIGKILL");
    } catch {
      // Ignore if it exited concurrently.
    }
  }

  return { stopped: true, port: args.port };
}
