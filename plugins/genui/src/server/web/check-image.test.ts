import { afterEach, expect, it, vi } from "vite-plus/test";
import { createWebLookups } from "../../../test/server";
import { safeGet } from "./net";

vi.mock("./net", async (original) => ({
  ...(await original<typeof import("./net")>()),
  safeGet: vi.fn(),
}));
afterEach(() => void vi.clearAllMocks());

const PNG = Buffer.from("89504e470d0a1a0a0000", "hex");

function lookups(webLookups: boolean) {
  return createWebLookups({
    log: { warn: () => {} },
    settings: { define: () => ({ get: async () => ({ webLookups }), onChange: () => {} }) },
    storage: {
      database: () => {
        throw new Error("no cache here");
      },
    },
  } as unknown as Parameters<typeof createWebLookups>[0]);
}

function answer(contentType: string, body: Buffer) {
  vi.mocked(safeGet).mockResolvedValue({
    ok: true,
    notModified: false,
    headers: { "content-type": contentType },
    body,
    url: "",
  } as never);
}

it("says an image loads without handing its bytes back", async () => {
  answer("image/png", PNG);
  expect(await lookups(true).checkImage("https://example.com/a.png")).toEqual({ ok: true });
});

it("says why a link is no image", async () => {
  answer("text/html", Buffer.from("<html>"));
  expect(await lookups(true).checkImage("https://example.com/page")).toMatchObject({
    ok: false,
    error: expect.stringContaining("not a png"),
  });
  vi.mocked(safeGet).mockResolvedValue({ ok: false, error: "the server answered 404" });
  expect(await lookups(true).checkImage("https://example.com/gone.png")).toMatchObject({
    ok: false,
    error: "the server answered 404",
  });
});

it("fetches nothing with web lookups off, and says that is why", async () => {
  expect(await lookups(false).checkImage("https://example.com/a.png")).toMatchObject({
    ok: false,
    off: true,
  });
  expect(safeGet).not.toHaveBeenCalled();
});
