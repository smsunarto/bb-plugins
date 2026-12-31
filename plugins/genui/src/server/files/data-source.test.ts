import { describe, expect, it } from "vite-plus/test";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { readFileSync } from "node:fs";
import {
  loadGalleryVideo,
  loadThreadFile,
  loadThreadImage,
  MAX_DATA_BYTES,
  MAX_IMAGE_BYTES,
} from "./data-source";
import { checkSpec } from "../fallback";
import { previewThreadVideo } from "./video-source";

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

  it("does not share a root with another thread or keep a rejected or moved checkout", async () => {
    const bb = fakeBb({ "/a/data.json": "1", "/b/data.json": "2" });
    let root = "/a";
    let offline = true;
    Object.assign(bb.sdk.threads, {
      get: async ({ threadId }: { threadId: string }) => {
        if (offline) throw new Error("disconnected");
        return { environment: { path: threadId === "thr_1" ? root : "/b", hostId: "host" } };
      },
    });
    const read = (id: string) => loadThreadFile(bb, id, "data.json");
    expect(await read("thr_1")).toEqual({ ok: false, error: "disconnected" });
    offline = false;
    expect(await Promise.all([read("thr_1"), read("thr_2")])).toEqual([
      { ok: true, value: 1 },
      { ok: true, value: 2 },
    ]);
    root = "/b";
    expect(await read("thr_1")).toEqual({ ok: true, value: 2 });
  });

  it("shares a preview renewal and drops a failed lease before retrying", async () => {
    const bb = fakeBb({});
    let leases = 0;
    Object.assign(bb.sdk.files, {
      createPreview: async () => {
        leases++;
        if (leases === 2) throw new Error("offline");
        return {
          baseUrl: "/lease-" + leases,
          expiresAtMs: Date.now() + (leases === 1 ? 1000 : 120_000),
        };
      },
    });
    const read = (file: string) => previewThreadVideo(bb, "thr_1", file);
    expect(await read("a.mp4")).toMatchObject({ url: "/lease-1/a.mp4" });
    expect(await Promise.all([read("b.mp4"), read("c.mp4")])).toEqual([
      { ok: false, error: "offline" },
      { ok: false, error: "offline" },
    ]);
    expect(await Promise.all([read("b.mp4"), read("c.mp4")])).toMatchObject([
      { url: "/lease-3/b.mp4" },
      { url: "/lease-3/c.mp4" },
    ]);
    expect(leases).toBe(3);
  });

  it("reads workspace-relative paths inside the workspace root", async () => {
    const reads: string[] = [];
    const bb = fakeBb({ [`${WORKSPACE}/bench/results.json`]: '[{"name":"a","ms":12}]' }, reads);
    expect(await loadThreadFile(bb, "thr_1", "bench/results.json")).toEqual({
      ok: true,
      value: [{ name: "a", ms: 12 }],
    });
    expect(reads).toEqual([`${WORKSPACE}|${WORKSPACE}/bench/results.json`]);
  });

  it("reads $BB_THREAD_STORAGE paths from the thread storage root", async () => {
    const bb = fakeBb({ [`${STORAGE}/sizes.csv`]: "file,lines\ncore.ts,652\n" });
    expect(await loadThreadFile(bb, "thr_1", "$BB_THREAD_STORAGE/sizes.csv")).toEqual({
      ok: true,
      value: [{ file: "core.ts", lines: 652 }],
    });
  });

  it("accepts absolute paths only inside the workspace, thread storage or /tmp", async () => {
    const bb = fakeBb({
      [`${STORAGE}/a.json`]: "1",
      "/tmp/report.json": "2",
      "/etc/passwd": "root",
    });
    expect(await loadThreadFile(bb, "thr_1", `${STORAGE}/a.json`)).toEqual({ ok: true, value: 1 });
    expect(await loadThreadFile(bb, "thr_1", "/tmp/report.json")).toEqual({ ok: true, value: 2 });
    expect(await loadThreadFile(bb, "thr_1", "/etc/passwd")).toMatchObject({ ok: false });
    expect(await loadThreadFile(bb, "thr_1", "/tmp/../etc/passwd")).toMatchObject({ ok: false });
    expect(await loadThreadFile(bb, "thr_1", "/tmpfoo/x.json")).toMatchObject({ ok: false });
  });

  it("refuses paths that climb out of their root", async () => {
    const reads: string[] = [];
    const bb = fakeBb({ "/work/secrets.json": "{}" }, reads);
    expect(await loadThreadFile(bb, "thr_1", "../secrets.json")).toMatchObject({ ok: false });
    expect(await loadThreadFile(bb, "thr_1", "$BB_THREAD_STORAGE/../../secret.json")).toMatchObject(
      { ok: false },
    );
    expect(reads).toEqual([]);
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

  it("lets a harness thread's attached checkout add only that checkout to the roots it reads", async () => {
    const { bb, reads } = harnessBb(async () => ({
      id: "env_tree",
      status: "ready",
      path: "/work/tree",
      hostId: "host_2",
    }));
    expect(await loadThreadFile(bb, "thr_1", "bench/results.json")).toEqual({
      ok: true,
      value: [1],
    });
    expect(await loadThreadFile(bb, "thr_1", "/work/tree/bench/results.json")).toEqual({
      ok: true,
      value: [1],
    });
    // The checkout's host gets no /tmp authority, and nothing else becomes readable.
    expect(await loadThreadFile(bb, "thr_1", "/tmp/report.json")).toMatchObject({ ok: false });
    expect(await loadThreadFile(bb, "thr_1", "/etc/passwd")).toMatchObject({ ok: false });
    expect(await loadThreadFile(bb, "thr_1", "$BB_THREAD_STORAGE/report.json")).toMatchObject({
      ok: false,
    });
    expect(new Set(reads.map((read) => read.split("|")[0]))).toEqual(new Set(["/work/tree"]));
  });

  it("says bb couldn't read a harness thread's work environment, rather than calling the path out of bounds", async () => {
    const { bb, reads } = harnessBb(async () => {
      throw new Error("503 Service Unavailable");
    });
    expect(await loadThreadFile(bb, "thr_1", "bench/results.json")).toEqual({
      ok: false,
      error: "BB couldn't read the environment this thread works in: 503 Service Unavailable",
    });
    expect(reads).toEqual([]);
  });

  it("says bb couldn't read a harness thread's work environment when previewing its video, issuing no preview", async () => {
    const { bb } = harnessBb(async () => {
      throw new Error("503 Service Unavailable");
    });
    const previews: unknown[] = [];
    Object.assign(bb.sdk, {
      files: {
        ...bb.sdk.files,
        createPreview: async (args: unknown) => (
          previews.push(args),
          { baseUrl: "/p", expiresAtMs: 0 }
        ),
      },
    });
    expect(await previewThreadVideo(bb, "thr_1", "demo/clip.mp4")).toEqual({
      ok: false,
      error: "BB couldn't read the environment this thread works in: 503 Service Unavailable",
    });
    expect(previews).toEqual([]);
  });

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

  it("waits for the thread's own checkout too, whose path bb may know before it holds anything", async () => {
    const reads: string[] = [];
    const bb = fakeBb({}, reads);
    const environment = { id: "env_1", status: "creating", path: WORKSPACE, hostId: "host_1" };
    Object.assign(bb.sdk.threads, {
      get: async () => ({ id: "thr_1", environmentId: "env_1", environment }),
    });
    expect(await loadThreadFile(bb, "thr_1", "bench/results.json")).toMatchObject({
      ok: false,
      pending: true,
    });
    expect(await loadThreadFile(bb, "thr_1", `${WORKSPACE}/bench/results.json`)).toMatchObject({
      ok: false,
      pending: true,
    });
    expect(reads).toEqual([]);
  });

  it("reports a missing file as a value, not a throw", async () => {
    expect(await loadThreadFile(fakeBb({}), "thr_1", "nope.json")).toEqual({
      ok: false,
      error: "file not found",
    });
  });
});

describe("loadThreadFile raw", () => {
  it("returns the text unparsed, without a byte-order mark", async () => {
    const bb = fakeBb({ [`${WORKSPACE}/cfg.json`]: '\uFEFF{"a": 1}\n' });
    expect(await loadThreadFile(bb, "thr_1", "cfg.json", { raw: true })).toEqual({
      ok: true,
      value: '{"a": 1}\n',
    });
    expect(await loadThreadFile(bb, "thr_1", "cfg.json")).toEqual({ ok: true, value: { a: 1 } });
  });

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
      undefined,
      undefined,
      (src) => loadThreadImage(bb, "thr_1", src),
    );
    expect(checked.ok).toBe(false);
    expect(checked.report).toContain(outside);
    expect(checked.report).toContain("only files in this thread's workspace");
    expect(reads.some((read) => read.includes(outside))).toBe(false);
  });

  it("accepts staged binary images but reports missing and oversized gallery images", async () => {
    const bb = fakeBb({
      [`${WORKSPACE}/shots/ok.png`]: { content: "iVBORw0KGgo=", encoding: "base64" },
      [`${WORKSPACE}/shots/large.png`]: {
        content: "iVBORw0KGgo=",
        encoding: "base64",
        sizeBytes: MAX_IMAGE_BYTES + 1,
      },
    });
    const check = (spec: string) =>
      checkSpec(
        spec,
        (request) => loadThreadFile(bb, "thr_1", request.path, request),
        undefined,
        undefined,
        (src) => loadThreadImage(bb, "thr_1", src),
      );
    expect((await check('Gallery(["shots/ok.png"])')).ok).toBe(true);
    const missing = await check('Gallery(["shots/missing.png"])');
    expect(missing.ok).toBe(false);
    expect(missing.report).toContain("file not found");
    const large = await check('Gallery(["shots/large.png"])');
    expect(large.ok).toBe(false);
    expect(large.report).toContain(`${MAX_IMAGE_BYTES}-byte limit`);
  });
});

describe("loadThreadImage", () => {
  it("returns workspace and thread-storage images as data URLs typed by extension", async () => {
    const bb = fakeBb({
      [`${WORKSPACE}/docs/shot.PNG`]: { content: "iVBORw0KGgo=", encoding: "base64" },
      [`${STORAGE}/chart.jpg`]: { content: "/9j/4AAQ", encoding: "base64" },
    });
    expect(await loadThreadImage(bb, "thr_1", "docs/shot.PNG")).toEqual({
      ok: true,
      dataUrl: "data:image/png;base64,iVBORw0KGgo=",
    });
    expect(await loadThreadImage(bb, "thr_1", "$BB_THREAD_STORAGE/chart.jpg")).toEqual({
      ok: true,
      dataUrl: "data:image/jpeg;base64,/9j/4AAQ",
    });
  });

  it("encodes SVG that arrives as text", async () => {
    const svg = '<svg xmlns="http://www.w3.org/2000/svg"/>';
    const bb = fakeBb({ [`${WORKSPACE}/icon.svg`]: svg });
    expect(await loadThreadImage(bb, "thr_1", "icon.svg")).toEqual({
      ok: true,
      dataUrl: `data:image/svg+xml;base64,${Buffer.from(svg).toString("base64")}`,
    });
  });

  it("refuses files outside the workspace and thread storage", async () => {
    const reads: string[] = [];
    const bb = fakeBb({ "/etc/logo.png": { content: "AA==", encoding: "base64" } }, reads);
    expect(await loadThreadImage(bb, "thr_1", "/etc/logo.png")).toMatchObject({ ok: false });
    expect(await loadThreadImage(bb, "thr_1", "../../etc/logo.png")).toMatchObject({ ok: false });
    expect(await loadThreadImage(bb, "thr_1", "$BB_THREAD_STORAGE/../../logo.png")).toMatchObject({
      ok: false,
    });
    expect(reads).toEqual([]);
  });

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

  it("falls back to /tmp as written where there is no /private/tmp", async () => {
    const reads: string[] = [];
    const bb = fakeBb({ "/tmp/rs/shot.png": { content: "AA==", encoding: "base64" } }, reads);
    expect(await loadThreadImage(bb, "thr_1", "/tmp/rs/shot.png")).toMatchObject({ ok: true });
    expect(reads).toEqual(["/private/tmp|/private/tmp/rs/shot.png", "/tmp|/tmp/rs/shot.png"]);
  });

  it("only reads allowed image types", async () => {
    const reads: string[] = [];
    const bb = fakeBb(
      { [`${WORKSPACE}/page.html`]: "<script></script>", [`${WORKSPACE}/x.bmp`]: "BM" },
      reads,
    );
    for (const path of ["page.html", "x.bmp", "logo"]) {
      expect(await loadThreadImage(bb, "thr_1", path)).toMatchObject({
        ok: false,
        error: expect.stringContaining("png"),
      });
    }
    expect(reads).toEqual([]);
  });

  it("caps images at 5 MB and reports missing files", async () => {
    const bb = fakeBb({
      [`${WORKSPACE}/big.webp`]: {
        content: "AA==",
        encoding: "base64",
        sizeBytes: MAX_IMAGE_BYTES + 1,
      },
    });
    expect(await loadThreadImage(bb, "thr_1", "big.webp")).toMatchObject({
      ok: false,
      error: expect.stringContaining("limit"),
    });
    expect(await loadThreadImage(bb, "thr_1", "gone.avif")).toEqual({
      ok: false,
      error: "file not found",
    });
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
