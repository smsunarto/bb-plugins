import { it, expect, vi, afterEach } from "vite-plus/test";
import { WebCache } from "./cache";
import { createWebLookups } from "../../../test/server";

vi.mock("./net", async (original) => ({
  ...(await original<typeof import("./net")>()),
  safeGet: async () => ({ ok: false, error: "offline" }),
}));
afterEach(() => {
  vi.restoreAllMocks();
});
const original = "https://upload.wikimedia.org/wikipedia/commons/a/ab/Lisbon.jpg";
const page = "https://commons.wikimedia.org/wiki/File:Lisbon.jpg";
const body = Buffer.from([255, 216, 255, 0]);

it.each([
  ["legacy fresh", page, false],
  ["legacy expired", page, true],
  ["direct expired", original, true],
  ["inline already original", original, false],
] as const)("%s offline", async (_, src, expired) => {
  vi.spyOn(WebCache.prototype, "get").mockImplementation((key) => {
    if (key === "metadata:" + page)
      return { expired, meta: JSON.stringify({ originalUrl: original }), body: Buffer.alloc(0) };
    if (key === "img:" + original)
      return { expired, meta: JSON.stringify({ mime: "image/jpeg" }), body };
    return null;
  });
  const api = createWebLookups({
    settings: { define: () => ({ get: async () => ({ webLookups: true }), onChange: () => {} }) },
  } as unknown as Parameters<typeof createWebLookups>[0]);
  expect(await api.image(src, "viewer-original")).toMatchObject({
    ok: true,
    dataUrl: "data:image/jpeg;base64," + body.toString("base64"),
  });
});
