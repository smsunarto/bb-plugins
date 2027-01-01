// @vitest-environment jsdom
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, test, vi } from "vite-plus/test";
import type { PluginFileOpenerSource } from "@get-bb/plugin-sdk/app";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { installJsdomShims } from "../../test/jsdom.ts";
import { readPatchFixture, readPatchFixtureBytes } from "../../test/patch-fixtures.ts";
import { MAX_PATCH_BYTES, NOT_UTF8, patchFileUrl, readCapped } from "./patch-file-opener.tsx";

installJsdomShims();

const app = await loadPluginApp(() => import("./app.tsx"));
const opener = app.fileOpeners.find((registration) => registration.id === "patch")!;

const STORAGE: PluginFileOpenerSource = {
  kind: "thread-storage",
  threadId: "thr_a",
  environmentId: null,
  projectId: null,
};

function Original() {
  return <pre data-testid="bb-original">BB's text preview</pre>;
}

function open(body: string | (() => string), init: ResponseInit = {}) {
  const fetch = vi.fn(async () => new Response(typeof body === "string" ? body : body(), init));
  vi.stubGlobal("fetch", fetch);
  renderSlot(opener, {
    path: "work/change.patch",
    source: STORAGE,
    Original,
  });
  return fetch;
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

test("reads the file from BB's raw file route for each source", () => {
  expect(patchFileUrl("work/my change.patch", STORAGE)).toBe(
    "/api/v1/threads/thr_a/thread-storage/files/work/my%20change.patch",
  );
  expect(
    patchFileUrl("a.diff", {
      kind: "workspace",
      threadId: null,
      environmentId: "env_1",
      projectId: "p",
    }),
  ).toBe("/api/v1/environments/env_1/files/a.diff");
  expect(
    patchFileUrl("/tmp/a.diff", {
      kind: "host",
      threadId: "thr_a",
      environmentId: null,
      projectId: null,
    }),
  ).toBe("/api/v1/threads/thr_a/host-files/tmp/a.diff");
  // A `.` or `..` segment could aim the GET at another route: the opener shows BB's preview.
  expect(patchFileUrl("notes/../../../thr_b/thread-storage/files/x.patch", STORAGE)).toBeNull();
  expect(patchFileUrl("./x.patch", STORAGE)).toBeNull();
});

test("a multi-commit patch draws a card per file under each commit's subject", async () => {
  const fetch = open(readPatchFixture("format-patch-two-commits.patch"));
  expect(fetch).toHaveBeenCalledWith(
    "/api/v1/threads/thr_a/thread-storage/files/work/change.patch",
    expect.objectContaining({ credentials: "same-origin" }),
  );
  await screen.findByTestId("sc-patch-file");
  const cards = await screen.findAllByTestId("sc-file-card");
  expect(cards.map((card) => card.getAttribute("data-path"))).toEqual([
    "added.ts",
    "dir with space/after.md",
    "gone.txt",
    "keep.txt",
    "keep.txt",
    "logo.png",
  ]);
  expect(screen.getByText("Rework files: rename, add, delete")).toBeTruthy();
  expect(screen.getByText("Add logo and a fourth line")).toBeTruthy();
  expect(screen.getByTestId("sc-patch-file").textContent).toContain("2 commits · 6 files");
  // Each text change draws its diff; the rename and the binary file say why they have none.
  await waitFor(() => expect(screen.getAllByTestId("sc-patch")).toHaveLength(4));
  expect(screen.getAllByTestId("sc-patch-empty")).toHaveLength(2);
  expect(screen.queryByTestId("bb-original")).toBeNull();
});

test.each([
  [
    "text with no diff",
    () => open("Just some notes.\nNothing to see.\n"),
    "This file holds no diff.",
  ],
  ["a failed read", () => open("missing", { status: 404 }), null],
  [
    "a file too large to read whole",
    () => open("x", { headers: { "content-length": String(MAX_PATCH_BYTES + 1) } }),
    "This file is over 8 MB, too large for the diff view.",
  ],
  [
    "an insertion anchored past marked old EOF",
    () =>
      open(
        "--- a/a\n+++ b/a\n@@ -1 +1 @@\n-old\n\\ arbitrary-marker\n+new\n@@ -9,0 +10 @@\n+later\n",
      ),
    "Line 7 starts a hunk past a no-newline marker on the same side.",
  ],
  [
    "a deletion anchored past marked new EOF",
    () =>
      open(
        "--- a/a\n+++ b/a\n@@ -1 +1 @@\n-old\n+new\n\\ arbitrary-marker\n@@ -10 +9,0 @@\n-later\n",
      ),
    "Line 7 starts a hunk past a no-newline marker on the same side.",
  ],
])("%s falls back to BB's text preview", async (_, start, reason) => {
  start();
  await waitFor(() => expect(screen.getByTestId("bb-original")).toBeTruthy());
  expect(screen.queryByTestId("sc-patch-file")).toBeNull();
  expect(screen.queryByTestId("sc-patch-file-notice")?.textContent ?? null).toBe(
    reason === null ? null : `Shown as text. ${reason}`,
  );
});

test("a file's diff too large to draw points to Open as text", async () => {
  open(`--- a/m.js\n+++ b/m.js\n@@ -1 +1 @@\n-${"x".repeat(1_600_000)}\n+y\n`);
  const empty = await screen.findByTestId("sc-patch-empty");
  expect(empty.textContent).toBe("This file's diff is too large to draw. Open as text to read it.");
});

describe("review round 3", () => {
  const file = (name: string) => `--- a/${name}\n+++ b/${name}\n@@ -1 +1 @@\n-a\n+b\n`;
  const paths = () =>
    screen.queryAllByTestId("sc-file-card").map((card) => card.getAttribute("data-path"));
  const tick = async (ms: number) => {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });
  };
  const sentTag = (init: RequestInit) => (init.headers as Record<string, string>)["If-None-Match"];
  const render = () => renderSlot(opener, { path: "work/change.patch", source: STORAGE, Original });

  afterEach(() => {
    vi.useRealTimers();
  });

  test("a read that sends nothing for a minute is given up and asked again", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let calls = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn((_url: string, init: RequestInit) => {
        calls++;
        if (calls === 1)
          return Promise.resolve(new Response(file("x.txt"), { headers: { etag: '"1"' } }));
        return new Promise<Response>((_resolve, reject) =>
          init.signal!.addEventListener("abort", () =>
            reject(new DOMException("aborted", "AbortError")),
          ),
        );
      }),
    );
    render();
    await waitFor(() => expect(paths()).toEqual(["x.txt"]));
    for (let index = 0; index < 14; index++) await tick(5000);
    expect(screen.getByTestId("sc-patch-file-stale").textContent).toBe(
      "Couldn't re-read: BB sent nothing for a minute. Showing the last copy read.",
    );
    expect(calls).toBe(3);
    expect(paths()).toEqual(["x.txt"]);
  });

  test("a refresh click in BB's preview checks the file with validators kept, while non-refresh clicks do not fetch", async () => {
    const sent: (string | undefined)[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init: RequestInit) => {
        sent.push(sentTag(init));
        return sentTag(init) === '"1"'
          ? new Response(null, { status: 304 })
          : new Response("--- a/x.txt\n+++ b/x.txt\n@@ -1 +1 @@\n-a\n", {
              headers: { etag: '"1"' },
            });
      }),
    );
    function Preview() {
      return (
        <div>
          <button type="button">Copy file contents</button>
          <button type="button">Toggle wrap</button>
          <button type="button">Reload</button>
        </div>
      );
    }
    renderSlot(opener, { path: "work/change.patch", source: STORAGE, Original: Preview });
    await screen.findByTestId("sc-patch-file-notice");
    expect(sent).toEqual([undefined]);
    fireEvent.click(screen.getByRole("button", { name: "Copy file contents" }));
    fireEvent.click(screen.getByRole("button", { name: "Toggle wrap" }));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(sent).toEqual([undefined]);
    fireEvent.click(screen.getByRole("button", { name: "Reload" }));
    await waitFor(() => expect(sent).toEqual([undefined, '"1"']));
  });

  test("polling pauses while realtime is disconnected and rechecks on reconnect", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let etag = '"1"';
    const calls: (string | undefined)[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init: RequestInit) => {
        calls.push(sentTag(init));
        return sentTag(init) === etag
          ? new Response(null, { status: 304 })
          : new Response(file("x.txt"), { headers: { etag } });
      }),
    );
    const slot = renderSlot(
      opener,
      { path: "work/change.patch", source: STORAGE, Original },
      { realtimeConnectionState: "reconnecting" },
    );
    await waitFor(() => expect(paths()).toEqual(["x.txt"]));
    expect(calls).toEqual([undefined]);
    await tick(15_000);
    // No poll fired while disconnected.
    expect(calls).toEqual([undefined]);
    etag = '"2"';
    await slot.behavior.setRealtimeConnectionState("connected");
    await waitFor(() => expect(calls).toEqual([undefined, '"1"']));
  });

  test("switching files resets Open as text and collapsed card state", async () => {
    const cardOpens = () =>
      screen.queryAllByTestId("sc-file-card").map((card) => card.getAttribute("data-open"));
    const fetch = vi.fn(
      async (url: string) =>
        new Response(url.endsWith("a.patch") ? file("a.txt") + file("b.txt") : file("a.txt")),
    );
    vi.stubGlobal("fetch", fetch);
    const slot = renderSlot(opener, { path: "work/a.patch", source: STORAGE, Original });
    await waitFor(() => expect(paths()).toEqual(["a.txt", "b.txt"]));
    // Collapse first card (key 1:a.txt) and switch to text mode.
    fireEvent.click(screen.getAllByRole("button", { expanded: true })[0]!);
    expect(cardOpens()).toEqual(["false", "true"]);
    fireEvent.click(screen.getByRole("button", { name: "Open as text" }));
    expect(screen.getByTestId("bb-original")).toBeTruthy();

    // Switch to a different patch file containing the same filename: text mode and open map both reset.
    const Opener = opener.component;
    slot.lifecycle.rerender(<Opener path="work/b.patch" source={STORAGE} Original={Original} />);
    await waitFor(() => expect(paths()).toEqual(["a.txt"]));
    expect(screen.queryByTestId("bb-original")).toBeNull();
    expect(cardOpens()).toEqual(["true"]);
  });
});

describe("bytes that aren't UTF-8", () => {
  // Round 6: caf\xE9 and caf\xE8 would both decode to "caf\uFFFD" and draw the same line.
  const latin1 = readPatchFixtureBytes("review6/latin1.patch");

  test("readCapped says so rather than replacing them, streamed or whole", async () => {
    expect(await readCapped(new Response(latin1), MAX_PATCH_BYTES)).toBe(NOT_UTF8);
    const split = new ReadableStream({
      start(controller) {
        controller.enqueue(latin1.subarray(0, 100));
        controller.enqueue(latin1.subarray(100));
        controller.close();
      },
    });
    expect(await readCapped(new Response(split), MAX_PATCH_BYTES)).toBe(NOT_UTF8);
    expect(await readCapped(new Response("é ok"), 16)).toBe("é ok");
  });
});
