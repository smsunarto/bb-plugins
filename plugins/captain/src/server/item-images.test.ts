// These tests start after Review verification. rounds.test.ts exercises the CLI gate.
vi.mock(import("./rounds.ts"), async (original) => ({
  ...(await original()),
  verifyRound: async () => ({ classified: undefined, commit: async () => {} }),
}));
import { existsSync } from "node:fs";
import { rm, writeFile } from "node:fs/promises";
import { expect, test, vi } from "vitest";
import { itemPieces } from "../contract/item-images.ts";
import { prepareQueue, type AskItem, type NoteItem, type QueueItem } from "../contract/queue.ts";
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
  ["an image in a sentence", "See ![x](/shots/after.png) here", "line of its own"],
  ["an image in a list", "- ![x](/shots/after.png)", "line of its own"],
  ["an image in a quote", "> ![x](/shots/after.png)", "line of its own"],
  ["an image in a table", "| ![x](/shots/after.png) |\n|---|", "line of its own"],
  ["a path with a bare space", "![x](/shots/my shot.png)", "![x](/shots/my shot.png)"],
  [
    "a path with a bare space beside a good one",
    "![a](/shots/after.png) ![b](/a b.png)",
    '"![b](/a b.png)"',
  ],
  [
    "a caption with brackets on one",
    "![a [b] c](/shots/my shot.png) x",
    '"![a [b] c](/shots/my shot.png)"',
  ],
  ["a long caption on one", `![${"a".repeat(1200)}](/a b.png)`, "/a b.png)"],
  ["a caption over two lines", "![a\nb](/shots/after.png)", "line of its own"],
  ["a reference to a path", "Look: ![Shot][1]\n\n[1]: /shots/after.png", '"![Shot][1]"'],
  ["an image after backslashes", "\\\\![x](/shots/after.png)", "![x](/shots/after.png)"],
  ["an open bracket in a caption", "![x [y](/shots/after.png)", '"![x [y](/shots/after.png)"'],
  [
    "a stored image typed by hand",
    `![x [y](captain-image:${"b".repeat(64)}-9x9)`,
    '"![x [y](captain-image:',
  ],
  [
    "an address typed by hand",
    `![x](/api/v1/plugins/captain/http/image?captainId=x&id=${"b".repeat(64)}&w=9&h=9)`,
    "/api/v1/plugins/captain/http/image?",
  ],
  [
    "an image after a list's code",
    "- ```\n  ![in](/no.png)\n  ```\n\n![x](/a b.png)",
    '"![x](/a b.png)"',
  ],
  ["an image after Windows lines", "vec![1]\r\n\r\n![x](/a b.png)", '"![x](/a b.png)"'],
  ["an HTML image", 'Look: <img alt="x" src="/shots/after.png">', "<img alt="],
  ["an image in inline code", "Write `![x](/shots/after.png)`", "put it in a ``` block"],
  ["an indented image", "- a\n\n    ![x](/shots/after.png)", "line of its own"],
  ["more than 12 images", "![x](/shots/after.png)\n".repeat(12), "the text has 13 images"],
])("%s is refused by name before anything is posted", async (_, image, named) => {
  const s = await session();
  s.disk.set("/shots/fake.png", Buffer.from("<html>not an image at all, only its name</html>"));
  s.disk.set("/shots/huge.png", Buffer.concat([png(), Buffer.alloc(10 * 1024 * 1024)]));
  const text = `Fine:\n![ok](/shots/after.png)\n\n${image}`;
  const comments = s.host.tasks.comments.length;
  expect(expectCliRefused(await s.as([...ASK, "--detail", text]), "").stderr).toContain(named);
  const post = ["post", "Done", "--kind", "result", "--detail", text];
  expect(expectCliRefused(await s.as(post), "").stderr).toContain(named);
  expect(await s.items("asks")).toEqual([]);
  expect(await s.items("notes")).toEqual([]);
  expect(s.host.tasks.comments).toHaveLength(comments);
  expect(s.rows()).toEqual([]);
});

test("a long hostile text is answered at once", async () => {
  const s = await session();
  // Each part is the slowest of its pattern: a fence, an image, and what looks like one.
  for (const part of ["-    ", "1.    ", "![[a]", '![a](b "', "![a](b ", "![a\n", "<img src"]) {
    const start = performance.now();
    await s.as([...ASK, "--detail", `![a](b${part.repeat(20_000 / part.length)}x`]);
    await s.as([...ASK, "--detail", `${part.repeat(20_000 / part.length)}x`]);
    expect(performance.now() - start, part).toBeLessThan(2_000);
  }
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

test("ordinary text that looks like an image or HTML is posted as it is", async () => {
  const s = await session();
  const text =
    "Map<string>, an <img> tag, vec![1, 2].\n\nSee [a](/b).\n\nWow! [y](/z)\n\n[x]: https://a.example/a.png";
  expectCliOk(await s.as([...ASK, "--detail", text]));
  expect(s.host.server.store.ask("a1")!.detail).toBe(text);
});

test("Windows line endings and a path with spaces, a title and a backtick place their images", async () => {
  const s = await session();
  s.disk.set("/shots/my `new` shot.png", png(20, 10));
  const text =
    'Look:\r\n\r\n![a](</shots/my `new` shot.png> "Title")\r\n![b](/shots/after.png)\r\n\r\nDone.';
  expectCliOk(await s.as([...ASK, "--detail", text]));
  const { detail } = await s.ask();
  expect(detail.replace(/\(\/api[^)]*\)/gu, "()")).toBe(
    "Look:\r\n\r\n![a]()\r\n![b]()\r\n\r\nDone.",
  );
});

test("a report's files with a backtick in their names all place from the lines it prints", async () => {
  const s = await session();
  const crew = await s.dispatch(KEY);
  s.disk.set("/shots/a`1.png", png(10, 10));
  s.disk.set("/shots/b`2.png", png(20, 20));
  const files = ["--attach", "/shots/a`1.png", "--attach", "/shots/b`2.png"];
  expectCliOk(await s.run(["report", KEY, "--body", "Final: done", ...files], crew));
  const { token } = s.host.server.store.reportsOfTask(s.host.tasks.tasks[0]!.id)[0]!;
  const lines = expectCliOk(await s.as(["report", "show", token!])).stdout.match(/^!\[.*$/gmu)!;
  expectCliOk(await s.as([...ASK, "--detail", lines.join(" ")]));
  expect(imageCount((await s.ask()).detail, s.captainId)).toBe(2);
});

test("an unchanged image is not sent again, but its reader is checked each time", async () => {
  const s = await session();
  expectCliOk(await s.as([...ASK, "--detail", "![Shot](/shots/after.png)"]));
  const [address] = addressesIn((await s.ask()).detail);
  const first = await s.fetch(address!);
  expect(first.headers.get("Cache-Control")).toBe("private, no-cache");
  const etag = first.headers.get("ETag")!;
  const again = () => s.fetch(address!, { headers: { "If-None-Match": etag } });
  for (const other of [`"${"0".repeat(64)}"`, etag.slice(1, -1), `"x${etag.slice(1)}`])
    expect((await s.fetch(address!, { headers: { "If-None-Match": other } })).status).toBe(200);
  for (const same of [`W/${etag}`, `"x", W/${etag}`, ` ${etag} , "x"`])
    expect((await s.fetch(address!, { headers: { "If-None-Match": same } })).status).toBe(304);
  const second = await again();
  expect([second.status, (await second.arrayBuffer()).byteLength]).toEqual([304, 0]);
  // The harness throws without a HEAD route. It cannot run one, as its router maps HEAD to GET.
  await s.host.currentHarness().behavior.fetchHttp("HEAD", "/image");
  const other = await newCaptain(s.host, ["--name", "Other", "--repo", "bb-plugins"]);
  const theirs = address!.replace(s.captainId, other);
  expect((await s.fetch(theirs, { headers: { "If-None-Match": etag } })).status).toBe(404);
  await writeFile(s.file(s.rows()[0]!.id), "damaged");
  expect((await again()).status).toBe(404);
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

test("storing a good copy again clears the saved failure", async () => {
  const s = await session();
  const again = [...ASK, "--detail", "![a](/shots/after.png)"];
  expectCliOk(await s.as(again));
  const { id } = s.rows()[0]!;
  await rm(s.file(id));
  await s.result(id, "HTTP 404");
  expect(await s.health()).toHaveLength(1);
  const changes = s.invalidations().length;
  expectCliOk(await s.as(again));
  expect(s.rows()).toEqual([{ id, error: null }]);
  expect(await s.health()).toEqual([]);
  expect(s.invalidations().slice(changes)).toContain(crewTag(s.captainId));
});

test("the card for a failed image never takes the place of the note that shows it", async () => {
  const s = await session();
  const detail = "![a](/shots/after.png)";
  expectCliOk(await s.as(["post", "Done", "--kind", "result", "--task", KEY, "--detail", detail]));
  await s.result(s.rows()[0]!.id, "decode failed");
  const crew = await s.rpc<{ items: QueueItem[] }>("crew", { captainId: s.captainId });
  const queue = prepareQueue({ items: [] }, crew, { items: [await s.note()] }, 1_000);
  expect(queue.group().map(({ key }) => key)).toEqual(["note:n1", "health:image:n1"]);
});

test("a failed image stops counting once no open item shows it", async () => {
  const s = await session();
  expectCliOk(await s.as([...ASK, "--detail", "![a](/shots/after.png)"]));
  await s.result(s.rows()[0]!.id, "decode failed");
  expect(await s.health()).toHaveLength(1);
  await s.rpc("dismiss", { captainId: s.captainId, key: "ask:a1" });
  expect(await s.health()).toEqual([]);
  // The next poll finds no failure, so it reads no items.
  expect(s.rows()).toMatchObject([{ error: null }]);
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
  // A note that left the banner by itself shows nothing either.
  const age = (table: string, column: string) =>
    s.host.bb.storage
      .database()
      .prepare(`UPDATE ${table} SET ${column} = ${column} - ?`)
      .run(31 * DAY);
  age("notes", "posted_at");
  age("item_images", "stored_at");
  s.disk.set("/shots/newer.png", png(11, 11));
  expectCliOk(await post("Newer", "/shots/newer.png"));
  expect(s.rows()).toHaveLength(1);
  expect(existsSync(s.file(open))).toBe(false);
});

test("a second reason or detail for an open question says it was not used", async () => {
  const s = await session();
  const ask = (detail: string) => s.as([...ASK, "--detail", detail]);
  expectCliOk(await ask("First words"));
  expect(expectCliOk(await ask("First words")).stderr).not.toContain("keeps");
  const again = expectCliOk(await ask("Second words")).stderr;
  expect(again).toContain("a1 is already open, so it keeps its text");
  expect(again).toContain("bb captain ask resolve a1 --answer Replaced");
  // What it says to do works.
  expectCliOk(await s.as(["ask", "resolve", "a1", "--answer", "Replaced"]));
  expectCliOk(await ask("Second words"));
  expect((await s.items<AskItem>("asks")).at(-1)!.detail).toBe("Second words");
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
