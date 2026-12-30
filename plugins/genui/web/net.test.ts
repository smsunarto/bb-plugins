import { createServer, request as httpRequest, type RequestListener } from "node:http";
import type { AddressInfo } from "node:net";
import { brotliCompressSync, gzipSync } from "node:zlib";
import { expect, it, onTestFinished, vi } from "vite-plus/test";
import { safeGet } from "./net";

/** Where the requests go: a server on this machine, which safeGet itself refuses to reach. */
let port = 0;
vi.mock("node:https", async (original) => ({
  ...(await original<typeof import("node:https")>()),
  request: (url: URL, { headers }: { headers: Record<string, string> }, onResponse: never) =>
    httpRequest({ port, path: url.pathname, headers }, onResponse),
}));

const JSON_REQUEST = {
  accept: "application/json",
  maxBytes: 100_000,
  timeoutMs: 5_000,
  compress: true,
};
const BODY = JSON.stringify({
  places: Array.from({ length: 500 }, (_, index) => `Place ${index}`),
});

async function serve(answer: RequestListener): Promise<void> {
  const server = createServer(answer);
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  onTestFinished(() => void server.close());
  port = (server.address() as AddressInfo).port;
}

it.each([
  ["gzip", gzipSync],
  ["br", brotliCompressSync],
])("asks for a compressed answer and reads it whole: %s", async (encoding, compress) => {
  let asked: string | undefined;
  await serve((req, res) => {
    asked = req.headers["accept-encoding"] as string;
    // The connection closes with the answer, before the body is decompressed.
    res.writeHead(200, { "content-encoding": encoding, connection: "close" }).end(compress(BODY));
  });
  const answer = await safeGet("https://example.com/places", JSON_REQUEST);
  expect(answer.ok && answer.body.toString()).toBe(BODY);
  expect(asked).toBe("gzip, br");
});

it("asks for images as they are", async () => {
  let asked: string | undefined;
  await serve((req, res) => {
    asked = req.headers["accept-encoding"] as string;
    res.end("image");
  });
  await safeGet("https://example.com/a.png", { ...JSON_REQUEST, compress: false });
  expect(asked).toBe("identity");
});

it("fails an answer that unpacks past the size limit, is damaged, or is cut off", async () => {
  await serve((req, res) => {
    if (req.url === "/bomb")
      res.writeHead(200, { "content-encoding": "gzip" }).end(gzipSync(Buffer.alloc(1_000_000)));
    else if (req.url === "/damaged")
      res.writeHead(200, { "content-encoding": "gzip" }).end("not gzip");
    else {
      res.writeHead(200, { "content-length": "1000" }).write("half");
      setTimeout(() => res.destroy(), 20);
    }
  });
  for (const path of ["bomb", "damaged", "cut"]) {
    expect((await safeGet(`https://example.com/${path}`, JSON_REQUEST)).ok, path).toBe(false);
  }
});
