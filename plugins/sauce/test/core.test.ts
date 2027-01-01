import { expect, onTestFinished, test } from "vite-plus/test";
import { mkdtemp, writeFile } from "node:fs/promises";
import { deflateSync } from "node:zlib";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createFakePluginHost,
  makePluginAgentConfigurationContext,
} from "@get-bb/plugin-sdk/testing";

import plugin, { SKILLS } from "../src/server/server.ts";
import { type LeaseStore, type SauceLease } from "../src/server/lease.ts";
import {
  SauceError,
  createSaucePage,
  scoreRotation,
  type PageState,
  type RotationReading,
  type SaucePage,
} from "../src/server/live.ts";
import { pngGrayThumbnail } from "../src/server/png.ts";
import { createSauceCore } from "../src/server/core.ts";
import { memoryDefaults } from "./fakes.ts";

// A 2340x1080 PNG header is all pngSize reads.
const PNG = (() => {
  const bytes = new Uint8Array(32);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  const view = new DataView(bytes.buffer);
  view.setUint32(16, 2340);
  view.setUint32(20, 1080);
  return bytes;
})();

function memoryStore(): LeaseStore {
  let lease: SauceLease | null = null;
  return { read: () => lease, write: (next) => void (lease = next) };
}

type FakeState = {
  page: PageState;
  taps: unknown[];
  ended: number;
  deviceQueries: unknown[];
  reading: RotationReading;
  onStart?: () => void;
};

function sessionState(device: string): PageState {
  return {
    url: "https://app.saucelabs.com/live/mobile/x",
    kind: "session",
    device,
    capacityReached: false,
  };
}

function requireFakeSession(state: FakeState) {
  if (state.page.kind !== "session") throw new SauceError("no_session", "No live session is open.");
}

/** The Sauce pages around a session: apps, devices, starting and ending. */
function fakeBrowsePages(state: FakeState) {
  return {
    state: async () => state.page,
    home: async () => state.page,
    signIn: async () => state.page,
    listApps: async () => [{ id: "f1", label: "Rampage/build.apk" }],
    listDevices: async (query, app) => {
      state.deviceQueries.push({ query, app });
      return { app: app ?? "Rampage/build.apk", devices: [], truncated: false };
    },
    orient: async () => ({ turned: false }),
    startSession: async (input) => {
      state.onStart?.();
      if (input.device === "Slow Phone") {
        throw new SauceError("start_pending", "Start Test was clicked; no session page yet.");
      }
      state.page = sessionState(`${input.device} - Android 16`);
      return { app: "Rampage/build.apk", device: state.page.device!, url: state.page.url };
    },
    uploadApp: async () => ({ id: "f2", label: "upload" }),
    endSession: async () => {
      if (state.page.kind !== "session") return false;
      state.page = { ...state.page, kind: "session_ended" };
      state.ended += 1;
      return true;
    },
    abortStart: async () => true,
  } satisfies Partial<SaucePage>;
}

/** The live session: touches, keys, looks, and the device log. */
function fakeSessionPage(state: FakeState) {
  return {
    tap: async (point, rotation, holdMs = 0) => {
      requireFakeSession(state);
      state.taps.push({ point, rotation, ...(holdMs > 0 ? { holdMs } : {}) });
    },
    drag: async (from, to, rotation, durationMs, holdMs) => {
      requireFakeSession(state);
      state.taps.push({ from, to, rotation, durationMs, holdMs });
    },
    clickMenu: async () => requireFakeSession(state),
    captureScreen: async (path) => {
      requireFakeSession(state);
      await writeFile(path, PNG);
      return { width: 2340, height: 1080, reading: state.reading, thumbnail: null };
    },
    sampleScreen: async () => null,
    glanceScreen: async () => ({ width: 2340, height: 1080, thumbnail: null }),
    typeText: async () => {},
    logTail: async () => [],
    pressKey: async () => {},
    requireSession: async () => {
      requireFakeSession(state);
      return state.page;
    },
    shell: async () => "ok",
    downloadLog: async (path) =>
      writeFile(path, `a\nUnity boom\nb\nUnity payload ${"x".repeat(1000)}`),
  } satisfies Partial<SaucePage>;
}

function fakePage(state: FakeState): SaucePage {
  return { ...fakeBrowsePages(state), ...fakeSessionPage(state) } as SaucePage;
}

function harness() {
  const state: FakeState = {
    page: {
      url: "https://app.saucelabs.com/live/app-testing",
      kind: "live",
      device: null,
      capacityReached: false,
    },
    taps: [],
    ended: 0,
    deviceQueries: [],
    reading: { candidates: [90, 270], best: 90, clear: true },
  };
  let saveGate: Promise<void> = Promise.resolve();
  let now = 1_000_000;
  const saved: string[] = [];
  const store = memoryStore();
  const tools = createSauceCore({
    page: fakePage(state),
    store,
    defaults: memoryDefaults(),
    projectName: async () => null,
    now: () => now,
    sleep: async () => {},
    tempDir: () => mkdtemp(join(tmpdir(), "bb-sauce-test-")),
    save: async (threadId, name) => {
      await saveGate;
      saved.push(name);
      return `/storage/${threadId}/sauce/${name}`;
    },
    threadTitle: async (threadId) => `title of ${threadId}`,
    fileSize: async () => null,
  });
  return {
    tools,
    state,
    store,
    saved,
    advance: (ms: number) => void (now += ms),
    holdSaves: (gate: Promise<void>) => void (saveGate = gate),
  };
}

async function code(promise: Promise<unknown>) {
  try {
    await promise;
    return "ok";
  } catch (error) {
    return error instanceof SauceError ? error.code : String(error);
  }
}

test("one thread holds the device; others are refused until it ends", async () => {
  const { tools, state } = harness();
  const a = { threadId: "thr_a" };
  const b = { threadId: "thr_b" };

  await tools.start(a, { device: "Samsung Galaxy S23" });
  expect(await code(tools.start(b, { device: "Pixel 8" }))).toBe("held_by_other_thread");
  expect(await code(tools.apps(b))).toBe("held_by_other_thread");
  expect(await code(tools.look(b, {}))).toBe("held_by_other_thread");
  expect(await code(tools.end(b))).toBe("held_by_other_thread");
  const status = (await tools.status(b, {})) as {
    state: string;
    holder: { thread: string; title: string };
  };
  expect(status.state).toBe("held_by_other_thread");
  expect(status.holder).toMatchObject({ thread: "thr_a", title: "title of thr_a" });

  expect(await tools.end(a)).toEqual({ ended: true, released: true });
  expect(state.ended).toBe(1);
  await tools.start(b, { device: "Google Pixel 8" });
  expect(state.page.device).toBe("Google Pixel 8 - Android 16");
});

test("an untracked session is never ended by a thread without the lease", async () => {
  const { tools, state } = harness();
  state.page = {
    url: "https://app.saucelabs.com/live/mobile/x",
    kind: "session",
    device: "iPhone 15 - iOS 18",
    capacityReached: false,
  };
  expect(((await tools.status({ threadId: "thr_a" }, {})) as { state: string }).state).toBe(
    "session_untracked",
  );
  expect(await code(tools.start({ threadId: "thr_a" }, { device: "Google Pixel 8" }))).toBe(
    "session_active",
  );
  expect(await tools.end({ threadId: "thr_a" })).toMatchObject({ ended: false, released: false });
  expect(state.ended).toBe(0);
});

test("the bb sauce steering reaches only rampage projects, and the skill stays selected", async () => {
  const { bb, harness: host } = createFakePluginHost({ pluginId: "sauce", agentSkillIds: SKILLS });
  // Disposing removes the fake host's storage dir.
  onTestFinished(() => host.lifecycle.dispose());
  await plugin(bb);
  expect(host.registrations.agentTools).toEqual([]);
  expect(host.registrations.cli?.name).toBe("sauce");

  const rampage = await host.resolveAgentConfiguration(
    makePluginAgentConfigurationContext({ project: { name: "rampage-client" } }),
  );
  expect(rampage.tools).toEqual([]);
  expect(rampage.skills).toEqual(SKILLS);
  expect(rampage.instructions).toContain("bb sauce status");

  const other = await host.resolveAgentConfiguration(
    makePluginAgentConfigurationContext({ project: { name: "bb-plugins", gitRemoteUrl: null } }),
  );
  expect(other.skills).toEqual(SKILLS);
  expect(other.instructions).toBeNull();
});

function noise(length: number, seed: number) {
  let x = seed;
  return Array.from({ length }, () => ((x = (x * 1103515245 + 12345) % 2 ** 31), x % 256));
}

test("rotation scoring finds the turn and flags a frame that does not match", () => {
  // A portrait canvas (cw 6 x ch 12) showing a landscape screen turned 90 degrees.
  const canvas = { width: 6, height: 12 };
  const frame = noise(72, 7);
  const upright = { width: 12, height: 6 };
  // Turning the canvas 90 degrees clockwise: upright[y][x] = canvas[ch - 1 - x][y].
  const pixels = Array.from({ length: 72 }, (_, i) => {
    const [x, y] = [i % 12, Math.floor(i / 12)];
    return frame[(canvas.height - 1 - x) * canvas.width + y] ?? 0;
  });
  expect(scoreRotation([frame], canvas, { ...upright, pixels }, [90, 270])).toMatchObject({
    candidates: [90, 270],
    best: 90,
    clear: true,
    score: 1,
  });
  // The best of several samples counts: a stale frame next to the right one still reads clear.
  expect(
    scoreRotation([noise(72, 99), frame], canvas, { ...upright, pixels }, [90, 270]).best,
  ).toBe(90);
  // A screen that changed during the capture matches neither turn.
  expect(scoreRotation([noise(72, 3)], canvas, { ...upright, pixels }, [90, 270]).clear).toBe(
    false,
  );
  expect(scoreRotation([null], canvas, { ...upright, pixels }, [90, 270])).toMatchObject({
    best: null,
    clear: false,
  });
});

function paeth(a: number, b: number, c: number) {
  const p = a + b - c;
  const [pa, pb, pc] = [Math.abs(p - a), Math.abs(p - b), Math.abs(p - c)];
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

/** What PNG `filter` predicts for byte `i` of row `y`, from its left, up, and up-left neighbours. */
function predicted(rgb: number[], stride: number, y: number, i: number, filter: number) {
  const a = i >= 3 ? (rgb[y * stride + i - 3] ?? 0) : 0;
  const b = y > 0 ? (rgb[(y - 1) * stride + i] ?? 0) : 0;
  const c = y > 0 && i >= 3 ? (rgb[(y - 1) * stride + i - 3] ?? 0) : 0;
  if (filter === 1) return a;
  if (filter === 2) return b;
  return filter === 4 ? paeth(a, b, c) : 0;
}

function pngChunk(type: string, data: Uint8Array) {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  out.set(
    [...type].map((ch) => ch.charCodeAt(0)),
    4,
  );
  out.set(data, 8);
  return out; // pngGrayThumbnail does not check CRCs
}

/** An RGB PNG whose rows use filters None, Sub, Up, and Paeth in turn. */
function encodePng(width: number, height: number, rgb: number[]) {
  const stride = width * 3;
  const raw: number[] = [];
  for (let y = 0; y < height; y += 1) {
    const filter = [0, 1, 2, 4][y % 4] ?? 0;
    raw.push(filter);
    for (let i = 0; i < stride; i += 1) {
      const x = rgb[y * stride + i] ?? 0;
      raw.push((x - predicted(rgb, stride, y, i, filter) + 256) % 256);
    }
  }
  const header = new Uint8Array(13);
  new DataView(header.buffer).setUint32(0, width);
  new DataView(header.buffer).setUint32(4, height);
  header.set([8, 2, 0, 0, 0], 8);
  return new Uint8Array([
    0x89,
    0x50,
    0x4e,
    0x47,
    0x0d,
    0x0a,
    0x1a,
    0x0a,
    ...pngChunk("IHDR", header),
    ...pngChunk("IDAT", new Uint8Array(deflateSync(new Uint8Array(raw)))),
    ...pngChunk("IEND", new Uint8Array()),
  ]);
}

test("the PNG decoder reverses every row filter and box-averages to gray", async () => {
  const [width, height] = [4, 4];
  const rgb = noise(width * height * 3, 5);
  const gray = await pngGrayThumbnail(encodePng(width, height, rgb), 2, 2);
  const at = (x: number, y: number) => {
    const p = (y * width + x) * 3;
    return 0.299 * (rgb[p] ?? 0) + 0.587 * (rgb[p + 1] ?? 0) + 0.114 * (rgb[p + 2] ?? 0);
  };
  const cell = (cx: number, cy: number) =>
    Math.round(
      (at(cx * 2, cy * 2) +
        at(cx * 2 + 1, cy * 2) +
        at(cx * 2, cy * 2 + 1) +
        at(cx * 2 + 1, cy * 2 + 1)) /
        4,
    );
  expect([...(gray ?? [])]).toEqual([cell(0, 0), cell(1, 0), cell(0, 1), cell(1, 1)]);
});

/** Answers the live page's eval probes for an Android build's device list. */
function androidDeviceListEval(script: string, pickerOpen: boolean): unknown {
  if (script.includes("location.host")) {
    return {
      url: "https://app.saucelabs.com/live/app-testing",
      host: "app.saucelabs.com",
      path: "/live/app-testing",
      ended: false,
      device: null,
      capacity: false,
    };
  }
  if (script.includes("[data-qa=search-dialog]")) return pickerOpen;
  if (script.includes("app-search-and-select-file-id-")) {
    return [{ id: "f1", label: "Rampage/Rampage-se-dev.apk" }];
  }
  if (script.includes("[data-qa=device-table]")) {
    return [{ name: "Samsung Galaxy S23", status: "Available", os: "Android 16", screen: "6.1" }];
  }
  return true;
}

test("picker and search actions that hit a re-rendering element retry instead of failing", async () => {
  const calls: string[] = [];
  let pickerOpen = false;
  const misses = { click: 1, fill: 1 };
  const miss = () => Promise.reject(new Error("Element not found: the element is being replaced"));
  let now = 0;
  const page = createSaucePage(
    {
      async run(args) {
        const [command, target] = args;
        calls.push(`${command} ${target ?? ""}`.trim());
        if (command === "click" && target === "[data-qa=search-dialog-input-trigger]") {
          if (misses.click-- > 0) return miss();
          pickerOpen = true;
          return {};
        }
        if (command === "fill" && target === "[data-qa=device-filter-bar-search]") {
          return misses.fill-- > 0 ? miss() : {};
        }
        if (command === "find" && args.includes("Dismiss")) pickerOpen = false;
        if (command !== "eval") return {};
        return { result: androidDeviceListEval(target ?? "", pickerOpen) };
      },
    },
    { sleep: async (ms) => void (now += ms), now: () => now, grayThumbnail: async () => null },
  );

  const listed = await page.listDevices("Galaxy S23", "rampage-");
  expect(listed.devices.map((d) => d.name)).toEqual(["Samsung Galaxy S23"]);
  expect(calls.filter((c) => c === "click [data-qa=search-dialog-input-trigger]")).toHaveLength(2);
  expect(calls.filter((c) => c === "fill [data-qa=device-filter-bar-search]")).toHaveLength(2);
});
