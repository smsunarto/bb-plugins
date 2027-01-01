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
