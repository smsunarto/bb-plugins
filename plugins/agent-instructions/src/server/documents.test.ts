import { afterEach, expect, test } from "vite-plus/test";
import { createFakePluginHost, makeHostResponse } from "@get-bb/plugin-sdk/testing";
import { experimental_createHostEntryHarness } from "@get-bb/plugin-sdk/testing/host";
import { mkdtemp, mkdir, writeFile, readFile, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { createHash } from "node:crypto";
import plugin from "./server.ts";
import hostEntry from "../host.ts";
import { hostContract } from "../contract/host.ts";
import { documentBoundary } from "../core/document-paths.ts";
const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const dispose of cleanup.splice(0).reverse()) await dispose();
});
const hash = (s: string) => createHash("sha256").update(s).digest("hex");
async function setup() {
  const root = await mkdtemp(join(tmpdir(), "instruction-files-"));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  const machine = experimental_createHostEntryHarness(hostEntry);
  cleanup.push(() => machine.experimental_dispose());
  let sourcePath = root;
  let connected = true;
  const writes: unknown[] = [];
  const project = () => ({
    id: "project",
    name: "Project",
    kind: "standard" as const,
    gitRemoteUrl: null,
    createdAt: 1,
    updatedAt: 1,
    sources: [
      {
        id: "source",
        projectId: "project",
        type: "local_path" as const,
        hostId: "host",
        path: sourcePath,
        isDefault: true,
        createdAt: 1,
        updatedAt: 1,
      },
    ],
  });
  const { bb, harness } = createFakePluginHost({
    pluginId: "agent-instructions",
    experimental_callHostRpc: (call) =>
      machine.experimental_call("inspectPath", hostContract.inspectPath.input.parse(call.input)),
    sdk: {
      projects: { list: async () => [project()], get: async () => project() },
      hosts: {
        list: async () => [makeHostResponse({ id: "host" })],
        get: async () => ({
          ...makeHostResponse({ id: "host", status: connected ? "connected" : "disconnected" }),
          connectMachineId: null,
          threadStorageRootPath: null,
        }),
      },
      files: {
        read: async ({ path }) => {
          const content = await readFile(path, "utf8");
          return {
            path,
            content,
            contentEncoding: "utf8",
            sha256: hash(content),
            sizeBytes: Buffer.byteLength(content),
          };
        },
        mkdir: async ({ path }) => {
          await mkdir(path, { recursive: true });
          return { path };
        },
        write: async (args) => {
          writes.push(args);
          let current: string | null = null;
          try {
            current = hash(await readFile(args.path, "utf8"));
          } catch {
            /* Missing is create-only. */
          }
          if (current !== args.expectedSha256)
            return { outcome: "conflict", currentSha256: current };
          if (args.createParents) await mkdir(dirname(args.path), { recursive: true });
          await writeFile(args.path, args.content);
          return {
            outcome: "written",
            sha256: hash(args.content),
            sizeBytes: Buffer.byteLength(args.content),
          };
        },
        listPaths: async () => ({
          paths: [
            { path: "example/SKILL.md", kind: "file", name: "SKILL.md", score: 0, positions: [] },
            {
              path: "example/references/guide.md",
              kind: "file",
              name: "guide.md",
              score: 0,
              positions: [],
            },
            {
              path: "example/references/settings.json",
              kind: "file",
              name: "settings.json",
              score: 0,
              positions: [],
            },
          ],
          truncated: true,
        }),
      },
    },
  });
  await plugin(bb);
  cleanup.push(() => harness.lifecycle.dispose());
  const source = {
    projectId: "project",
    sourceId: "source",
    hostId: "host",
    rootPath: root,
  };
  async function put(path: string, content: string) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), content);
  }
  return {
    root,
    harness,
    put,
    source,
    writes,
    call: harness.behavior.callRpc.bind(harness.behavior),
    relocate: () => {
      sourcePath += "-moved";
    },
    offline: () => {
      connected = false;
    },
  };
}
test("rejects paths outside authored roots and symlinks inside the checkout", async () => {
  const f = await setup();
  expect(documentBoundary(".agents/skills/x/../../secret.md")).toBeNull();
  await expect(f.call("readDocument", { ...f.source, path: "package.json" })).rejects.toThrow(
    "authored directory",
  );
  await f.put("private.md", "secret");
  await symlink(join(f.root, "private.md"), join(f.root, "AGENTS.md"));
  await expect(
    f.call("saveDocument", {
      ...f.source,
      path: "AGENTS.md",
      content: "bad",
      expectedSha256: hash("secret"),
    }),
  ).rejects.toThrow("Linked files");
  expect(f.writes).toHaveLength(0);
});
test("a generated file cannot be overwritten", async () => {
  const f = await setup();
  await f.put("AGENTS.md", "<!-- generated by renderer -->\noriginal");
  await expect(
    f.call("saveDocument", {
      ...f.source,
      path: "AGENTS.md",
      content: "bad",
      expectedSha256: hash("<!-- generated by renderer -->\noriginal"),
    }),
  ).rejects.toThrow("Generated file");
});
