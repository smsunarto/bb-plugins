// @vitest-environment jsdom
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, test, vi } from "vite-plus/test";
import type { PluginFileOpenerSource } from "@get-bb/plugin-sdk/app";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { installJsdomShims } from "../../test/jsdom.ts";
import { readPatchFixtureBytes } from "../../test/patch-fixtures.ts";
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

describe("review round 3", () => {
  const file = (name: string) => `--- a/${name}\n+++ b/${name}\n@@ -1 +1 @@\n-a\n+b\n`;
  const paths = () =>
    screen.queryAllByTestId("sc-file-card").map((card) => card.getAttribute("data-path"));
  const tick = async (ms: number) => {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });
  };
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
