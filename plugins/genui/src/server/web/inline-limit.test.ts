import { it, expect, vi, afterEach } from "vite-plus/test";
import { WebCache } from "./cache";
import { createWebLookups } from "../../../test/server";
vi.mock("./net", async (original) => ({
  ...(await original<typeof import("./net")>()),
  safeGet: async (_: string, { maxBytes }: { maxBytes: number }) => {
    const body = Buffer.alloc(6 * 1024 * 1024);
    body.set([255, 216, 255]);
    return body.length > maxBytes
      ? { ok: false, error: "too large" }
      : { ok: true, body, headers: { "content-type": "image/jpeg" } };
  },
}));
afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
});
it.each(["upload.wikimedia.org", "example.com"])("inline 6 MiB %s", async (host) => {
  vi.spyOn(WebCache.prototype, "get").mockReturnValue(null);
  vi.spyOn(WebCache.prototype, "put").mockImplementation(() => {});
  const api = createWebLookups({
    settings: { define: () => ({ get: async () => ({ webLookups: true }), onChange: () => {} }) },
  } as unknown as Parameters<typeof createWebLookups>[0]);
  const url = "https://" + host + "/wikipedia/commons/6/65/Tower.jpg";
  const [inline, viewer] = await Promise.all([api.image(url), api.image(url, "viewer-original")]);
  expect(inline.ok).toBe(false);
  expect(viewer.ok).toBe(host === "upload.wikimedia.org");
  if (viewer.ok) {
    expect(WebCache.prototype.put).toHaveBeenCalledWith(
      "img:" + url,
      expect.any(Buffer),
      expect.any(String),
      expect.any(Number),
    );
    vi.mocked(WebCache.prototype.get).mockReturnValue({
      expired: false,
      body: Buffer.alloc(6 * 1024 * 1024),
      meta: JSON.stringify({ mime: "image/jpeg" }),
    });
    expect((await api.image(url)).ok).toBe(false);
    expect(WebCache.prototype.get).toHaveBeenLastCalledWith("img:" + url);
  }
});
