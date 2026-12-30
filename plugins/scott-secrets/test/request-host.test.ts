import { expect, onTestFinished, test } from "vite-plus/test";
import { experimental_PluginRpcCallError } from "@get-bb/plugin-sdk";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import plugin from "../src/server/server.ts";

/** Ported from upstream #8977 (`plugins/secrets/src/server-harness.test.ts`). */

const THREAD = "thr_harness";

type FakeHost = {
  id: string;
  name: string;
  status?: "connected" | "disconnected";
  lifecycle?: { phase: string };
};

const HOSTS: FakeHost[] = [
  { id: "host_bee", name: "bee" },
  { id: "host_win", name: "win" },
];

/** Like bb: machines still being created are listed only with `includeCreating`. */
function listHosts(hosts: readonly FakeHost[], args?: { includeCreating?: boolean }) {
  return hosts.filter((host) => args?.includeCreating || host.lifecycle?.phase !== "creating");
}

async function load(threadHost: { id: string; name: string } | null, hosts: FakeHost[] = HOSTS) {
  const { harness, bb } = createFakePluginHost({ pluginId: "scott-secrets", sdk: {} });
  onTestFinished(() => harness.lifecycle.dispose());
  harness.sdk.stub("threads.get", () => ({ id: THREAD, host: threadHost }));
  harness.sdk.stub("hosts.list", (args?: { includeCreating?: boolean }) => listHosts(hosts, args));
  harness.sdk.stub("files.read", () => ({ content: "", contentEncoding: "utf8", sha256: "s0" }));
  harness.sdk.stub("files.write", () => ({ outcome: "written" }));
  await plugin(bb);
  return harness;
}

type Harness = Awaited<ReturnType<typeof load>>;

/** The error an RPC caller receives, normalised the way the SDK client does. */
async function rpcRefusal(harness: Harness, input: Record<string, unknown>) {
  try {
    await harness.callRpc("request", { threadId: THREAD, names: ["DUMMY"], ...input });
  } catch (error) {
    return experimental_PluginRpcCallError.from(error);
  }
  throw new Error("the RPC did not refuse");
}

async function nextInteraction(harness: Harness) {
  for (let tries = 0; tries < 200; tries += 1) {
    const pending = harness.pendingInteractions[0];
    if (pending) return pending;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("no interaction opened");
}

test("a hostless thread must name the machine and an absolute path", async () => {
  const harness = await load(null);
  const missing = await harness.runCli(["request", "DUMMY", "--write-env", "/srv/app/.env"], {
    threadId: THREAD,
    cwd: "/workspace",
  });
  expect(missing.exitCode).toBe(1);
  expect(missing.stderr).toContain("pass --host <machine> and an absolute --write-env");

  const relative = await harness.runCli(
    ["request", "DUMMY", "--host", "bee", "--write-env", ".env"],
    { threadId: THREAD, cwd: "/workspace" },
  );
  expect(relative.stderr).toContain("absolute --write-env path");

  const unknown = await harness.runCli(
    ["request", "DUMMY", "--host", "nope", "--write-env", "/srv/app/.env"],
    { threadId: THREAD },
  );
  expect(unknown.stderr).toContain("Unknown machine: nope.");

  expect(harness.pendingInteractions).toEqual([]);
  expect(harness.sdk.callsTo("files.read")).toEqual([]);
});

test("--machine names the destination in the form and writes there with mode 0600", async () => {
  const harness = await load(null);
  const run = harness.runCli(
    ["request", "DUMMY", "--machine", "bee", "--write-env", "/srv/app/.env"],
    { threadId: THREAD },
  );
  const ask = await nextInteraction(harness);
  expect(ask.payload).toMatchObject({
    destination: { kind: "dotenv", machine: "bee", path: "/srv/app/.env" },
  });
  harness.submitInteraction(ask.id, { values: { DUMMY: "dummy-only" } });
  const result = await run;
  expect(result.exitCode).toBe(0);
  expect(result.stdout).not.toContain("dummy-only");
  expect(harness.sdk.callsTo("files.write")[0]?.[0]).toMatchObject({
    hostId: "host_bee",
    path: "/srv/app/.env",
    mode: 0o600,
  });
});

test("--host accepts a machine id and an absolute Windows path", async () => {
  const harness = await load(null);
  const run = harness.runCli(
    ["request", "DUMMY", "--host", "host_win", "--write-env", "C:\\isolated\\.env"],
    { threadId: THREAD },
  );
  const ask = await nextInteraction(harness);
  expect(ask.payload).toMatchObject({
    destination: { machine: "win", path: "C:\\isolated\\.env" },
  });
  harness.cancelInteraction(ask.id);
  expect((await run).exitCode).toBe(1);
});

test("a hosted thread without --host keeps its host and names no machine", async () => {
  const harness = await load({ id: "host_1", name: "dev-pc" });
  const run = harness.runCli(["request", "DUMMY", "--write-env", ".env"], {
    threadId: THREAD,
    cwd: "/workspace",
  });
  const ask = await nextInteraction(harness);
  expect(ask.payload).toMatchObject({ destination: { path: "/workspace/.env" } });
  expect(ask.payload).not.toHaveProperty("destination.machine");
  expect(harness.sdk.callsTo("files.read")[0]?.[0]).toEqual({
    hostId: "host_1",
    path: "/workspace/.env",
  });
  expect(harness.sdk.callsTo("hosts.list")).toEqual([]);
  harness.cancelInteraction(ask.id);
  await run;
});

test("the request RPC opens the same masked form and returns only metadata", async () => {
  const harness = await load(null);
  const call = harness.callRpc("request", {
    threadId: THREAD,
    names: ["DUMMY"],
    host: "bee",
    writeEnv: "/srv/app/.env",
    purpose: "Dummy test only",
    describe: { DUMMY: "A throwaway value" },
  });
  const ask = await nextInteraction(harness);
  expect(ask.payload).toMatchObject({
    purpose: "Dummy test only",
    destination: { machine: "bee", path: "/srv/app/.env" },
    fields: [{ name: "DUMMY", description: "A throwaway value" }],
  });
  harness.submitInteraction(ask.id, { values: { DUMMY: "dummy-only" } });
  const result = await call;
  expect(result).toEqual({
    path: "/srv/app/.env",
    names: ["DUMMY"],
    added: 1,
    updated: 0,
    unchanged: 0,
  });
  expect(JSON.stringify(result)).not.toContain("dummy-only");
});

test("an exact machine id wins over another machine named the same", async () => {
  // host_b's display name shadows host_a's id; the id must still pick host_a.
  const harness = await load(null, [
    { id: "host_b", name: "host_a" },
    { id: "host_a", name: "alpha" },
  ]);
  const run = harness.runCli(["request", "DUMMY", "--host", "host_a", "--write-env", "/srv/.env"], {
    threadId: THREAD,
  });
  const ask = await nextInteraction(harness);
  expect(ask.payload).toMatchObject({
    destination: { machine: "alpha", machineId: "host_a", path: "/srv/.env" },
  });
  expect(harness.sdk.callsTo("files.read")[0]?.[0]).toMatchObject({ hostId: "host_a" });
  harness.cancelInteraction(ask.id);
  await run;
});

test("an ambiguous machine name is refused with the matching ids, before any file access", async () => {
  const harness = await load(null, [
    { id: "host_one", name: "workstation" },
    { id: "host_two", name: "workstation" },
  ]);
  const result = await harness.runCli(
    ["request", "DUMMY", "--host", "workstation", "--write-env", "/srv/.env", "--json"],
    { threadId: THREAD },
  );
  expect(result.exitCode).toBe(1);
  expect(JSON.parse(result.stdout).error).toEqual({
    code: "ambiguous_host",
    message:
      "Machine name 'workstation' is ambiguous. Matches: host_one, host_two. Pass the machine id.",
  });
  expect(harness.sdk.callsTo("files.read")).toEqual([]);
  expect(harness.pendingInteractions).toEqual([]);
});

test("a unique machine name shows both name and id in the form", async () => {
  const harness = await load(null);
  const run = harness.runCli(["request", "DUMMY", "--host", "bee", "--write-env", "/srv/.env"], {
    threadId: THREAD,
  });
  const ask = await nextInteraction(harness);
  expect(ask.payload).toMatchObject({ destination: { machine: "bee", machineId: "host_bee" } });
  harness.cancelInteraction(ask.id);
  await run;
});

test("a hosted thread cannot redirect the write to another machine", async () => {
  const harness = await load({ id: "host_win", name: "win" });
  for (const argv of [
    ["request", "DUMMY", "--host", "bee", "--write-env", "/srv/.env", "--json"],
    ["request", "DUMMY", "--machine", "host_bee", "--write-env", "/srv/.env", "--json"],
  ]) {
    const result = await harness.runCli(argv, { threadId: THREAD, cwd: "/workspace" });
    expect(result.exitCode).toBe(1);
    expect(JSON.parse(result.stdout).error.code).toBe("host_mismatch");
  }
  const refused = await rpcRefusal(harness, { host: "bee", writeEnv: "/srv/.env" });
  expect(refused).toMatchObject({ code: "forbidden", issues: [{ message: "host_mismatch" }] });
  expect(refused.message).toContain("runs on win (host_win)");
  expect(harness.sdk.callsTo("files.read")).toEqual([]);
  expect(harness.pendingInteractions).toEqual([]);
});

test("a hosted thread may name its own machine", async () => {
  const harness = await load({ id: "host_win", name: "win" });
  const run = harness.runCli(["request", "DUMMY", "--host", "win", "--write-env", ".env"], {
    threadId: THREAD,
    cwd: "/workspace",
  });
  const ask = await nextInteraction(harness);
  expect(ask.payload).toMatchObject({
    destination: { machine: "win", machineId: "host_win", path: "/workspace/.env" },
  });
  harness.cancelInteraction(ask.id);
  await run;
});

test("the request RPC needs no cwd for an absolute path on a hosted thread", async () => {
  const harness = await load({ id: "host_win", name: "win" });
  const call = harness.callRpc("request", {
    threadId: THREAD,
    names: ["DUMMY"],
    writeEnv: "/srv/app/.env",
  });
  const ask = await nextInteraction(harness);
  expect(ask.payload).toMatchObject({ destination: { path: "/srv/app/.env" } });
  harness.submitInteraction(ask.id, { values: { DUMMY: "dummy-only" } });
  expect(await call).toMatchObject({ path: "/srv/app/.env", names: ["DUMMY"] });
  expect(harness.sdk.callsTo("files.write")[0]?.[0]).toMatchObject({ hostId: "host_win" });
});

test("a relative path still needs the working directory", async () => {
  const harness = await load({ id: "host_win", name: "win" });
  await expect(
    harness.callRpc("request", { threadId: THREAD, names: ["DUMMY"], writeEnv: ".env" }),
  ).rejects.toThrow(/requires the invoking working directory/u);
  expect(harness.sdk.callsTo("files.read")).toEqual([]);
});

test("machine lookup includes machines still being created", async () => {
  const harness = await load(null, [
    { id: "host_live", name: "dev-pc", status: "connected", lifecycle: { phase: "active" } },
    { id: "host_new", name: "dev-pc", status: "disconnected", lifecycle: { phase: "creating" } },
  ]);
  const result = await harness.runCli(
    ["request", "DUMMY", "--host", "dev-pc", "--write-env", "/srv/.env", "--json"],
    { threadId: THREAD },
  );
  expect(JSON.parse(result.stdout).error).toMatchObject({ code: "ambiguous_host" });
  expect(JSON.parse(result.stdout).error.message).toContain("host_live, host_new");
  expect(harness.sdk.callsTo("hosts.list")[0]?.[0]).toEqual({ includeCreating: true });
  expect(harness.sdk.callsTo("files.read")).toEqual([]);
  expect(harness.pendingInteractions).toEqual([]);
});

test("a unique machine that cannot take a write yet is refused on its own", async () => {
  const harness = await load(null, [
    { id: "host_new", name: "fresh", status: "disconnected", lifecycle: { phase: "creating" } },
    { id: "host_off", name: "asleep", status: "disconnected", lifecycle: { phase: "active" } },
  ]);
  for (const name of ["fresh", "asleep"]) {
    const result = await harness.runCli(
      ["request", "DUMMY", "--host", name, "--write-env", "/srv/.env", "--json"],
      { threadId: THREAD },
    );
    expect(JSON.parse(result.stdout).error.code).toBe("machine_unavailable");
  }
  expect(await rpcRefusal(harness, { host: "fresh", writeEnv: "/srv/.env" })).toMatchObject({
    code: "conflict",
    issues: [{ message: "machine_unavailable" }],
  });
  expect(harness.sdk.callsTo("files.read")).toEqual([]);
});

test("the request RPC refuses routing errors with a refusal code and the reason", async () => {
  const ambiguous = await load(null, [
    { id: "host_one", name: "workstation" },
    { id: "host_two", name: "workstation" },
  ]);
  expect(await rpcRefusal(ambiguous, { host: "workstation", writeEnv: "/srv/.env" })).toMatchObject(
    { code: "invalid", issues: [{ message: "ambiguous_host" }] },
  );

  const hostless = await load(null);
  expect(await rpcRefusal(hostless, { host: "nope", writeEnv: "/srv/.env" })).toMatchObject({
    code: "invalid",
    issues: [{ message: "unknown_host" }],
  });
  expect(await rpcRefusal(hostless, { writeEnv: "/srv/.env" })).toMatchObject({
    code: "invalid",
    issues: [{ message: "missing_host" }],
  });
  expect(hostless.sdk.callsTo("files.read")).toEqual([]);
});
