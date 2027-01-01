// These tests start after Review verification. rounds.test.ts exercises the CLI gate.
vi.mock(import("./rounds.ts"), async (original) => ({
  ...(await original()),
  verifyRound: (await import("../../test/verified-round.ts")).verifiedRound,
}));
import { rm } from "node:fs/promises";
import { expect, test, vi } from "vite-plus/test";
import { itemPieces } from "../core/item-images.ts";
import { type AskItem, type NoteItem } from "../core/queue.ts";
import { asksTag, crewTag, notesTag } from "../contract/rpc.ts";
import {
  attachPr,
  captainSession,
  expectCliOk,
  expectCliRefused,
  newCaptain,
  PLUGIN_CALLER,
  png,
  writeDrive,
} from "../../test/test-host.ts";
import { imageInfo } from "./item-images.ts";

const KEY = "BBP-1";
const HEAD = "a".repeat(40);
const ASK = ["ask", "Which look?", "--task", KEY, "--option", "First", "--option", "Second"];

/** A Captain whose machine holds the files in `disk`. */
async function session() {
  const s = await captainSession({ tasks: [{ key: KEY, title: "Render PR images" }] });
  const { host, captainId, rpc } = s;
  const disk = new Map([
    ["/shots/after.png", png()],
    ["/shots/before.png", png(390, 844)],
  ]);
  host.harness.inspection.sdk.stub("files.read", async ({ path }: { path: string }) => {
    const bytes = disk.get(path);
    if (!bytes) throw new Error("ENOENT: no such file");
    const contentEncoding = path.endsWith(".md") ? "utf8" : "base64";
    const content = bytes.toString(contentEncoding);
    return { path, sha256: "", sizeBytes: bytes.length, contentEncoding, content };
  });
  const items = async <T>(method: "asks" | "notes") =>
    (await rpc<{ items: T[] }>(method, { captainId })).items;
  const rows = () =>
    host.bb.storage.database().prepare("SELECT id, error FROM item_images").all() as {
      id: string;
      error: string | null;
    }[];
  return {
    ...s,
    disk,
    rows,
    ask: async () => (await items<AskItem>("asks"))[0]!,
    note: async () => (await items<NoteItem>("notes"))[0]!,
    items,
    fetch: (address: string, init?: RequestInit) =>
      host.currentHarness().behavior.fetchHttp("GET", address.replace(/^.*\/http/u, ""), init),
    file: (id: string) => `${host.bb.storage.experimental_directory()}/images/${id}`,
    result: (id: string, reason: string | null, caller?: typeof PLUGIN_CALLER) =>
      host.callRpc(
        "itemImageResult",
        { captainId, id, ...(reason === null ? { loaded: true } : { loaded: false, reason }) },
        caller,
      ),
    health: async () =>
      (
        await rpc<{ items: { key: string; title: string; detail: string }[] }>("crew", {
          captainId,
        })
      ).items.filter((item) => item.key.startsWith("health:image:")),
    logged: () => host.logs().filter((entry) => entry.message.includes("did not load")),
  };
}
const imageCount = (text: string, captainId: string) =>
  itemPieces(text, captainId).flatMap((piece) => ("images" in piece ? piece.images : [])).length;
const addressesIn = (text: string) =>
  [...text.matchAll(/!\[[^\]]*\]\((\/api\/v1\/plugins\/captain\/http\/image\?[^)]+)\)/gu)].map(
    (match) => match[1]!,
  );

test("a plan keeps its images, and asking again changes nothing", async () => {
  const s = await session();
  const path = writeDrive(s.host, s.captainId, "plan.md", "");
  s.disk.set(path, Buffer.from("# Plan\n\n![Sketch](/shots/after.png)\n"));
  const plan = ["ask", "Approve the plan?", "--kind", "plan", "--task", KEY, "--plan-file", path];
  expectCliOk(await s.as(plan));
  const first = await s.ask();
  expect(imageCount(first.detail, s.captainId)).toBe(1);
  expectCliOk(await s.as(plan));
  expect(await s.items("asks")).toHaveLength(1);
  expect((await s.ask()).detail).toBe(first.detail);
});

test("report show prints the line that places each image, and the line works", async () => {
  const s = await session();
  const crew = await s.dispatch(KEY);
  s.disk.set("/shots/log.txt", Buffer.from("log"));
  const files = ["--attach", "/shots/after.png", "--attach", "/shots/log.txt"];
  expectCliOk(await s.run(["report", KEY, "--body", "Final: done", ...files], crew));
  const { token } = s.host.server.store.reportsOfTask(s.host.tasks.tasks[0]!.id)[0]!;
  const shown = expectCliOk(await s.as(["report", "show", token!])).stdout;
  const lines = shown.match(/^!\[.*$/gmu)!;
  expect(lines).toEqual([expect.stringMatching(/^!\[after\.png\]\(report:[\w-]+\/[\w-]+\)$/u)]);
  expectCliOk(await s.as([...ASK, "--detail", `Look:\n\n${lines[0]}`]));
  const { detail } = await s.ask();
  expect(imageCount(detail, s.captainId)).toBe(1);
  expect((await s.fetch(addressesIn(detail)[0]!)).status).toBe(200);

  // Nothing lists the report's files beside the item.
  const listed = JSON.stringify([await s.items("asks"), await s.items("notes")]);
  expect(listed).not.toMatch(/log\.txt|http\/evidence/u);

  // Another Captain cannot place it.
  const other = await newCaptain(s.host, ["--name", "Other", "--repo", "bb-plugins"]);
  expectCliRefused(
    await s.run(["post", "Theirs", "--kind", "result", "--detail", lines[0]!], other),
    "no file Captain holds from your crew's reports",
  );
});

test("an image shown as code is text, and the text may be placed again as printed", async () => {
  const s = await session();
  const code =
    "Write:\n\n```md\nSee ![x](/nowhere.png)\n![y](/nowhere.png)\n```\n\n- ```\n  ![z](/nowhere.png)\n  ```\n\n";
  expectCliOk(await s.as([...ASK, "--detail", `${code}![Shot](/shots/after.png)`]));
  const { detail } = await s.ask();
  expect(detail).toContain(code);
  s.disk.clear();
  const stored = s.host.server.store.ask("a1")!.detail;
  expectCliOk(await s.as(["post", "Same", "--kind", "result", "--detail", stored]));
  expect((await s.note()).detail).toBe(detail);
});

test("images that did not load are saved and logged, and one card names their item until they load", async () => {
  const s = await session();
  expectCliOk(
    await s.as([...ASK, "--detail", "![a](/shots/after.png)\n\n![b](/shots/before.png)"]),
  );
  const [a, b] = s.rows().map(({ id }) => id) as [string, string];
  const changes = (tag: string) => s.invalidations().filter((t) => t === tag).length;
  const tags = [crewTag(s.captainId), asksTag(s.captainId), notesTag(s.captainId)];
  const start = tags.map(changes);
  await s.result(a, null);
  expect(tags.map(changes)).toEqual(start);
  await s.result(a, "HTTP 410");
  await s.result(a, "HTTP 410");
  expect(tags.map(changes)).toEqual(start.map((count) => count + 1));
  await rm(s.file(b));
  await s.result(b, "HTTP 404");
  expect(Object.fromEntries(s.rows().map(({ id, error }) => [id, error]))).toEqual({
    [a]: "HTTP 410",
    [b]: "damaged on disk",
  });
  expect(s.logged().map(({ message }) => message)).toEqual([
    `Image ${a.slice(0, 12)} did not load: HTTP 410`,
    `Image ${b.slice(0, 12)} did not load: damaged on disk`,
  ]);
  await s.host.reload();
  expect(await s.health()).toMatchObject([
    { title: "2 images did not load", detail: expect.stringContaining("Which look?") },
  ]);
  // Each page learns which image has a failure to clear.
  expect((await s.ask()).detail.match(/&failed=1/gu)).toHaveLength(2);
  await s.result(a, null);
  expect((await s.ask()).detail.match(/&failed=1/gu)).toHaveLength(1);
  const [card] = await s.health();
  expect(card).toMatchObject({
    title: "An image did not load",
    detail: expect.stringContaining("damaged on disk"),
  });
  await s.rpc("dismiss", { captainId: s.captainId, key: card!.key });
  expect(await s.health()).toEqual([]);
  await expect(
    s.rpc("dismiss", { captainId: s.captainId, key: "health:image:a99" }),
  ).rejects.toThrow(/not on this Captain/u);
});

test("a ship question shows the reason and its image, and none of Captain's own sentences", async () => {
  const s = await session();
  const { host } = s;
  writeDrive(host, s.captainId, "repos/BBP.md", "Repo: get-bb/bb-plugins\n");
  attachPr(host, host.tasks.tasks[0]!.id, {
    url: "https://github.com/get-bb/bb-plugins/pull/42",
    number: 42,
    title: "Render PR images",
  });
  const ship = (...reason: string[]) =>
    s.as(["verdict", KEY, "review", "passed", "--head", HEAD, "--ship", ...reason]);
  // Refused before the verdict is recorded.
  expectCliRefused(await ship("--reason", "Bad ![x](/shots/gone.png)"), "/shots/gone.png");
  expect(await s.items("asks")).toEqual([]);
  expect(host.tasks.comments).toEqual([]);

  expectCliOk(await ship("--reason", "Two rounds fixed the row.\n\n![After](/shots/after.png)"));
  const { detail } = await s.ask();
  expect(detail).toMatch(/^Two rounds fixed the row\.\n\n!\[After\]\(\/api[^)]+\)$/u);
  expect((await s.fetch(addressesIn(detail)[0]!)).status).toBe(200);
  const comment = host.tasks.comments.find(({ body }) => body.startsWith("Verdict:"))!.body;
  expect(comment).toContain("[image: After]");
  expect(comment).not.toContain("captain-image");

  const same = "Two rounds fixed the row.\n\n![After](/shots/after.png)";
  expect(expectCliOk(await ship("--reason", same)).stderr).not.toContain("keeps");
  expect(expectCliOk(await ship("--reason", "Other words")).stderr).toContain(
    "a1 keeps the reason it was asked with",
  );
  expect((await s.ask()).detail).toBe(detail);
  // What it says to do works.
  await s.rpc("dismiss", { captainId: s.captainId, key: "ask:a1" });
  expectCliOk(await ship("--reason", "Other words"));
  expect((await s.items<AskItem>("asks")).at(-1)!.detail).toBe("Other words");
});

const header = (hex: string) => Buffer.concat([Buffer.from(hex, "hex"), Buffer.alloc(40)]);
test.each<[string, Buffer, [number, number] | null]>([
  ["PNG", png(640, 360), [640, 360]],
  ["GIF", header("4749463839610a001400"), [10, 20]],
  ["JPEG", header("ffd8ffe00010".padEnd(40, "0") + "ffc20011080168028003"), [640, 360]],
  [
    "lossy WebP",
    header("52494646000000005745425056503820".padEnd(46, "0") + "9d012a80026801"),
    [640, 360],
  ],
  [
    "extended WebP",
    header("52494646000000005745425056503858".padEnd(48, "0") + "7f0200670100"),
    [640, 360],
  ],
  // Bytes that only fill the space before a marker, then a marker with nothing after it.
  ["JPEG with fill bytes", header("ffd8ffffffe000040000ff01ffffc20011080168028003"), [640, 360]],
  // A whole file of 26 bytes.
  [
    "lossless WebP",
    Buffer.from("524946461200000057454250565038 4c050000002f7fc2590000".replace(" ", ""), "hex"),
    [640, 360],
  ],
  ["a PNG cut before its size", png().subarray(0, 18), null],
  ["a JPEG cut inside its header", Buffer.from("ffd8ffc000", "hex"), null],
  ["a PNG of no width", png(0, 10), null],
])("reads the size of %s", (_, bytes, size) => {
  const info = imageInfo(bytes);
  expect(info && [info.width, info.height]).toEqual(size);
});
