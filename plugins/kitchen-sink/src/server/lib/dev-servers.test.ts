import { expect, onTestFinished, test } from "vite-plus/test";
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import {
  isPathWithinRoots,
  normalizeDevServers,
  parseLinuxProcStatPpid,
  parseLinuxSsOutput,
  parseLocalListeningPort,
  parseMacOsLsofCwdOutput,
  parseMacOsLsofListenOutput,
  parsePsPpidOutput,
  probeListeningDevServers,
  stopListeningDevServer,
} from "../../host/dev-servers-probe.ts";
import {
  listThreadDevServers,
  stopThreadDevServer,
  type DevServersHostClient,
} from "./dev-servers.ts";

test("parseLocalListeningPort accepts loopback and wildcard bindings and rejects external IPs", () => {
  expect(parseLocalListeningPort("127.0.0.1:3000")).toBe(3000);
  expect(parseLocalListeningPort("[::1]:5173")).toBe(5173);
  expect(parseLocalListeningPort("*:8080")).toBe(8080);
  expect(parseLocalListeningPort("0.0.0.0:4321")).toBe(4321);
  expect(parseLocalListeningPort("[::]:4000")).toBe(4000);
  expect(parseLocalListeningPort("127.0.0.1%lo:9000")).toBe(9000);
  expect(parseLocalListeningPort("192.168.1.5:3000")).toBeNull();
  expect(parseLocalListeningPort("10.0.0.1:80")).toBeNull();
  expect(parseLocalListeningPort("127.0.0.1:0")).toBeNull();
  expect(parseLocalListeningPort("127.0.0.1:70000")).toBeNull();
});

test("isPathWithinRoots enforces directory boundaries and rejects filesystem root", () => {
  expect(isPathWithinRoots("/worktrees/feat-1", ["/worktrees/feat-1"])).toBe(true);
  expect(isPathWithinRoots("/worktrees/feat-1/apps/web", ["/worktrees/feat-1/"])).toBe(true);
  expect(isPathWithinRoots("/worktrees/feat-10", ["/worktrees/feat-1"])).toBe(false);
  expect(isPathWithinRoots("/anything", ["/"])).toBe(false);
});

test("parseLinuxSsOutput and parseLinuxProcStatPpid parse real ss and /proc stat lines", () => {
  const ss = [
    'LISTEN 0 511 127.0.0.1:3000 0.0.0.0:* users:(("bun",pid=4123,fd=18))',
    'LISTEN 0 511 [::1]:3000 [::]:* users:(("bun",pid=4123,fd=19))',
    'LISTEN 0 511 *:5173 *:* users:(("node",pid=5200,fd=21))',
    'LISTEN 0 511 192.168.1.2:22 0.0.0.0:* users:(("sshd",pid=900,fd=3))',
  ].join("\n");

  const parsed = parseLinuxSsOutput(ss);
  expect(parsed).toHaveLength(3);
  expect(normalizeDevServers(parsed)).toEqual([
    { port: 3000, url: "http://localhost:3000", pid: 4123, command: "bun" },
    { port: 5173, url: "http://localhost:5173", pid: 5200, command: "node" },
  ]);

  expect(parseLinuxProcStatPpid("4123 (next (dev) server) S 1024 4123 4123 0 -1")).toBe(1024);
});

test("macOS lsof and ps parsers extract listening ports, cwds, and parent pids", () => {
  const lsofListen = [
    "p7100",
    "cvite",
    "n127.0.0.1:5173",
    "n[::1]:5173",
    "p7200",
    "cnode",
    "n*:3000 (LISTEN)",
    "n10.0.0.5:9999",
  ].join("\n");

  const sockets = parseMacOsLsofListenOutput(lsofListen);
  expect(normalizeDevServers(sockets)).toEqual([
    { port: 3000, url: "http://localhost:3000", pid: 7200, command: "node" },
    { port: 5173, url: "http://localhost:5173", pid: 7100, command: "vite" },
  ]);

  const lsofCwd = [
    "p7100",
    "n/Users/scott/worktrees/feat-a/web",
    "p7200",
    "n/Users/scott/other",
  ].join("\n");
  const cwds = parseMacOsLsofCwdOutput(lsofCwd);
  expect(cwds.get(7100)).toBe("/Users/scott/worktrees/feat-a/web");
  expect(cwds.get(7200)).toBe("/Users/scott/other");

  const ps = "  7100  7001\n  7200  1\n";
  const parents = parsePsPpidOutput(ps);
  expect(parents.get(7100)).toBe(7001);
  expect(parents.get(7200)).toBe(1);
});

test("live probe detects and safely stops a child TCP server scoped to its checkout directory", async () => {
  if (process.platform !== "linux" && process.platform !== "darwin") return;

  const worktreeDir = await mkdtemp(join(tmpdir(), "ks-dev-server-wt-"));
  const otherDir = await mkdtemp(join(tmpdir(), "ks-dev-server-other-"));
  onTestFinished(async () => {
    await rm(worktreeDir, { recursive: true, force: true });
    await rm(otherDir, { recursive: true, force: true });
  });

  const child = spawn(
    process.execPath,
    [
      "-e",
      `const net = require("node:net");
       const srv = net.createServer();
       srv.listen(0, "127.0.0.1", () => {
         console.log("PORT=" + srv.address().port);
       });
       setInterval(() => {}, 60000);`,
    ],
    { cwd: worktreeDir, stdio: ["ignore", "pipe", "pipe"] },
  );
  onTestFinished(() => {
    try {
      child.kill("SIGKILL");
    } catch {
      // Already exited.
    }
  });

  const port = await new Promise<number>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("timed out waiting for child port")), 5_000);
    let buf = "";
    child.stdout.on("data", (chunk) => {
      buf += String(chunk);
      const match = /PORT=(\d+)/.exec(buf);
      if (match) {
        clearTimeout(timer);
        resolve(Number(match[1]));
      }
    });
    child.on("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`child exited early with ${code}`));
    });
  });

  const found = await probeListeningDevServers([worktreeDir]);
  expect(found.some((entry) => entry.port === port && entry.pid === child.pid)).toBe(true);

  // Unrelated directory must NOT see or be allowed to stop the server.
  const unrelated = await probeListeningDevServers([otherDir]);
  expect(unrelated.some((entry) => entry.port === port)).toBe(false);
  expect(await stopListeningDevServer({ paths: [otherDir], port, pid: child.pid })).toEqual({
    stopped: false,
    port,
  });

  // Owning checkout directory stops the process cleanly.
  expect(await stopListeningDevServer({ paths: [worktreeDir], port, pid: child.pid })).toEqual({
    stopped: true,
    port,
  });
});

test("listThreadDevServers enriches matching previewUrl and degrades gracefully when host is offline", async () => {
  const kv = new Map<string, unknown>([
    [
      "project-scripts:proj_1",
      [
        {
          id: "dev",
          name: "Dev",
          command: "bun dev",
          previewUrl: "http://localhost:3000/dashboard",
        },
      ],
    ],
  ]);

  const bb = {
    log: { debug: () => undefined },
    storage: { kv: { get: async (key: string) => kv.get(key) } },
    sdk: {
      threads: {
        get: async () => ({
          id: "thr_1",
          projectId: "proj_1",
          environmentId: "env_1",
          workEnvironmentIds: [],
        }),
      },
      environments: {
        get: async () => ({
          id: "env_1",
          hostId: "host_1",
          path: "/worktrees/wt-1",
          status: "ready",
        }),
      },
      terminals: {
        list: async () => ({
          sessions: [
            {
              id: "t1",
              hostId: "host_1",
              initialCwd: "/worktrees/wt-1/apps/web",
              status: "running",
            },
          ],
        }),
      },
      files: {
        read: async () => {
          throw Object.assign(new Error("missing"), { status: 404 });
        },
      },
    },
  } as unknown as BbPluginApi;

  let probedPaths: string[] = [];
  const hostClient: DevServersHostClient = {
    call: async (method, input) => {
      if (method === "probeDevServers") {
        probedPaths = [...(input as { paths: string[] }).paths];
        return {
          servers: [{ port: 3000, url: "http://localhost:3000", pid: 1234, command: "vite" }],
        } as never;
      }
      return { stopped: true, port: (input as { port: number }).port } as never;
    },
  };

  const listed = await listThreadDevServers(bb, { threadId: "thr_1" }, hostClient);
  expect(probedPaths).toEqual(["/worktrees/wt-1", "/worktrees/wt-1/apps/web"]);
  expect(listed).toEqual({
    servers: [{ port: 3000, url: "http://localhost:3000/dashboard", pid: 1234, command: "vite" }],
  });

  const stopped = await stopThreadDevServer(
    bb,
    { threadId: "thr_1", port: 3000, pid: 1234 },
    hostClient,
  );
  expect(stopped).toEqual({ stopped: true, port: 3000 });

  const offlineClient: DevServersHostClient = {
    call: async () => {
      throw new Error("host offline");
    },
  };
  expect(await listThreadDevServers(bb, { threadId: "thr_1" }, offlineClient)).toEqual({
    servers: [],
    hostOffline: true,
  });
});

test("a checkout that could not be read is not a checkout without servers", async () => {
  const bb = {
    sdk: {
      environments: { get: () => Promise.reject(new Error("timed out")) },
      terminals: {
        list: async () => ({
          sessions: [{ hostId: "host_1", initialCwd: "/elsewhere", status: "running" }],
        }),
      },
    },
  } as unknown as BbPluginApi;
  const hostClient = { call: async () => ({ servers: [] }) } as unknown as DevServersHostClient;
  const listed = await listThreadDevServers(
    bb,
    { threadId: "thr_1", environmentId: "env_1" },
    hostClient,
  );
  expect(listed).toEqual({ servers: [], hostOffline: true });
});
