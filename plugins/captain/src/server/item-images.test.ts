// These tests start after Review verification. rounds.test.ts exercises the CLI gate.
vi.mock(import("./rounds.ts"), async (original) => ({
  ...(await original()),
  verifyRound: async () => ({ classified: undefined, commit: async () => {} }),
}));
import { existsSync } from "node:fs";
import { rm, writeFile } from "node:fs/promises";
import { expect, test, vi } from "vitest";
import { imageCount } from "../contract/item-images.ts";
import type { AskItem, NoteItem } from "../contract/queue.ts";
import { crewTag } from "../contract/rpc.ts";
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
import { shipReason } from "./ship-data.ts";

const KEY = "BBPLUGINS-1";
const HEAD = "a".repeat(40);
const DAY = 86_400_000;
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
    fetch: (address: string) =>
      host.currentHarness().behavior.fetchHttp("GET", address.replace(/^.*\/http/u, "")),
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
const addressesIn = (text: string) =>
  [...text.matchAll(/!\[[^\]]*\]\((\/api\/v1\/plugins\/captain\/http\/image\?[^)]+)\)/gu)].map(
    (match) => match[1]!,
  );

test.each([
  ["a question", "asks", (text: string) => [...ASK, "--detail", text]],
  [
    "a note",
    "notes",
    (text: string) => ["post", "It is done", "--kind", "result", "--detail", text],
  ],
] as const)("%s keeps its images where its writer put them", async (_, method, command) => {
  const s = await session();
  const text =
    "First words.\n\n![The new row](/shots/after.png)\n\nMore words.\n\n![Before](/shots/before.png) ![After](/shots/after.png)\n\nLast.";
  expectCliOk(await s.as(command(text)));
  const { detail } = (await s.items<{ detail: string }>(method))[0]!;
  expect(detail.replace(/\(\/api[^)]*\)/gu, "()")).toBe(
    "First words.\n\n![The new row]()\n\nMore words.\n\n![Before]() ![After]()\n\nLast.",
  );
  expect(imageCount(detail, s.captainId)).toBe(3);
  // The images outlive the files they came from, and a restart.
  s.disk.clear();
  await s.host.reload();
  const [after, before] = addressesIn(detail);
  const response = await s.fetch(after!);
  expect(response.status).toBe(200);
  expect(response.headers.get("Content-Type")).toBe("image/png");
  expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
  expect(Buffer.from(await response.arrayBuffer())).toEqual(png());
  expect(before).toMatch(/&w=390&h=844$/u);
});

test("a question names its images in the task's comment, which cannot show them", async () => {
  const s = await session();
  expectCliOk(await s.as([...ASK, "--detail", "Pick.\n\n![Both looks](/shots/after.png)"]));
  const body = s.host.tasks.comments.at(-1)!.body;
  expect(body).toContain("[image: Both looks]");
  expect(body).not.toContain("captain-image");
});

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

test.each([
  ["a missing file", "![x](/shots/gone.png)", "/shots/gone.png"],
  ["a file that is no image", "![x](/shots/fake.png)", "/shots/fake.png is not a PNG"],
  ["a file over 10 MiB", "![x](/shots/huge.png)", "/shots/huge.png is over 10485760 bytes"],
  ["a remote address", "![x](https://evil.example/a.png)", "https://evil.example/a.png"],
  ["an address without a scheme", "![x](//evil.example/a.png)", "//evil.example/a.png"],
  ["a plugin's route", "![x](/api/v1/plugins/other/http/a)", "/api/v1/plugins/other/http/a"],
  ["another Captain's image", `![x](captain-image:${"b".repeat(64)}-1x1)`, "captain-image"],
  ["a reference", "![x][shot]\n\n[shot]: https://evil.example/a.png", "![x][shot]"],
  ["an HTML image", 'See <img src="/shots/after.png">', "<img src="],
])("%s is refused by name before anything is posted", async (_, image, named) => {
  const s = await session();
  s.disk.set("/shots/fake.png", Buffer.from("<html>not an image at all, only its name</html>"));
  s.disk.set("/shots/huge.png", Buffer.concat([png(), Buffer.alloc(10 * 1024 * 1024)]));
  const text = `Fine: ![ok](/shots/after.png)\n\n${image}`;
  const comments = s.host.tasks.comments.length;
  expect(expectCliRefused(await s.as([...ASK, "--detail", text]), "").stderr).toContain(named);
  const post = ["post", "Done", "--kind", "result", "--detail", text];
  expect(expectCliRefused(await s.as(post), "").stderr).toContain(named);
  expect(await s.items("asks")).toEqual([]);
  expect(await s.items("notes")).toEqual([]);
  expect(s.host.tasks.comments).toHaveLength(comments);
  expect(s.rows()).toEqual([]);
});

test("an image shown as code is text, and the text may be placed again as printed", async () => {
  const s = await session();
  const code = "Write `![x](/nowhere.png)`:\n\n```md\n![y](/nowhere.png)\n```\n\n";
  expectCliOk(await s.as([...ASK, "--detail", `${code}![Shot](/shots/after.png)`]));
  const { detail } = await s.ask();
  expect(detail).toContain(code);
  s.disk.clear();
  const stored = s.host.server.store.ask("a1")!.detail;
  expectCliOk(await s.as(["post", "Same", "--kind", "result", "--detail", stored]));
  expect((await s.note()).detail).toBe(detail);
});

test("an image is served to its own Captain alone, and only while its bytes are whole", async () => {
  const s = await session();
  expectCliOk(await s.as([...ASK, "--detail", "![Shot](/shots/after.png)"]));
  const [address] = addressesIn((await s.ask()).detail);
  const id = new URLSearchParams(address!.split("?")[1]).get("id")!;
  const other = await newCaptain(s.host, ["--name", "Other", "--repo", "bb-plugins"]);
  const status = async (query: Record<string, string>) =>
    (await s.fetch("/image?" + new URLSearchParams(query))).status;
  expect(await status({ captainId: s.captainId, id })).toBe(200);
  expect(await status({ captainId: other, id })).toBe(404);
  expect(await status({ id })).toBe(404);
  expect(await status({ captainId: s.captainId, id: "../evidence" })).toBe(404);
  await writeFile(s.file(id), "damaged");
  expect(await status({ captainId: s.captainId, id })).toBe(404);
  // Running the command again repairs it.
  expectCliOk(await s.as([...ASK, "--detail", "![Shot](/shots/after.png)"]));
  expect(await status({ captainId: s.captainId, id })).toBe(200);
});

test("an image that did not load is saved, logged and shown once until it loads", async () => {
  const s = await session();
  expectCliOk(
    await s.as([...ASK, "--detail", "![a](/shots/after.png)\n\n![b](/shots/before.png)"]),
  );
  const [a, b] = s.rows().map(({ id }) => id) as [string, string];
  const changes = () => s.invalidations().filter((tag) => tag === crewTag(s.captainId)).length;
  const start = changes();
  await s.result(a, null);
  expect(changes()).toBe(start);
  await s.result(a, "HTTP 410");
  await s.result(a, "HTTP 410");
  expect(changes()).toBe(start + 1);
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
    { title: "An image did not load", detail: expect.stringContaining("Which look?") },
    { detail: expect.stringContaining("damaged on disk") },
  ]);
  await s.result(a, null);
  expect(await s.health()).toHaveLength(1);
  await s.rpc("dismiss", { captainId: s.captainId, key: `health:image:${b}` });
  expect(await s.health()).toEqual([]);
  await expect(
    s.rpc("dismiss", { captainId: s.captainId, key: `health:image:${a}` }),
  ).rejects.toThrow(/not on this Captain/u);
});

test("a failed image stops counting once no open item shows it", async () => {
  const s = await session();
  expectCliOk(await s.as([...ASK, "--detail", "![a](/shots/after.png)"]));
  await s.result(s.rows()[0]!.id, "decode failed");
  expect(await s.health()).toHaveLength(1);
  await s.rpc("dismiss", { captainId: s.captainId, key: "ask:a1" });
  expect(await s.health()).toEqual([]);
});

test.each([
  ["a million digits", "HTTP " + "9".repeat(1_000_000)],
  ["a negative status", "HTTP -5"],
  ["99", "HTTP 99"],
  ["600", "HTTP 600"],
  ["a leading zero", "HTTP 0502"],
  ["a trailing newline", "HTTP 502\n"],
  // Something in front of bb answered, or its plugin was restarting.
  ["a sign-in", "HTTP 401"],
  ["a call cut off", "HTTP 500"],
  ["a proxy's 502", "HTTP 502"],
  ["a restart's 503", "HTTP 503"],
  ["a proxy's own code", "HTTP 530"],
  ["text after a known reason", "decode failed: https://scott.example/?token=x"],
  ["nothing", ""],
])("an unknown failure reason is neither saved nor logged: %s", async (_, reason) => {
  const s = await session();
  expectCliOk(await s.as([...ASK, "--detail", "![a](/shots/after.png)"]));
  const { id } = s.rows()[0]!;
  await expect(s.result(id, reason)).rejects.toThrow(/validation/u);
  await expect(s.result("c".repeat(64), "HTTP 404")).rejects.toThrow("No such image");
  await expect(s.result(id, "HTTP 404", PLUGIN_CALLER)).rejects.toThrow("Only the user");
  expect(s.rows()).toEqual([{ id, error: null }]);
  expect(s.logged()).toEqual([]);
});

test("images no open item shows are dropped after 30 days", async () => {
  const s = await session();
  const post = (text: string, image: string) =>
    s.as(["post", text, "--kind", "result", "--detail", `![x](${image})`]);
  expectCliOk(await post("Open", "/shots/after.png"));
  expectCliOk(await s.as([...ASK, "--detail", "![x](/shots/before.png)"]));
  const [open, closed] = s.rows().map(({ id }) => id) as [string, string];
  await s.rpc("dismiss", { captainId: s.captainId, key: "ask:a1" });
  s.host.bb.storage
    .database()
    .prepare("UPDATE item_images SET stored_at = stored_at - ?")
    .run(31 * DAY);
  s.disk.set("/shots/new.png", png(10, 10));
  expectCliOk(await post("New", "/shots/new.png"));
  expect(s.rows().map(({ id }) => id)).toContain(open);
  expect(s.rows().map(({ id }) => id)).not.toContain(closed);
  expect(existsSync(s.file(open))).toBe(true);
  expect(existsSync(s.file(closed))).toBe(false);
});

test("a ship question shows the reason and its image, and none of Captain's own sentences", async () => {
  const s = await session();
  const { host } = s;
  writeDrive(host, s.captainId, "repos/BBPLUGINS.md", "Repo: get-bb/bb-plugins\n");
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
});

test.each([
  ["no reason", "", ""],
  ["a reason", " The change is small.", "The change is small."],
])("a ship question stored by an earlier build with %s reads the same", (_, stored, shown) => {
  const consequence = " Ship lets the Captain ship it at that head. Hold keeps it open.";
  for (const path of ["Ships PR #42 into main.", "Ships directly to release/1.2, no PR."])
    expect(shipReason(`Review passed at ${HEAD}. ${path}${stored}${consequence}`)).toBe(shown);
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
  ["a PNG cut before its size", png().subarray(0, 18), null],
  ["a PNG of no width", png(0, 10), null],
])("reads the size of %s", (_, bytes, size) => {
  const info = imageInfo(bytes);
  expect(info && [info.width, info.height]).toEqual(size);
});
