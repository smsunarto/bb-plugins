import { writeFile } from "node:fs/promises";
import { expect, test, vi } from "vitest";
import { PREVIEW_FAILED } from "../contract/preview.ts";
import { uuid, v2Session } from "../../test/tasks-v2-fake.ts";

const PNG = Buffer.from("89504e470d0a1a0a", "hex");

/** A native Captain with one report holding three intact images, ids 81 to 83. */
async function reportWithImages() {
  let n = 80;
  const linear = vi.fn((method: string) => ({
    ok: true,
    value: method === "dataUpload" ? "https://uploads.linear.app/test" : { id: uuid(++n) },
  }));
  const s = await v2Session({ linear });
  const { host, captainId } = s;
  host.harness.inspection.sdk.stub("files.read", async ({ path }: { path: string }) => ({
    path,
    sha256: "",
    sizeBytes: PNG.length,
    contentEncoding: "base64",
    content: PNG.toString("base64"),
  }));
  const thread = await s.dispatch("BBP-3");
  const files = ["one", "two", "three"].flatMap((name) => ["--attach", `/${name}.png`]);
  await s.ok(["report", "BBP-3", "--body", "Final: done", ...files], thread);
  const { id: row, token } = host.server.store.reportsOfTask(uuid(3))[0]!;
  const file = (id: number) => ({ captainId, token: token!, id: uuid(id) });
  linear.mockClear();
  const store = () => host.server.store;
  return {
    ...s,
    row,
    linear,
    file,
    store,
    bin: (id: number) =>
      `${host.bb.storage.experimental_directory()}/evidence/${token}/${uuid(id)}.bin`,
    preview: (id: number) => host.callRpc("reportPreview", file(id)),
    fetched: (id: number) =>
      host
        .currentHarness()
        .behavior.fetchHttp("GET", "/evidence?" + new URLSearchParams(file(id)))
        .then((r) => r.status),
    loads: (id: number) => host.callRpc("reportPreviewResult", { ...file(id), loaded: true }),
    fails: (id: number, reason: string) =>
      host.callRpc("reportPreviewResult", { ...file(id), loaded: false, reason }),
    saved: () => JSON.parse(store().reportByToken(captainId, token!)!.evidenceError ?? "{}"),
    logged: () => host.logs().filter((e) => e.message.includes("did not load")),
    needsYou: async () =>
      (
        (await s.rpc("crew", { captainId })) as { items: { key: string; detail: string }[] }
      ).items.filter((item) => item.key.startsWith("health:evidence:")),
  };
}
const key = (id: number) => "preview:" + uuid(id);

test("a failure saves and logs its reason, and the banner says one short thing", async () => {
  const s = await reportWithImages();
  await s.fails(81, "HTTP 502");
  await s.fails(82, "timeout");
  expect(s.saved()).toEqual({
    [key(81)]: "Could not load image: HTTP 502",
    [key(82)]: "Could not load image: timeout",
  });
  expect(s.logged().map((e) => e.message)).toEqual([
    `Report ${s.row} image ${uuid(81)} did not load: HTTP 502`,
    `Report ${s.row} image ${uuid(82)} did not load: timeout`,
  ]);
  expect(JSON.stringify(s.logged())).not.toContain(s.file(81).token);
  expect(await s.needsYou()).toMatchObject([{ detail: PREVIEW_FAILED }]);
});

test("a client that lost its own connection saves nothing", async () => {
  const s = await reportWithImages();
  await s.fails(81, "connection failed");
  expect(s.saved()).toEqual({});
  expect(await s.needsYou()).toEqual([]);
  expect(s.logged()).toHaveLength(1);
});

test("any client loading an image clears only that image's failure", async () => {
  const s = await reportWithImages();
  await s.fails(81, "timeout");
  await s.fails(82, "timeout");
  await s.loads(81);
  expect(Object.keys(s.saved())).toEqual([key(82)]);
  expect(await s.needsYou()).toHaveLength(1);
  await s.loads(82);
  expect(await s.needsYou()).toEqual([]);
});

test("a damaged image stays one saved failure until its file is restored", async () => {
  const s = await reportWithImages();
  await writeFile(s.bin(81), "xxxxxxxx");
  for (let i = 0; i < 3; i++) {
    // Still an image to the banner, which shows Retry rather than a file chip.
    expect(await s.preview(81)).toMatchObject({ kind: "image", size: PNG.length });
    expect(await s.fetched(81)).toBe(404);
    await s.fails(81, "HTTP 404");
  }
  expect(s.saved()).toEqual({ [key(81)]: "Could not load image: damaged on disk" });
  expect(await s.needsYou()).toHaveLength(1);
  expect(s.logged()).toHaveLength(1);
  await writeFile(s.bin(81), PNG);
  await s.preview(81);
  expect(await s.fetched(81)).toBe(200);
  await s.loads(81);
  expect(await s.needsYou()).toEqual([]);
});

test("an app bundle from before failures had reasons can clear one but not save one", async () => {
  const s = await reportWithImages();
  await expect(
    s.host.callRpc("reportPreviewResult", { ...s.file(81), loaded: false }),
  ).rejects.toThrow(/validation/u);
  await expect(s.fails(81, "https://scott.example/?token=x")).rejects.toThrow(/validation/u);
  expect(s.saved()).toEqual({});
  await s.fails(81, "timeout");
  await s.loads(81);
  expect(s.saved()).toEqual({});
});

test("a reload drops stale failures of intact images once, and keeps every other", async () => {
  const s = await reportWithImages();
  const { rm } = await import("node:fs/promises");
  await writeFile(s.bin(82), "xxxxxxxx");
  await rm(s.bin(83));
  await rm(s.bin(83).replace(/bin$/u, "json"));
  for (const id of [81, 82, 83]) s.store().evidenceError(s.row, PREVIEW_FAILED, key(id));
  await s.host.reload();
  expect(Object.keys(s.saved()).sort()).toEqual([key(82), key(83)]);
  expect(await s.needsYou()).toHaveLength(1);
  await s.fails(81, "decode failed");
  await s.host.reload();
  expect(s.saved()).toEqual({
    [key(81)]: "Could not load image: decode failed",
    [key(82)]: PREVIEW_FAILED,
    [key(83)]: PREVIEW_FAILED,
  });
  expect(s.linear).not.toHaveBeenCalled();
});

test.each([
  ["a million digits", "HTTP " + "9".repeat(1_000_000)],
  ["a negative status", "HTTP -5"],
  ["99", "HTTP 99"],
  ["600", "HTTP 600"],
  ["a leading zero", "HTTP 0502"],
  ["a trailing space", "HTTP 502 "],
  ["a trailing newline", "HTTP 502\n"],
  ["an exponent", "HTTP 5e2"],
  ["text after a known reason", "timeout: https://scott.example/?token=x"],
  ["nothing", ""],
])("an unknown failure reason is neither saved nor logged: %s", async (_, reason) => {
  const s = await reportWithImages();
  await expect(s.fails(81, reason)).rejects.toThrow(/validation/u);
  expect(s.saved()).toEqual({});
  expect(s.logged()).toEqual([]);
  await s.fails(81, "HTTP 100");
  await s.fails(82, "HTTP 599");
  expect(Object.values(s.saved())).toEqual([
    "Could not load image: HTTP 100",
    "Could not load image: HTTP 599",
  ]);
});
