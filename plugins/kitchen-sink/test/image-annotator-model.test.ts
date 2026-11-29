import { expect, test } from "bun:test";
import type { ComposerAttachment, ComposerDraftSnapshot } from "@get-bb/plugin-sdk/app";
import {
  EMPTY_HISTORY,
  historyReducer,
  pinNumber,
  rectBetween,
  type History,
  type HistoryAction,
  type Shape,
} from "../src/app/image-annotator/model.ts";
import { finishGesture } from "../src/app/image-annotator/Stage.tsx";
import {
  ImageSourceError,
  imageName,
  loadImageBlob,
  projectAttachmentOf,
} from "../src/app/image-annotator/image-source.ts";
import {
  annotatedFilename,
  appendToDraft,
  describeInput,
  sendAnnotation,
} from "../src/app/image-annotator/send.ts";
import { imageAnnotationPrompt } from "../src/server/rpc/image-annotation-prompt.ts";

const run = (actions: HistoryAction[], from: History = EMPTY_HISTORY) =>
  actions.reduce(historyReducer, from);
const rect: Shape = { id: "r", kind: "rect", color: "red", x: 10, y: 10, width: 50, height: 20 };
const pin = (id: string, x = 0): Shape => ({
  id,
  kind: "pin",
  color: "blue",
  x,
  y: 0,
  comment: id,
});

test("each edit is one undo step, and undo then redo restores it", () => {
  const added = run([{ type: "add", shape: rect }]);
  const moved = run([{ type: "move", id: "r", by: { x: 5, y: -2 } }], added);
  expect(moved.present).toEqual([{ ...rect, x: 15, y: 8 }]);
  const undone = run([{ type: "undo" }], moved);
  expect(undone.present).toEqual([rect]);
  expect(run([{ type: "redo" }], undone).present).toEqual(moved.present);
  expect(run([{ type: "undo" }, { type: "undo" }], moved).present).toEqual([]);
});

test("delete removes the shape and undo brings it back", () => {
  const deleted = run([
    { type: "add", shape: rect },
    { type: "delete", id: "r" },
  ]);
  expect(deleted.present).toEqual([]);
  expect(run([{ type: "undo" }], deleted).present).toEqual([rect]);
});

test("edits that change nothing add no undo step", () => {
  const added = run([{ type: "add", shape: rect }]);
  expect(run([{ type: "move", id: "r", by: { x: 0, y: 0 } }], added)).toBe(added);
  expect(run([{ type: "delete", id: "missing" }], added)).toBe(added);
  expect(run([{ type: "undo" }, { type: "undo" }, { type: "undo" }], added).past).toEqual([]);
  expect(run([{ type: "redo" }], added)).toBe(added);
});

test("a new edit after undo drops the redo branch", () => {
  const branched = run([
    { type: "add", shape: rect },
    { type: "undo" },
    { type: "add", shape: pin("p") },
  ]);
  expect(branched.future).toEqual([]);
  expect(branched.present).toEqual([pin("p")]);
});

test("pins are numbered by order and renumber when one is deleted", () => {
  const shapes = run([
    { type: "add", shape: pin("a") },
    { type: "add", shape: rect },
    { type: "add", shape: pin("b") },
    { type: "add", shape: pin("c") },
  ]).present;
  expect(["a", "b", "c"].map((id) => pinNumber(shapes, id))).toEqual([1, 2, 3]);
  const after = run([{ type: "delete", id: "a" }], {
    past: [],
    present: shapes,
    future: [],
  }).present;
  expect(["b", "c"].map((id) => pinNumber(after, id))).toEqual([1, 2]);
});

test("a rectangle can be drawn in any direction and stays inside the image", () => {
  expect(rectBetween({ x: 80, y: 60 }, { x: -10, y: 20 }, { width: 100, height: 50 })).toEqual({
    x: 0,
    y: 20,
    width: 80,
    height: 30,
  });
});

test("a short press places text or a pin; a drag draws or moves", () => {
  const start = { x: 10, y: 10 };
  expect(finishGesture({ kind: "tap", start, current: { x: 11, y: 10 } }, "pin", 6)).toEqual({
    type: "place",
    kind: "pin",
    at: start,
  });
  expect(finishGesture({ kind: "tap", start, current: { x: 40, y: 10 } }, "text", 6)).toBeNull();
  expect(finishGesture({ kind: "draw", start, current: { x: 12, y: 12 } }, "rect", 6)).toBeNull();
  expect(finishGesture({ kind: "draw", start, current: { x: 40, y: 30 } }, "rect", 6)).toEqual({
    type: "rect",
    from: start,
    to: { x: 40, y: 30 },
  });
  expect(
    finishGesture({ kind: "move", id: "r", start, by: { x: 1, y: 1 } }, "select", 6),
  ).toBeNull();
});

test("project attachment URLs are read through the SDK; other bb URLs are fetched", async () => {
  const origin = "http://bb.test";
  const src = "/api/projects/proj_1/attachments/content?path=attachments%2Fshot.png";
  expect(projectAttachmentOf(new URL(src, origin), origin)).toEqual({
    projectId: "proj_1",
    path: "attachments/shot.png",
  });
  expect(projectAttachmentOf(new URL(src, "http://elsewhere.test"), origin)).toBeNull();

  const reads: unknown[] = [];
  const attachments = {
    read: async (args: unknown) => {
      reads.push(args);
      return { bytes: new Uint8Array([1, 2, 3]), mimeType: "image/png" };
    },
  };
  const blob = await loadImageBlob(src, {
    attachments,
    origin,
    fetch: () => Promise.reject(new Error("no fetch")),
  });
  expect(reads).toEqual([{ projectId: "proj_1", path: "attachments/shot.png" }]);
  expect([...new Uint8Array(await blob.arrayBuffer())]).toEqual([1, 2, 3]);

  const fetched: string[] = [];
  const local = await loadImageBlob("/api/files/x.png", {
    attachments,
    origin,
    fetch: (async (url: string) => {
      fetched.push(url);
      return new Response(new Blob([new Uint8Array([9])], { type: "image/png" }));
    }) as never,
  });
  expect(fetched).toEqual(["http://bb.test/api/files/x.png"]);
  expect(local.type).toBe("image/png");
});

test("a web image without cross-origin access names its host", async () => {
  const attempt = loadImageBlob("https://images.example.com/cat.png", {
    attachments: { read: () => Promise.reject(new Error("unused")) },
    origin: "http://bb.test",
    fetch: (() => Promise.reject(new TypeError("Failed to fetch"))) as never,
  });
  expect(attempt).rejects.toThrow(
    new ImageSourceError("Can't edit images from images.example.com"),
  );
});

test("the annotated copy is named after the original", () => {
  expect(imageName("/api/x?path=a%2Fscreen%20shot.jpg", "", "http://bb.test/")).toBe(
    "screen shot.jpg",
  );
  expect(imageName("data:image/png;base64,AAAA", "", "http://bb.test/")).toBe("image");
  expect(imageName("/x.png", "login.png", "http://bb.test/")).toBe("login.png");
  expect(annotatedFilename("screen shot.jpg")).toBe("screen shot-annotated.png");
  expect(annotatedFilename("a/b:c.png")).toBe("a-b-c-annotated.png");
});

test("pins are listed for the agent in the burned image's pixels", () => {
  const shapes = [pin("first", 120.4), rect, pin("second", 30)];
  expect(describeInput("shot-annotated.png", { width: 800, height: 600 }, shapes)).toEqual({
    name: "shot-annotated.png",
    width: 800,
    height: 600,
    comments: [
      { number: 1, x: 120, y: 0, comment: "first" },
      { number: 2, x: 30, y: 0, comment: "second" },
    ],
  });
  // Above the canvas limit the PNG is scaled down, and so are the positions.
  const huge = describeInput("big.png", { width: 8000, height: 4000 }, [pin("p", 4000)]);
  expect(huge.width).toBeLessThan(8000);
  expect(Math.abs((huge.comments[0]?.x ?? 0) - huge.width / 2)).toBeLessThanOrEqual(1);
});

test("the prompt describes the image and lists every pin by number", () => {
  const { text } = imageAnnotationPrompt({
    name: "shot-annotated.png",
    width: 800,
    height: 600,
    comments: [
      { number: 1, x: 412, y: 230, comment: "Label is\n cut off" },
      { number: 2, x: 90, y: 610, comment: "  " },
    ],
  });
  expect(text).toContain("`shot-annotated.png` (800×600 px)");
  expect(text).toContain("1. at (412, 230) — Label is cut off");
  expect(text).toContain("2. at (90, 610) — (no comment)");
  expect(
    imageAnnotationPrompt({ name: "a.png", width: 1, height: 1, comments: [] }).text,
  ).not.toContain("pin on the image");
});

const attachment: ComposerAttachment = {
  type: "localImage",
  path: "attachments/a.png",
  name: "a.png",
  sizeBytes: 3,
};

test("sending adds the description, the prompt and the image after the existing draft", async () => {
  const draft: ComposerDraftSnapshot = {
    text: "Earlier note  ",
    mentions: [{ from: 0, to: 7, label: "Earlier", kind: "project", projectId: "p" }],
    attachments: [{ type: "localFile", path: "attachments/log.txt", name: "log.txt" }],
  };
  expect(appendToDraft(draft, "Block", attachment)).toEqual({
    text: "Earlier note\n\nBlock",
    mentions: draft.mentions,
    attachments: [...draft.attachments, attachment],
  });
  expect(appendToDraft({ text: "", mentions: [], attachments: [] }, "Block", attachment).text).toBe(
    "Block",
  );
});

test("send uploads a new PNG and never touches the original image", async () => {
  const original = new Uint8Array([7, 7, 7]);
  const source = new Blob([original], { type: "image/jpeg" });
  const uploads: { png: Blob; filename: string }[] = [];
  const replaced: unknown[] = [];
  await sendAnnotation({
    source,
    image: { width: 10, height: 10 },
    name: "photo.jpg",
    shapes: [pin("p")],
    palette: { red: "red", orange: "orange", green: "green", blue: "blue", ink: "black" },
    prompt: "  Fix the pinned spot  ",
    composer: {
      replace: (next) => replaced.push(next({ text: "", mentions: [], attachments: [] })),
    },
    burn: async () => new Blob([new Uint8Array([1])], { type: "image/png" }),
    upload: async (png, filename) => {
      uploads.push({ png, filename });
      return attachment;
    },
    describe: async ({ comments }) => `Described ${comments.length}`,
  });
  expect(uploads.map(({ png, filename }) => [png.type, filename])).toEqual([
    ["image/png", "photo-annotated.png"],
  ]);
  expect(replaced).toEqual([
    { text: "Described 1\n\nFix the pinned spot", mentions: [], attachments: [attachment] },
  ]);
  expect([...new Uint8Array(await source.arrayBuffer())]).toEqual([...original]);
});
