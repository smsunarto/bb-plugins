import { describe, expect, it } from "vite-plus/test";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { readFileSync } from "node:fs";
import {
  checkSpec,
  loadGalleryVideo,
  loadThreadFile,
  loadThreadImage,
  previewThreadVideo,
} from "../../../test/server";
import { MAX_DATA_BYTES } from "./read";

const WORKSPACE = "/work/repo";
const STORAGE = "/home/u/.bb/thread-storage/thr_1";

/** A file as `files.read` returns it: text as UTF-8, binary as base64. */
interface FakeFile {
  content: string;
  encoding?: "utf8" | "base64";
  sizeBytes?: number;
}

/** Just the SDK calls the loader makes, over an in-memory file table. */
function fakeBb(files: Record<string, string | FakeFile>, reads: string[] = []): BbPluginApi {
  const sdk = {
    threads: {
      get: async () => ({
        id: "thr_1",
        environment: { id: "env_1", path: WORKSPACE, hostId: "host_1" },
      }),
      storageLocation: async () => ({ storageRootPath: STORAGE, hostId: "host_1" }),
    },
    files: {
      read: async ({ path, rootPath }: { path: string; rootPath: string }) => {
        reads.push(`${rootPath}|${path}`);
        const entry = files[path];
        if (entry === undefined) throw Object.assign(new Error("missing"), { status: 404 });
        const file = typeof entry === "string" ? { content: entry } : entry;
        return {
          path,
          content: file.content,
          contentEncoding: file.encoding ?? "utf8",
          sizeBytes: file.sizeBytes ?? file.content.length,
          sha256: "x",
        };
      },
    },
  };
  return { sdk } as unknown as BbPluginApi;
}

describe("loadThreadFile", () => {
  it("shares only ongoing root lookups across data, image and video reads, and skips the unrelated host", async () => {
    const bb = fakeBb({
      [`${STORAGE}/data.json`]: "1",
      [`${STORAGE}/image.png`]: "image",
      [`${WORKSPACE}/data.json`]: "2",
    });
    let workspaceReads = 0;
    let storageReads = 0;
    let storageOnly = true;
    Object.assign(bb.sdk.threads, {
      get: async () => {
        workspaceReads++;
        if (storageOnly) return new Promise(() => {});
        return { environment: { path: WORKSPACE, hostId: "workspace" } };
      },
      storageLocation: async () => {
        storageReads++;
        if (!storageOnly) return new Promise(() => {});
        return { storageRootPath: STORAGE, hostId: "storage" };
      },
    });
    const leases: string[] = [];
    Object.assign(bb.sdk.files, {
      createPreview: async ({ hostId }: { hostId: string }) => {
        leases.push(hostId);
        return { baseUrl: "/preview", expiresAtMs: Date.now() + 120_000 };
      },
    });
    const storage = "$BB_THREAD_STORAGE/";
    const artifacts = Promise.all([
      loadThreadFile(bb, "thr_1", storage + "data.json"),
      loadThreadImage(bb, "thr_1", storage + "image.png"),
      previewThreadVideo(bb, "thr_1", storage + "clip.mp4"),
    ]);
    expect(workspaceReads).toBe(0);
    expect((await artifacts).map((result) => result.ok)).toEqual([true, true, true]);
    expect(storageReads).toBe(1);
    await loadThreadFile(bb, "thr_1", storage + "data.json");
    expect(storageReads).toBe(2);
    storageOnly = false;
    const workspace = Promise.all([
      loadThreadFile(bb, "thr_1", "data.json"),
      previewThreadVideo(bb, "thr_1", "clip.mp4"),
    ]);
    expect(storageReads).toBe(2);
    expect(await workspace).toMatchObject([{ ok: true, value: 2 }, { ok: true }]);
    expect(workspaceReads).toBe(1);
    expect(leases).toEqual(["storage", "workspace"]);
  });

  it("reads $BB_THREAD_STORAGE paths from the thread storage root", async () => {
    const bb = fakeBb({ [`${STORAGE}/sizes.csv`]: "file,lines\ncore.ts,652\n" });
    expect(await loadThreadFile(bb, "thr_1", "$BB_THREAD_STORAGE/sizes.csv")).toEqual({
      ok: true,
      value: [{ file: "core.ts", lines: 652 }],
    });
  });

  /** A bb harness thread with an attached checkout and no thread storage (bb answers 409 never_attached), recording every read. */
  function harnessBb(environment: () => Promise<object>) {
    const reads: string[] = [];
    const bb = fakeBb(
      { "/work/tree/bench/results.json": "[1]", "/tmp/report.json": "2", "/etc/passwd": "root" },
      reads,
    );
    Object.assign(bb.sdk, {
      threads: {
        get: async () => ({
          id: "thr_1",
          environmentId: null,
          environment: null,
          workEnvironmentIds: ["env_tree"],
        }),
        storageLocation: async () => {
          throw Object.assign(new Error("never_attached"), { status: 409 });
        },
      },
      environments: { get: environment },
    });
    return { bb, reads };
  }

  it.each(["creating", "provisioning"])(
    "waits for a checkout bb is still %s, for files, pictures and videos",
    async (status) => {
      const { bb, reads } = harnessBb(async () => ({
        id: "env_tree",
        status,
        path: "/work/tree",
        hostId: "host_2",
      }));
      const wait = { ok: false, pending: true };
      expect(await loadThreadFile(bb, "thr_1", "bench/results.json")).toMatchObject(wait);
      expect(await loadThreadImage(bb, "thr_1", "shot.png")).toMatchObject(wait);
      expect(await previewThreadVideo(bb, "thr_1", "clip.mp4")).toMatchObject(wait);
      // Out of bounds whatever the checkout turns out to be, or not in it.
      expect(
        await loadThreadFile(bb, "thr_1", "$BB_THREAD_STORAGE/report.json"),
      ).not.toHaveProperty("pending");
      expect(reads).toEqual([]);
    },
  );
});

describe("loadThreadFile raw", () => {
  it("keeps the confinement, text-only rule and size cap", async () => {
    const reads: string[] = [];
    const bb = fakeBb(
      {
        [`${WORKSPACE}/logo.png`]: { content: "iVBORw0KGgo=", encoding: "base64" },
        [`${WORKSPACE}/huge.ts`]: { content: "x", sizeBytes: MAX_DATA_BYTES + 1 },
      },
      reads,
    );
    expect(await loadThreadFile(bb, "thr_1", "../secrets.ts", { raw: true })).toMatchObject({
      ok: false,
    });
    expect(reads).toEqual([]);
    expect(await loadThreadFile(bb, "thr_1", "logo.png", { raw: true })).toEqual({
      ok: false,
      error: "not a text file",
    });
    expect(await loadThreadFile(bb, "thr_1", "huge.ts", { raw: true })).toMatchObject({
      ok: false,
      error: expect.stringContaining("limit"),
    });
  });
});

describe("check_ui image access", () => {
  const outside = "/Users/u/Library/Application Support/Aurora Operator/evidence/shot.png";
  const specs = [
    `Image("${outside}")`,
    `Gallery([{src: "${outside}", caption: "Phone"}])`,
    `Compare(["${outside}", "shots/after.png"])`,
    `Hotspots("${outside}", [])`,
  ];

  it.each(specs)("rejects an image the renderer cannot load: %s", async (spec) => {
    const reads: string[] = [];
    const bb = fakeBb({}, reads);
    const checked = await checkSpec(
      spec,
      (request) => loadThreadFile(bb, "thr_1", request.path, request),
      { image: (src) => loadThreadImage(bb, "thr_1", src) },
    );
    expect(checked.ok).toBe(false);
    expect(checked.report).toContain(outside);
    expect(checked.report).toContain("only files in this thread's workspace");
    expect(reads.some((read) => read.includes(outside))).toBe(false);
  });
});

describe("loadThreadImage", () => {
  // Agents and their tools (Playwright, simulators) save screenshots to /tmp.
  // BB refuses a symlinked root, and macOS's /tmp links to /private/tmp.
  it("shows screenshots from /tmp through its real path on macOS", async () => {
    const reads: string[] = [];
    const bb = fakeBb(
      { "/private/tmp/rs/shot.png": { content: "AA==", encoding: "base64" } },
      reads,
    );
    const read = bb.sdk.files.read;
    bb.sdk.files.read = async (args) => {
      if (args.rootPath === "/tmp")
        throw Object.assign(new Error('Root path "/tmp" must not be a symlink'), { status: 400 });
      return read(args);
    };
    expect(await loadThreadImage(bb, "thr_1", "/tmp/rs/shot.png")).toEqual({
      ok: true,
      dataUrl: "data:image/png;base64,AA==",
    });
    expect(await loadThreadImage(bb, "thr_1", "/tmp/rs/gone.png")).toEqual({
      ok: false,
      error: "file not found",
    });
    expect(reads).toEqual([
      "/private/tmp|/private/tmp/rs/shot.png",
      "/private/tmp|/private/tmp/rs/gone.png",
    ]);
  });
});

describe("video files", () => {
  it("keeps gallery video binary and confined", async () => {
    const result = await loadGalleryVideo("data/video-demo.webm");
    expect(result.ok).toBe(true);
    if (result.ok)
      expect(Buffer.from(result.dataUrl.split(",")[1], "base64")).toEqual(
        readFileSync(new URL("../../../gallery/data/video-demo.webm", import.meta.url)),
      );
    expect(await loadGalleryVideo("../secret.mp4")).toMatchObject({ ok: false });
  });
});
