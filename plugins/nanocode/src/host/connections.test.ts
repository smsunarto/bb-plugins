import assert from "node:assert/strict";
import { createServer, type ServerResponse } from "node:http";
import { text } from "node:stream/consumers";
import { setTimeout as wait } from "node:timers/promises";
import { onTestFinished, test } from "vite-plus/test";
import { connections } from "./connections.ts";

const limits = { first: 100, late: 20 };
type Reply = (
  res: ServerResponse,
  request: { method: string; params: { cursor?: string } },
) => unknown;

const json = (res: ServerResponse, result: object) =>
  res
    .writeHead(200, { "content-type": "application/json" })
    .end(JSON.stringify({ jsonrpc: "2.0", id: 1, result }));
const listing = (...names: string[]) => ({ tools: names.map((name) => ({ name })) });

async function gateway(first: Reply) {
  const state = { reply: first, requests: 0 };
  const server = createServer(async (req, res) => {
    state.requests += 1;
    state.reply(res, JSON.parse(await text(req)));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const url = `http://127.0.0.1:${address.port}/mcp`;
  const client = connections({ type: "http", name: "bb", url, headers: {} }, limits);
  onTestFinished(() => {
    client.close();
    server.close();
    server.closeAllConnections();
  });
  const names = async () => (await client.list({})).map(({ name }) => name);
  return { state, client, names };
}

// What the gateway does while one connection hangs: a stream opens at once and
// the healthy connections' tools follow when it gives up on the other.
const slowly =
  (ms: number, result: object): Reply =>
  async (res) => {
    res.writeHead(200, { "content-type": "text/event-stream" }).write(": waiting\n\n");
    await wait(ms);
    const message = JSON.stringify({ jsonrpc: "2.0", id: 1, result }, null, 1);
    res.end(`event: message\n${message.replace(/^/gm, "data: ")}\n\n`);
  };

test("a list that arrives late is served to the next search, without a second request meanwhile", async () => {
  const { state, client, names } = await gateway(slowly(400, listing("paint__mix")));
  const started = performance.now();
  assert.deepEqual(await names(), []);
  assert.deepEqual(await names(), []);
  assert.ok(performance.now() - started < 300);
  assert.equal(state.requests, 1);
  await wait(500);
  assert.deepEqual(await names(), ["paint__mix"]);
  // Calls go to the gateway whatever the list's state.
  state.reply = (res) => json(res, { content: [] });
  const called = await client.call({}, { name: "paint__mix" }, new AbortController().signal);
  assert.deepEqual(called, { result: { content: [] } });
});

test("a list is replaced whole: every page, an empty list, and never half of one", async () => {
  const { state, names } = await gateway((res, { params }) =>
    json(res, params.cursor ? listing("b") : { ...listing("a"), nextCursor: "2" }),
  );
  assert.deepEqual(await names(), ["a", "b"]);
  state.reply = (res, { params }) =>
    params.cursor ? res.writeHead(502).end("{}") : json(res, { ...listing("c"), nextCursor: "2" });
  assert.deepEqual(await names(), ["a", "b"]);
  state.reply = (res) => json(res, listing());
  assert.deepEqual(await names(), []);
});

test("a failed list or call says so, and the call is not sent again", async () => {
  const { state, client, names } = await gateway((res) => res.writeHead(401).end());
  await assert.rejects(names(), /HTTP 401/);
  state.reply = (res) => res.destroy();
  await assert.rejects(client.call({}, { name: "a" }, new AbortController().signal));
  assert.equal(state.requests, 2);
});

test("closing the thread ends a list the gateway still owes", async () => {
  const { client, names } = await gateway(() => {});
  assert.deepEqual(await names(), []);
  const pending = names();
  client.close();
  await assert.rejects(pending, /abort/i);
});
