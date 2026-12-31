import { safeGet } from "./net";
import { it, expect, vi, afterEach } from "vite-plus/test";
import { WebCache } from "./cache";
import { createWebLookups } from "../../../test/server";
vi.mock("./net", async (original) => ({
  ...(await original<typeof import("./net")>()),
  safeGet: vi.fn(async () => ({ ok: false, error: "offline" })),
}));
afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
});
for (const method of ["search", "photo"] as const)
  it.each([false, true])(method + " offline, legacy=%s", async (legacy) => {
    const photo = {
      url: "https://upload.wikimedia.org/thumb.jpg",
      title: "Lisbon",
      creator: "Alice",
      width: 1280,
      height: 960,
      license: "CC0",
      licenseUrl: null,
      sourceUrl: "https://commons.wikimedia.org/wiki/File:Lisbon.jpg",
      articleUrl: "https://en.wikipedia.org/wiki/Lisbon",
      ...(legacy ? {} : { originalUrl: "https://upload.wikimedia.org/Lisbon.jpg" }),
    };
    vi.spyOn(WebCache.prototype, "get").mockReturnValue({
      expired: false,
      meta: JSON.stringify(method === "search" ? { image: photo } : { photo }),
      body: Buffer.alloc(0),
    });
    const api = createWebLookups({
      settings: { define: () => ({ get: async () => ({ webLookups: true }), onChange: () => {} }) },
    } as unknown as Parameters<typeof createWebLookups>[0]);
    expect(await api[method]("Lisbon")).toMatchObject({
      ok: true,
      [method === "search" ? "image" : "photo"]: { creator: "Alice", url: photo.url },
    });
    expect(safeGet).not.toHaveBeenCalled();
    if (legacy) {
      const original = await api.image(photo.sourceUrl, "viewer-original");
      expect(original).toMatchObject({ ok: false });
      expect(safeGet).toHaveBeenCalledTimes(1);
      expect(new URL(vi.mocked(safeGet).mock.calls[0]![0]).searchParams.get("titles")).toBe(
        "File:Lisbon.jpg",
      );
      const url = "https://upload.wikimedia.org/wikipedia/commons/a/ab/Lisbon.jpg";
      const response = { ok: true as const, status: 200 as const, url, headers: {} };
      vi.mocked(safeGet)
        .mockResolvedValueOnce({
          ...response,
          body: Buffer.from(JSON.stringify({ query: { pages: [{ imageinfo: [{ url }] }] } })),
        })
        .mockResolvedValueOnce({
          ...response,
          headers: { "content-type": "image/jpeg" },
          body: Buffer.from([255, 216, 255, 0]),
        });
      vi.spyOn(WebCache.prototype, "put").mockImplementation(() => {});
      expect(await api.image(photo.sourceUrl, "viewer-original")).toMatchObject({ ok: true });
      expect(vi.mocked(safeGet).mock.calls[2]![0]).toBe(url);
    }
  });
