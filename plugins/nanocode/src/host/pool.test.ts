import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type IncomingHttpHeaders } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { onTestFinished, test } from "vite-plus/test";
import { text } from "node:stream/consumers";
import { once } from "node:events";
import { poolPath, poolUrlEnv, poolTicketEnv, threadHeader, ticketHeader } from "../shared/pool.ts";
import { toolRelay } from "./mcp.ts";
import { poolClient } from "./pool.ts";

const threadId = "thr_test";
function turn(base: string, model = "gpt-future", accountPool = true) {
  return {
    threadId,
    options: {
      permissionMode: "full" as const,
      permissionScope: "full" as const,
      approvalReviewer: null,
      permissionEscalation: null,
      providerOptions: { accountPool },
      envVars: { [poolUrlEnv]: base, [poolTicketEnv]: "test-grant" },
    },
    model,
    env: {
      OPENAI_API_KEY: "local-only",
      ANTHROPIC_BASE_URL: "https://example.invalid",
      CLAUDE_CODE_USE_VERTEX: "1",
    } as NodeJS.ProcessEnv,
    signal: new AbortController().signal,
  };
}

test("Gemini and opt-out use native settings. Pooled turns only accept BB's local proxy", () => {
  for (const input of [turn("", "gemini-4-neon"), turn("", "gpt-6-luna", false)]) {
    const before = { ...input.env };
    assert.equal(poolClient(input), undefined);
    assert.deepEqual(input.env, before);
  }
  for (const base of [
    "bad",
    "http://localhost:38886/wrong",
    "https://example.invalid" + poolPath,
    "http://localhost" + poolPath + "?arg=1",
  ]) {
    assert.throws(() => poolClient(turn(base)), /Missing the BB Account Pooler route/);
  }
});

async function relay(base: string) {
  const home = mkdtempSync(join(tmpdir(), "nanocode-"));
  onTestFinished(() => rmSync(home, { recursive: true, force: true }));
  const input = turn(base + poolPath);
  const stop = new AbortController();
  const client = poolClient({ ...input, signal: stop.signal });
  assert.ok(client);
  const close = await toolRelay(() => {}).prepare(
    { threadId, home, providerThreadId: "session", tools: new Map(), servers: [] },
    home,
    home,
    {},
    client,
  );
  onTestFinished(close);
  const env = input.env;
  assert.equal(env.CLAUDE_CODE_USE_VERTEX, undefined);
  assert.equal(env.ANTHROPIC_BASE_URL, undefined);
  assert.equal(env.OPENAI_API_KEY, undefined);
  const url = env.NANOCODE_OPENAI_BASE_URL;
  const key = env.NANOCODE_OPENAI_API_KEY;
  assert.ok(url && key);
  assert.equal(env.NANOCODE_ANTHROPIC_BASE_URL, url);
  assert.equal(env.NANOCODE_ANTHROPIC_API_KEY, key);
  assert.notEqual(key, "test-grant");
  return { url, key, stop };
}

test("the local listener authenticates both families and sends only model data and the thread grant to BB", async () => {
  const requests: { path?: string; headers: IncomingHttpHeaders; body: string }[] = [];
  const closed = new AbortController();
  const disconnected = once(closed.signal, "abort", { signal: AbortSignal.timeout(5000) });
  const upstream = createServer(async (req, res) => {
    const body = await text(req);
    requests.push({ path: req.url, headers: req.headers, body });
    res.writeHead(200, { "content-type": "text/event-stream", "set-cookie": "server-only" });
    res.write("data: part\n\n");
    if (body === "slow") res.once("close", () => closed.abort());
    else res.end("data: done\n\n");
  });
  onTestFinished(() => {
    upstream.close();
    upstream.closeAllConnections();
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  const address = upstream.address();
  assert.ok(address && typeof address !== "string");
  const base = "http://127.0.0.1:" + address.port;
  const { url, key, stop } = await relay(base);
  const other = await relay(base);
  assert.notEqual(key, other.key);
  const codex = { authorization: "Bearer " + key };
  assert.equal((await fetch(url + "/models")).status, 403);
  assert.equal((await fetch(other.url + "/models", { headers: codex })).status, 403);
  assert.equal(
    (await fetch(url + "/models", { headers: { ...codex, origin: "http://localhost" } })).status,
    403,
  );
  assert.equal((await fetch(url + "/anything", { headers: codex })).status, 404);
  assert.equal((await fetch(url + "/messages", { method: "POST", headers: codex })).status, 403);
  const catalog = await fetch(url + "/models", { headers: codex });
  assert.match(await catalog.text(), /gpt-future/);
  assert.equal(requests.length, 0);
  for (const endpoint of ["responses", "messages"]) {
    const credentials = endpoint === "responses" ? codex : { "x-api-key": key };
    const reply = await fetch(url + "/" + endpoint, {
      method: "POST",
      body: endpoint,
      headers: {
        "content-type": "application/json",
        ...credentials,
        cookie: "private",
        "thread-id": "affinity",
      },
    });
    assert.equal(reply.headers.get("set-cookie"), null);
    assert.equal(await reply.text(), "data: part\n\ndata: done\n\n");
    const request = requests.at(-1);
    assert.ok(request);
    assert.equal(request.path, poolPath + "/v1/" + endpoint);
    assert.equal(request.body, endpoint);
    assert.equal(request.headers[ticketHeader], "test-grant");
    assert.equal(request.headers[threadHeader], threadId);
    assert.equal(request.headers["thread-id"], "affinity");
    for (const name of ["authorization", "cookie", "x-api-key"])
      assert.equal(request.headers[name], undefined);
  }
  const pending = await fetch(url + "/responses", { method: "POST", body: "slow", headers: codex });
  const reader = pending.body?.getReader();
  assert.ok(reader);
  assert.equal(new TextDecoder().decode((await reader.read()).value), "data: part\n\n");
  stop.abort();
  await assert.rejects(reader.read());
  await disconnected;
});
