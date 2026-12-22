import { readFile, rm, writeFile } from "node:fs/promises";
import { expect, test, vi } from "vitest";
import { noteItemSchema, type AskItem, type NoteItem } from "../contract/queue.ts";
import { z } from "zod";
import { evidenceFiles } from "./report-files.ts";
import { PREVIEW_FAILED, PREVIEW_LIMIT } from "../contract/preview.ts";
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
  await s.fails(81, "HTTP 410");
  await s.fails(82, "decode failed");
  expect(s.saved()).toEqual({
    [key(81)]: "Could not load image: HTTP 410",
    [key(82)]: "Could not load image: decode failed",
  });
  expect(s.logged().map((e) => e.message)).toEqual([
    `Report ${s.row} image ${uuid(81)} did not load: HTTP 410`,
    `Report ${s.row} image ${uuid(82)} did not load: decode failed`,
  ]);
  expect(JSON.stringify(s.logged())).not.toContain(s.file(81).token);
  expect(await s.needsYou()).toMatchObject([{ detail: PREVIEW_FAILED }]);
});

test.each<[string, { id?: string; token?: string }]>([
  ["unsafe, though the report declares it", { id: "../../secrets?token=x" }],
  ["not one of the report's files", { id: uuid(99) }],
  ["of another report", { token: "not-this-report" }],
])("a file that is %s is neither logged nor saved", async (_, extra) => {
  const s = await reportWithImages();
  if (extra.id !== uuid(99) && extra.id)
    s.host.bb.storage
      .database()
      .prepare("UPDATE crew_reports SET declared=? WHERE lookup_token=?")
      .run(JSON.stringify([extra.id]), s.file(81).token);
  await expect(
    s.host.callRpc("reportPreviewResult", {
      ...s.file(81),
      loaded: false,
      reason: "HTTP 404",
      ...extra,
    }),
  ).rejects.toThrow("Attachment not in this report");
  expect(s.saved()).toEqual({});
  expect(s.logged()).toEqual([]);
});

test("any client loading an image clears only that image's failure", async () => {
  const s = await reportWithImages();
  await s.fails(81, "HTTP 404");
  await s.fails(82, "HTTP 404");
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
  await s.fails(81, "HTTP 404");
  await s.loads(81);
  expect(s.saved()).toEqual({});
});

test("only files that never show as images are named before their preview", async () => {
  const s = await reportWithImages();
  const json = (id: number) => s.bin(id).replace(/bin$/u, "json");
  const describe = async (id: number, change: object) =>
    writeFile(
      json(id),
      JSON.stringify({ ...JSON.parse(await readFile(json(id), "utf8")), ...change }),
    );
  const deps = { ...s.host.server, bb: s.host.bb } as unknown as Parameters<
    typeof evidenceFiles
  >[0];
  const chips = async () =>
    (await evidenceFiles(deps, s.captainId, [81, 82, 83].map(s.file))).evidenceChips;
  // A damaged image still shows as an image, with Retry.
  await writeFile(s.bin(81), "xxxxxxxx");
  expect(await chips()).toEqual([null, null, null]);
  await describe(81, { fileName: "log.json" });
  await describe(82, { size: PREVIEW_LIMIT + 1 });
  await rm(json(83));
  expect(await chips()).toEqual([
    { fileName: "log.json", mime: "application/json", size: PNG.length },
    { fileName: "two.png", mime: "image/png", size: PREVIEW_LIMIT + 1 },
    { fileName: "three.png", mime: "image/png", size: null },
  ]);
  expect(await evidenceFiles(deps, s.captainId, undefined)).toEqual({});
});

test("a reload drops stale failures of intact images once, and keeps every other", async () => {
  const s = await reportWithImages();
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
  // Something in front of bb answered, or its plugin was restarting.
  ["a sign-in", "HTTP 401"],
  ["a call cut off", "HTTP 500"],
  ["a proxy's 502", "HTTP 502"],
  ["a restart's 503", "HTTP 503"],
  ["a proxy's 504", "HTTP 504"],
  ["a proxy's own code", "HTTP 530"],
  ["text after a known reason", "decode failed: https://scott.example/?token=x"],
  ["nothing", ""],
])("an unknown failure reason is neither saved nor logged: %s", async (_, reason) => {
  const s = await reportWithImages();
  await expect(s.fails(81, reason)).rejects.toThrow(/validation/u);
  expect(s.saved()).toEqual({});
  expect(s.logged()).toEqual([]);
  await s.fails(81, "HTTP 100");
  await s.fails(82, "HTTP 499");
  expect(Object.values(s.saved())).toEqual([
    "Could not load image: HTTP 100",
    "Could not load image: HTTP 499",
  ]);
});

test("a page still running the bundle from before BBP-157 can ask for its file chips", async () => {
  const s = await reportWithImages();
  const { captainId } = s;
  await rm(s.bin(82).replace(/bin$/u, "json"));
  await s.ok(["post", "BBP-3 is done", "--kind", "result", "--task", "BBP-3"]);
  const { items } = (await s.rpc("notes", { captainId })) as { items: NoteItem[] };
  const { evidence, evidenceChips } = items[0]!;
  expect(evidenceChips).toEqual([
    null,
    { fileName: "two.png", mime: "image/png", size: null },
    null,
  ]);
  // That bundle checks this input itself too, so the server cannot relax it from here.
  const input = z.strictObject({ captainId: z.string(), token: z.string(), id: z.string() });
  const kinds = evidence!.map(async (ref) => {
    const sent = input.parse({ captainId, ...ref });
    return ((await s.host.callRpc("reportPreview", sent)) as { kind: string }).kind;
  });
  expect(await Promise.all(kinds)).toEqual(["image", "file", "image"]);
});

test("a file's entry with a field older pages do not know is refused", () => {
  const { shape } = noteItemSchema;
  const entry = { token: "t", id: "one" };
  const chip = { fileName: "one.png", mime: "image/png", size: null };
  expect(shape.evidence.safeParse([entry]).success).toBe(true);
  expect(shape.evidence.safeParse([{ ...entry, chip }]).success).toBe(false);
  expect(shape.evidenceChips.safeParse([chip, null]).success).toBe(true);
  expect(shape.evidenceChips.safeParse([{ ...chip, id: "one" }]).success).toBe(false);
});

test.each([
  ["text that is not JSON", "[oops"],
  ["an empty text", ""],
  ["a list with a number", '[1,"UUID"]'],
  ["an object", '{"a":"UUID"}'],
  ["a bare string", '"UUID"'],
  ["null", "null"],
])("a report whose declared files are %s keeps the other notes and asks", async (_, declared) => {
  const s = await reportWithImages();
  const { captainId } = s;
  const other = await s.dispatch("BBP-4");
  await s.ok(["report", "BBP-4", "--body", "Final: done", "--attach", "/four.png"], other);
  await s.ok(["post", "BBP-3 is done", "--kind", "result", "--task", "BBP-3"]);
  await s.ok(["post", "BBP-4 is done", "--kind", "result", "--task", "BBP-4"]);
  for (const n of [3, 4])
    s.store().openAsk({
      captainId,
      kind: "ship",
      issueId: uuid(n),
      taskKey: "BBP-" + n,
      text: "Ship it?",
      detail: "Ready",
      options: ["Ship"],
      askedAt: Date.now(),
    });
  /** The files each task's note or ask shows. */
  const evidence = async (method: "notes" | "asks") => {
    const { items } = (await s.rpc(method, { captainId })) as { items: (NoteItem | AskItem)[] };
    return Object.fromEntries(
      items.map((item) => [item.task, item.evidence?.map(({ id }) => id) ?? []]),
    );
  };
  const intact = { "BBP-3": [uuid(81), uuid(82), uuid(83)], "BBP-4": [expect.any(String)] };
  expect(await evidence("notes")).toEqual(intact);
  expect(await evidence("asks")).toEqual(intact);
  s.host.bb.storage
    .database()
    .prepare("UPDATE crew_reports SET declared=? WHERE lookup_token=?")
    .run(declared.replace("UUID", uuid(81)), s.file(81).token);
  expect(await evidence("notes")).toEqual({ ...intact, "BBP-3": [] });
  expect(await evidence("asks")).toEqual({ ...intact, "BBP-3": [] });
  await expect(s.preview(81)).rejects.toThrow("Attachment not in this report");
});
