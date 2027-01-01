import { experimental_BbHttpError } from "@get-bb/plugin-sdk";
import { posix as path } from "node:path";
import { describe, expect, it } from "vite-plus/test";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import plugin, {
  MAX_PREVIEW_BYTES,
  requireRelativePreviewFile,
  resolveContainedPreviewPath,
} from "./server";

const ROOT = "/workspace/project";
const HOST_ID = "host_1";

function threadWithEnv(overrides?: { path?: string | null; hostId?: string }) {
  return {
    id: "thr_1",
    environment: {
      id: "env_1",
      hostId: overrides?.hostId ?? HOST_ID,
      path: overrides && "path" in overrides ? overrides.path : ROOT,
    },
  };
}

async function load(sdk: {
  threads?: {
    get?: (args: unknown) => unknown;
    storageLocation?: (args: unknown) => unknown;
  };
  environments?: { get: (args: unknown) => unknown };
  files?: { read: (args: unknown) => unknown };
}) {
  const host = createFakePluginHost({
    pluginId: "t3-inline-vis",
    sdk,
  });
  await plugin(host.bb);
  return host;
}

describe("requireRelativePreviewFile", () => {
  it("rejects absolute, traversal, and unsupported paths", () => {
    expect(() => requireRelativePreviewFile("/etc/passwd.html")).toThrow(/source-relative/);
    expect(() => requireRelativePreviewFile("../secret.html")).toThrow(/traversal|escape/);
    expect(() => requireRelativePreviewFile("..\\secret.html")).toThrow();
    expect(() => requireRelativePreviewFile("charts/../secret.html")).toThrow(/traversal/);
    expect(() => requireRelativePreviewFile("demo.txt")).toThrow(/\.html/);
    expect(() => requireRelativePreviewFile("notes.mdx")).toThrow(/\.md/);
    expect(() => requireRelativePreviewFile("")).toThrow(/non-empty/);
  });
});

describe("resolveContainedPreviewPath", () => {
  it("rejects resolved paths outside the root", () => {
    expect(() => resolveContainedPreviewPath(ROOT, "../outside.html")).toThrow(/escape/);
    expect(() =>
      resolveContainedPreviewPath(
        String.raw`C:\Users\fixture\project`,
        String.raw`..\outside.html`,
      ),
    ).toThrow(/escape/);
    expect(() =>
      resolveContainedPreviewPath(
        String.raw`\\fixture-host\bb-data\thread-storage\thr_test`,
        String.raw`..\outside.html`,
      ),
    ).toThrow(/escape/);
  });
});

describe("preparePreview rpc", () => {
  it("requires a live environment path and hostId", async () => {
    const { harness } = await load({
      threads: {
        get: () => threadWithEnv({ path: null }),
      },
      files: { read: () => ({ content: "<p>x</p>", contentEncoding: "utf8" }) },
    });
    await expect(
      harness.callRpc("preparePreview", {
        threadId: "thr_1",
        embedAssets: false,
        file: "demo.html",
      }),
    ).rejects.toThrow(/no folder path/);
  });

  it("reads thread storage without resolving the workspace", async () => {
    const storageRootPath = "/thread-storage/thr_1";
    const { harness } = await load({
      threads: {
        storageLocation: (args) => {
          expect(args).toEqual({ threadId: "thr_1" });
          return { hostId: HOST_ID, storageRootPath };
        },
      },
      files: {
        read: (args) => {
          expect(args).toEqual({
            path: path.resolve(storageRootPath, "reports/result.html"),
            rootPath: storageRootPath,
            hostId: HOST_ID,
          });
          return {
            content: "<p>héllo ✓</p>",
            contentEncoding: "utf8",
            sizeBytes: 18,
            sha256: "abc",
          };
        },
      },
    });

    const result = await harness.callRpc("preparePreview", {
      threadId: "thr_1",
      embedAssets: false,
      file: "reports/result.html",
      source: "thread-storage",
    });
    expect(result).toEqual({
      kind: "html",
      file: "reports/result.html",
      source: "thread-storage",
      target: {
        kind: "thread-storage",
        threadId: "thr_1",
        path: "reports/result.html",
      },
      url: "/api/v1/threads/thr_1/thread-storage/files/reports/result.html",
      content: "<p>héllo ✓</p>",
      sha256: "ad344ed9c56c098c1c6ca20793a161ddde1618a84c6a051d71fcfdf6f3a5f7ff",
    });
    expect(harness.sdk.callsTo("threads.storageLocation")).toHaveLength(1);
    expect(harness.sdk.callsTo("threads.get")).toHaveLength(0);
    expect(harness.sdk.callsTo("files.read")).toHaveLength(1);
  });

  it("maps missing files and rejects non-utf8 or oversized content", async () => {
    const missingHost = await load({
      threads: { get: () => threadWithEnv() },
      files: {
        read: () => {
          throw new experimental_BbHttpError({
            status: 404,
            code: null,
            message: "not found",
            body: null,
          });
        },
      },
    });
    await expect(
      missingHost.harness.callRpc("preparePreview", {
        threadId: "thr_1",
        embedAssets: false,
        file: "gone.html",
      }),
    ).resolves.toEqual({ kind: "not-found", file: "gone.html" });

    const binaryHost = await load({
      threads: { get: () => threadWithEnv() },
      files: {
        read: () => ({
          content: "????",
          contentEncoding: "base64",
          sizeBytes: 4,
        }),
      },
    });
    await expect(
      binaryHost.harness.callRpc("preparePreview", {
        threadId: "thr_1",
        embedAssets: false,
        file: "bin.html",
      }),
    ).rejects.toThrow(/UTF-8/);

    const hugeHost = await load({
      threads: { get: () => threadWithEnv() },
      files: {
        read: () => ({
          content: "",
          contentEncoding: "utf8",
          sizeBytes: MAX_PREVIEW_BYTES + 1,
        }),
      },
    });
    await expect(
      hugeHost.harness.callRpc("preparePreview", {
        threadId: "thr_1",
        embedAssets: false,
        file: "big.html",
      }),
    ).rejects.toThrow(/too large/);
  });

  function pageWithSiblingImage() {
    return load({
      threads: { get: () => threadWithEnv() },
      files: {
        read: (args) => {
          const { path: file } = args as { path: string };
          if (file === path.resolve(ROOT, "demo/index.html")) {
            return {
              content: '<img src="shot.png"><img src="../../outside.png">',
              contentEncoding: "utf8",
              sizeBytes: 50,
              sha256: "abc",
            };
          }
          return {
            content: Buffer.from("png").toString("base64"),
            contentEncoding: "base64",
            mimeType: "image/png",
            sizeBytes: 3,
            sha256: "def",
          };
        },
      },
    });
  }

  it("inlines sibling assets so the sandboxed frame needs no session to load them", async () => {
    const { harness } = await pageWithSiblingImage();

    const result = await harness.callRpc("preparePreview", {
      threadId: "thr_1",
      embedAssets: true,
      file: "demo/index.html",
    });

    expect(result).toMatchObject({
      kind: "html",
      content: `<img src="data:image/png;base64,${Buffer.from("png").toString("base64")}"><img src="../../outside.png">`,
    });
    expect(harness.sdk.callsTo("files.read")).toEqual([
      [
        expect.objectContaining({
          path: path.resolve(ROOT, "demo/index.html"),
        }),
      ],
      [
        {
          path: path.resolve(ROOT, "demo/shot.png"),
          rootPath: ROOT,
          hostId: HOST_ID,
        },
      ],
    ]);
  });
});

describe("inlineAssets", () => {
  it("reads a workspace page's assets from its environment root", async () => {
    const { harness } = await load({
      environments: {
        get: (args) => {
          expect(args).toEqual({ environmentId: "env_1" });
          return { id: "env_1", hostId: HOST_ID, path: ROOT };
        },
      },
      files: {
        read: () => ({
          content: "body{}",
          contentEncoding: "utf8",
          mimeType: "text/css",
          sizeBytes: 6,
          sha256: "abc",
        }),
      },
    });

    const result = await harness.callRpc("inlineAssets", {
      target: {
        kind: "workspace",
        environmentId: "env_1",
        path: "site/a.html",
      },
      content: '<link rel="stylesheet" href="a.css">',
    });

    expect(result).toEqual({
      content: `<link rel="stylesheet" href="data:text/css;charset=utf-8;base64,${Buffer.from("body{}").toString("base64")}">`,
    });
    expect(harness.sdk.callsTo("files.read")).toEqual([
      [
        {
          path: path.resolve(ROOT, "site/a.css"),
          rootPath: ROOT,
          hostId: HOST_ID,
        },
      ],
    ]);
  });

  it("rejects a page path that escapes its source before resolving it", async () => {
    const { harness } = await load({
      threads: {
        storageLocation: () => ({ hostId: HOST_ID, storageRootPath: "/s" }),
      },
      files: { read: () => ({ content: "", contentEncoding: "utf8" }) },
    });

    await expect(
      harness.callRpc("inlineAssets", {
        target: {
          kind: "thread-storage",
          threadId: "thr_1",
          path: "../x.html",
        },
        content: '<img src="a.png">',
      }),
    ).rejects.toThrow(/traversal|escape/);
    expect(harness.sdk.calls).toHaveLength(0);
  });
});
