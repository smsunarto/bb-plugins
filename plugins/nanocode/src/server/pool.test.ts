import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { localPath, localSignature, signatureHeader } from "../shared/local-pool.ts";
import { createServer, type IncomingHttpHeaders } from "node:http";
import { test, type TestContext } from "node:test";
import { createFakePluginHost, type FakeSdkOverrides } from "@get-bb/plugin-sdk/testing";
import {
  poolPath,
  poolUrlEnv,
  poolTicketEnv,
  routes,
  ticketHeader,
  threadHeader,
} from "../shared/pool.ts";
import nanocode from "./server.ts";

const context = { hostId: "host_mac", threadId: "thr_test", projectId: "proj_demo" };
const machine = { kind: "machine", hostId: context.hostId } as const;
const owner = { kind: "owner", serverHostId: context.hostId } as const;

function setup(t: TestContext, loopbackBaseUrl?: string, sdk?: FakeSdkOverrides) {
  const { bb, harness } = createFakePluginHost({ pluginId: "nanocode", loopbackBaseUrl, sdk });
  t.after(() => harness.lifecycle.dispose());
  nanocode(bb);
  return { ...harness, files: () => bb.storage.experimental_directory() };
}

async function enabled(harness: ReturnType<typeof setup>) {
  const { behavior } = harness;
  await behavior.setSettings({ accountPool: true });
  const entries = await behavior.resolveProviderEnv("nanocode", context);
  const ticket = entries.find((entry) => entry.name === poolTicketEnv);
  assert.ok(ticket && typeof ticket.value === "string");
  assert.ok(!ticket.recordValue);
  assert.deepEqual(entries.find((entry) => entry.name === poolUrlEnv)?.value, {
    serverPath: poolPath,
  });
  return {
    [ticketHeader]: ticket.value,
    [threadHeader]: context.threadId,
    "content-type": "application/json",
  };
}

test("pooling is opt-in and cannot mint a thread grant for model discovery", async (t) => {
  const harness = setup(t);
  const { behavior } = harness;
  const provider = harness.inspection.registrations.providerRegistrations[0];
  assert.ok(provider?.deriveProviderOptions);
  const command = {
    threadId: context.threadId,
    projectId: context.projectId,
    model: "gpt-6-luna",
    permissionMode: "full" as const,
  };
  assert.deepEqual(provider.deriveProviderOptions({ ...command, settings: {} }), {
    accountPool: false,
  });
  assert.deepEqual(await behavior.resolveProviderEnv("nanocode", context), []);
  assert.equal(
    await behavior.resolveProviderEnvHealth("nanocode", { hostId: context.hostId }),
    null,
  );
  await enabled(harness);
  assert.deepEqual(
    provider.deriveProviderOptions({ ...command, settings: { accountPool: true } }),
    { accountPool: true },
  );
  assert.deepEqual(
    await behavior.resolveProviderEnv("nanocode", { ...context, threadId: null, projectId: null }),
    [],
  );
});

test("the pool command reports each route independently, without exposing credentials or starting a turn", async (t) => {
  const harness = setup(t);
  const { behavior, sdk } = harness;
  const cmd = () => behavior.runCli(["pool", "--json"]);
  assert.deepEqual(JSON.parse((await cmd()).stdout), {
    enabled: false,
    claude: "off",
    codex: "off",
  });
  assert.equal(sdk.callsTo("plugins.callRpc").length, 0);
  await enabled(harness);
  const available = {
    kind: "routed",
    baseUrl: "http://127.0.0.1:38886/hub",
    token: "test-private",
  };
  sdk.stub("plugins.callRpc", ({ input }: { input: { api: string } }) => {
    if (input.api === routes.codex.api) throw new Error("test-private");
    return available;
  });
  const result = await cmd();
  assert.equal(result.exitCode, 0);
  assert.deepEqual(JSON.parse(result.stdout), {
    enabled: true,
    claude: "available",
    codex: "unreachable",
  });
  assert.doesNotMatch(JSON.stringify(result), /test-private|127\.0\.0\.1/);
  assert.equal(
    await behavior.resolveProviderEnvHealth("nanocode", { hostId: context.hostId }),
    null,
  );
  sdk.stub("plugins.callRpc", () => available);
  assert.equal(
    (await behavior.resolveProviderEnvHealth("nanocode", { hostId: context.hostId }))?.label,
    "Account Pooler",
  );
  assert.match((await behavior.runCli(["pool"])).stdout, /Claude +available\nCodex +available/);
});

test("grants are bound to this host, thread and plugin load, and stop working when disabled", async (t) => {
  const harness = setup(t);
  const { behavior } = harness;
  const headers = await enabled(harness);
  for (const init of [
    { headers, experimental_caller: { kind: "other" as const } },
    { headers, experimental_caller: { ...owner, serverHostId: null } },
    { headers, experimental_caller: { ...machine, hostId: "host_other" } },
    { headers: { ...headers, [threadHeader]: "thr_other" }, experimental_caller: machine },
    {
      headers: { ...headers, [ticketHeader]: headers[ticketHeader] + "-" },
      experimental_caller: machine,
    },
    { headers: { ...headers, origin: "http://localhost" }, experimental_caller: owner },
    { experimental_caller: owner },
  ]) {
    assert.equal((await behavior.fetchHttp("POST", routes.claude.path, init)).status, 403);
  }
  const next = setup(t);
  await enabled(next);
  const init = { headers, experimental_caller: machine };
  assert.equal((await next.behavior.fetchHttp("POST", routes.codex.path, init)).status, 403);
  await behavior.setSettings({ accountPool: false });
  const off = await behavior.fetchHttp("POST", routes.codex.path, init);
  assert.equal(off.status, 424);
  assert.match(await off.text(), /disabled/);
  assert.equal(harness.sdk.callsTo("plugins.callRpc").length, 0);
});

test("the same-machine webhook requires both the local signature and a current thread grant", async (t) => {
  const harness = setup(t);
  const headers = await enabled(harness);
  const ticket = headers[ticketHeader];
  const key = readFileSync(join(harness.files(), "pool-" + ticket.split(".")[0]));
  const path = routes.claude.path;
  const signed = {
    ...headers,
    [signatureHeader]: localSignature(key, path, ticket, context.threadId),
  };
  const post = (values: Record<string, string>, endpoint: string = path) =>
    harness.behavior.fetchHttp("POST", localPath + endpoint, {
      headers: values,
      experimental_caller: { kind: "other" },
    });
  harness.sdk.stub("plugins.callRpc", () => ({ kind: "unavailable" }));
  assert.equal((await post(headers)).status, 403);
  assert.equal((await post(signed, routes.codex.path)).status, 403);
  assert.equal((await post({ ...signed, origin: "http://localhost" })).status, 403);
  const other = "thr_other";
  assert.equal(
    (
      await post({
        ...signed,
        [threadHeader]: other,
        [signatureHeader]: localSignature(key, path, ticket, other),
      })
    ).status,
    403,
  );
  assert.equal(harness.sdk.callsTo("plugins.callRpc").length, 0);
  assert.equal((await post(signed)).status, 424);
  assert.equal(harness.sdk.callsTo("plugins.callRpc").length, 1);
});

test("route refusals, disabled accounts and non-local destinations fail without leaking details", async (t) => {
  const harness = setup(t);
  const headers = await enabled(harness);
  const check = async (pattern: RegExp) => {
    const reply = await harness.behavior.fetchHttp("POST", routes.codex.path, {
      headers,
      experimental_caller: owner,
    });
    assert.equal(reply.status, 424);
    const body = await reply.text();
    assert.match(body, pattern);
    assert.doesNotMatch(body, /private-detail/);
  };
  harness.sdk.stub("plugins.callRpc", () => ({ kind: "unavailable" }));
  await check(/bb pool status/);
  harness.sdk.stub("plugins.callRpc", () => ({
    kind: "routed",
    baseUrl: "https://example.invalid/v1",
    token: "private-detail",
  }));
  await check(/unexpected server/);
  harness.sdk.stub("plugins.callRpc", () => {
    throw new Error("private-detail");
  });
  await check(/Cannot reach/);
});

test("both streaming APIs use fresh plugin routes, isolate credentials and preserve retry hints", async (t) => {
  const requests: { path: string | undefined; headers: IncomingHttpHeaders; body: string }[] = [];
  const upstream = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    requests.push({ path: req.url, headers: req.headers, body: Buffer.concat(chunks).toString() });
    res.writeHead(requests.length === 1 ? 200 : 429, {
      "content-type": "text/event-stream",
      "retry-after": "8",
      "x-codex-turn-state": "turn",
      "set-cookie": "private",
      "x-api-key": "private",
    });
    res.write("data: hello\n\n");
    res.end("data: world\n\n");
  });
  t.after(() => {
    upstream.close();
    upstream.closeAllConnections();
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  const address = upstream.address();
  assert.ok(address && typeof address !== "string");
  const url = "http://127.0.0.1:" + address.port;
  const calls: unknown[] = [];
  const harness = setup(t, url, {
    plugins: {
      callRpc: ({ pluginId, method, input }) => {
        calls.push({ pluginId, method, input });
        const path = calls.length === 1 ? "/hub/v1/" : "/hub";
        return { kind: "routed", baseUrl: url + path, token: "hub-" + calls.length };
      },
    },
  });
  const grant = await enabled(harness);
  for (const [i, route] of [routes.codex, routes.claude].entries()) {
    const body = JSON.stringify({ stream: true, model: "fixture" });
    const reply = await harness.behavior.fetchHttp("POST", route.path, {
      experimental_caller: i === 0 ? machine : owner,
      headers: {
        ...grant,
        authorization: "Bearer host",
        "x-api-key": "child",
        cookie: "session=host",
        "anthropic-version": "2023-06-01",
        "session-id": "affinity",
      },
      body,
    });
    assert.equal(reply.status, i === 0 ? 200 : 429);
    assert.equal(await reply.text(), "data: hello\n\ndata: world\n\n");
    assert.equal(reply.headers.get("retry-after"), "8");
    assert.equal(reply.headers.get("x-codex-turn-state"), "turn");
    assert.equal(reply.headers.get("set-cookie"), null);
    assert.equal(reply.headers.get("x-api-key"), null);
    assert.deepEqual(calls[i], {
      pluginId: "account-pool",
      method: "account-pool.v1.route",
      input: { api: route.api },
    });
    const request = requests[i];
    assert.ok(request);
    assert.equal(request.path, "/hub" + route.path);
    assert.equal(request.body, body);
    assert.equal(request.headers.authorization, "Bearer hub-" + (i + 1));
    assert.equal(request.headers["session-id"], "affinity");
    assert.equal(request.headers["anthropic-version"], "2023-06-01");
    for (const name of ["cookie", "x-api-key", ticketHeader, threadHeader])
      assert.equal(request.headers[name], undefined);
  }
});
