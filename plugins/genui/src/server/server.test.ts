import { createHash } from "node:crypto";
import { brotliDecompressSync } from "node:zlib";
import {
  createFakePluginHost,
  makePluginAgentConfigurationContext,
  makeThreadResponse,
} from "@get-bb/plugin-sdk/testing";
import { describe, expect, it, onTestFinished, vi } from "vite-plus/test";
import { keptTag } from "../contract/tags";
import plugin from "./server";

it("serves the same pinned player with and without Brotli and revalidates each variant", async () => {
  const host = createFakePluginHost({ pluginId: "genui" });
  onTestFinished(() => host.harness.lifecycle.dispose());
  await plugin(host.bb);
  const request = (encoding: string, etag?: string) =>
    host.harness.behavior.fetchHttp("GET", "/video-player.js", {
      headers: { "accept-encoding": encoding, ...(etag ? { "if-none-match": etag } : {}) },
    });
  const plain = await request("br;q=0, gzip");
  const original = new Uint8Array(await plain.arrayBuffer());
  expect(createHash("sha256").update(original).digest("hex")).toBe(
    "ce9c657ac38829dda218150ec1173edff93e3e58c43543a7307c7eb640ca4ed5",
  );
  expect(plain.headers.has("content-encoding")).toBe(false);
  const compressed = await request("gzip, br, zstd", plain.headers.get("etag")!);
  expect(compressed.status).toBe(200);
  expect(compressed.headers.get("content-encoding")).toBe("br");
  const bytes = new Uint8Array(await compressed.arrayBuffer());
  expect(bytes.length).toBeLessThan(original.length / 4);
  expect(brotliDecompressSync(bytes).equals(original)).toBe(true);
  for (const response of [plain, compressed]) {
    const etag = response.headers.get("etag");
    expect(etag).toBeTruthy();
    expect(response.headers.get("vary")).toBe("Accept-Encoding");
    const cached = await request(response.headers.get("content-encoding") ?? "identity", etag!);
    expect(cached.status).toBe(304);
    expect(cached.headers.get("etag")).toBe(etag);
    expect(cached.body).toBeNull();
  }
});

describe("zero-argument calls", () => {
  it("accept null, nothing, or an empty object", async () => {
    const host = createFakePluginHost({ pluginId: "genui" });
    // Disposing removes the fake host's storage dir.
    onTestFinished(() => host.harness.lifecycle.dispose());
    await plugin(host.bb);
    for (const input of [null, undefined, {}]) {
      expect(await host.harness.behavior.callRpc("gallery_list", input as never)).toMatchObject({
        names: expect.any(Array),
        sources: expect.any(Object),
      });
      expect(await host.harness.behavior.callRpc("sketch_font", input as never)).toMatchObject({
        dataUrl: expect.stringMatching(/^data:/),
      });
    }
  });
});

describe("the plugin's settings", () => {
  it("lists Animations, on by default, beside Web lookups and Repair broken UI", async () => {
    const host = createFakePluginHost({ pluginId: "genui" });
    // Disposing removes the fake host's storage dir.
    onTestFinished(() => host.harness.lifecycle.dispose());
    await plugin(host.bb);
    expect(host.harness.registrations.settingsDescriptors).toMatchObject({
      animations: { type: "boolean", label: "Animations", default: true },
      webLookups: { type: "boolean", label: "Web lookups", default: true },
      uiRepair: { type: "boolean", label: "Repair broken UI", default: true },
    });
  });
});

it("check_ui accepts a running Handoff and its unfinished work", async () => {
  const host = createFakePluginHost({ pluginId: "genui" });
  onTestFinished(() => host.harness.lifecycle.dispose());
  await plugin(host.bb);
  const result = await host.harness.behavior.callAgentTool("check_ui", {
    spec: `Card("Paper components — in progress", [
  Handoff("Migrate Studio App’s components to Paper components", status: "in_progress", tried: [
    {text: "Backed up the file", status: "done"},
    {text: "Inputs, Field, Choices", status: "in_progress"}
  ]),
  Acceptance([{name: "Button pilot", status: "passed", method: "...", note: "..."}])
])`,
  });
  expect(result).toMatchObject({ isError: false });
  expect(JSON.stringify(result)).toContain("In progress");
  expect(JSON.stringify(result)).toContain("▶️ Inputs, Field, Choices");
});

it("bb genui ask passes the model and reasoning level it was given, and neither when left out", async () => {
  const spawned: Record<string, unknown>[] = [];
  const host = createFakePluginHost({
    pluginId: "genui",
    sdk: {
      threads: {
        get: async () => makeThreadResponse({ id: "thr_parent" }),
        spawn: async (input) => {
          spawned.push(input as unknown as Record<string, unknown>);
          return makeThreadResponse({ id: "thr_trial" });
        },
      },
    },
  });
  onTestFinished(() => host.harness.lifecycle.dispose());
  await plugin(host.bb);
  const ask = (...options: string[]) =>
    host.harness.runCli(["ask", "Plan a day", ...options], { threadId: "thr_parent" });
  expect((await ask("--model", "opus", "--reasoning", "low")).exitCode).toBe(0);
  expect((await ask()).exitCode).toBe(0);
  expect(spawned).toMatchObject([
    { model: "opus", reasoningLevel: "low" },
    { prompt: "Plan a day" },
  ]);
  expect(spawned[1]).toMatchObject({ model: undefined, reasoningLevel: undefined });
});

describe("check_ui local images", () => {
  it("rejects inaccessible evidence before publishing, and accepts a storage copy", async () => {
    const host = createFakePluginHost({
      pluginId: "genui",
      sdk: {
        threads: {
          get: async () => ({
            id: "thr_1",
            environment: { path: "/work/repo", hostId: "checkout-host" },
          }),
          storageLocation: async () => ({
            storageRootPath: "/storage/thr_1",
            hostId: "storage-host",
          }),
        },
        files: {
          read: async ({ path, hostId }) => {
            expect(hostId).toBe("storage-host");
            if (path.endsWith("/missing.png"))
              throw Object.assign(new Error("missing"), { status: 404 });
            return { path, content: "AA==", contentEncoding: "base64", sizeBytes: 1, sha256: "x" };
          },
        },
      },
    });
    // Disposing removes the fake host's storage dir.
    onTestFinished(() => host.harness.lifecycle.dispose());
    try {
      await plugin(host.bb);
      const check = async (src: string) => {
        const result = await host.harness.behavior.callAgentTool("check_ui", {
          spec: `Card("Evidence", [Image(${JSON.stringify(src)})])`,
        });
        if (typeof result === "string") throw new Error(result);
        return result;
      };
      const denied = await check(
        "/home/codex/scratch/evidence/ram1328-runtime/before-after-1920-crop.png",
      );
      expect(denied.isError).toBe(true);
      expect(JSON.stringify(denied)).toContain("$BB_THREAD_STORAGE");
      expect((await check("$BB_THREAD_STORAGE/before-after.png")).isError).toBe(false);
      expect((await check("$BB_THREAD_STORAGE/missing.png")).isError).toBe(true);
    } finally {
      await host.harness.lifecycle.dispose();
    }
  });
});

it("streams video through a confined SDK lease and renews it without reading bytes", async () => {
  let leases = 0;
  let livesMs = 3600_000;
  const host = createFakePluginHost({
    pluginId: "genui",
    sdk: {
      threads: {
        get: async () => ({
          id: "thr_1",
          environment: { path: "/work/repo", hostId: "checkout-host" },
        }),
        storageLocation: async () => ({
          storageRootPath: "/storage/thr_1",
          hostId: "storage-host",
        }),
      },
      files: {
        createPreview: async ({ hostId, rootPath }) => {
          expect(hostId).toBe("storage-host");
          expect(rootPath).toBe("/storage/thr_1");
          return {
            baseUrl: `/api/v1/file-previews/lease-${++leases}`,
            expiresAtMs: Date.now() + livesMs,
          };
        },
        read: async () => {
          throw new Error("Video must not transfer whole files through RPC");
        },
      },
    },
  });
  // Disposing removes the fake host's storage dir.
  onTestFinished(() => host.harness.lifecycle.dispose());
  try {
    await plugin(host.bb);
    const preview = (path: string) =>
      host.harness.behavior.callRpc("load_video", { threadId: "thr_1", path });
    livesMs = 30_000;
    await preview("$BB_THREAD_STORAGE/demo clip.mp4");
    expect(leases).toBe(1);
    // That one is about to expire.
    livesMs = 3600_000;
    expect(await preview("$BB_THREAD_STORAGE/demo clip.mp4")).toMatchObject({
      ok: true,
      url: "/api/v1/file-previews/lease-2/demo%20clip.mp4",
      owned: false,
    });
    await preview("$BB_THREAD_STORAGE/other.mp4");
    expect(leases).toBe(2);
    for (const path of [
      "/tmp/clip.mp4",
      "../clip.mp4",
      "$BB_THREAD_STORAGE/../../clip.mp4",
      "https://example.com/clip.mp4",
    ]) {
      expect(await preview(path)).toMatchObject({ ok: false });
    }
    expect(leases).toBe(2);
    const player = await host.harness.behavior.fetchHttp("GET", "/video-player.js");
    expect(player.status).toBe(200);
    expect(player.headers.get("content-type")).toContain("javascript");
    expect(await player.text()).toContain("video-skin");
  } finally {
    await host.harness.lifecycle.dispose();
  }
});

const BROKEN =
  'Here are the options.\n\n```ui\nCard("Ok", [Text("fine")])\n```\n\n```ui\nCard("Plan", [Choice("Plan", ["Basic", "Pro"])])\n```';

describe("threads that get the UI instructions, tools and repairs", () => {
  type Context = Parameters<typeof makePluginAgentConfigurationContext>[0];

  /** What an agent session on this thread gets, and how many repairs a broken reply on it asks for. */
  async function given(context: Context) {
    const host = createFakePluginHost({
      pluginId: "genui",
      sdk: {
        threads: {
          events: {
            list: async () => [{ type: "turn/completed", data: { status: "completed" } }],
          },
          send: async () => ({ ok: true }),
        },
      },
    });
    // Disposing removes the fake host's storage dir.
    onTestFinished(() => host.harness.lifecycle.dispose());
    await plugin(host.bb);
    const { tools, instructions } = await host.harness.resolveAgentConfiguration(
      makePluginAgentConfigurationContext(context),
    );
    await host.harness.emitThreadEvent("thread.idle", {
      thread: makeThreadResponse({ id: "thr_asked" }),
      lastAssistantText: BROKEN,
    });
    return {
      tools: tools.map((tool) => tool.name).sort(),
      instructed: Boolean(instructions),
      repairs: host.harness.inspection.sdk.callsTo("threads.send").length,
    };
  }

  const ALL = {
    tools: ["check_ui", "preview_ui", "render_ui", "ui_examples", "ui_state"],
    instructed: true,
    repairs: 1,
  };
  const NONE = { tools: [], instructed: false, repairs: 0 };
  const root = { id: "thr_asked", parentThreadId: null };
  const child = { id: "thr_asked", parentThreadId: "thr_parent" };
  const from = (pluginId: string | null) => ({ kind: null, pluginId });

  it.each<[string, Context]>([
    ["bb's New thread page", { thread: root, origin: from(null) }],
    ["the New thread popup", { thread: root, origin: from("t3-composer") }],
    ["bb's side chat", { thread: root, origin: { kind: "fork", pluginId: "side-chat" } }],
    // Captain writes this mark into GenUI's metadata: `markPersonFacing` in plugins/captain.
    [
      "a Captain",
      { thread: root, origin: from("captain"), pluginMetadata: { audience: "person" } },
    ],
  ])("include one from %s", async (_name, context) => {
    expect(await given(context)).toEqual(ALL);
  });

  it.each<[string, Context]>([
    ["a Captain without the mark", { thread: root, origin: from("captain") }],
    ["Captain crew", { thread: child, origin: from("captain") }],
    ["a SlopCop review", { thread: root, origin: from("slopcop") }],
    ["an automation run", { thread: root, origin: from("automations") }],
    ["a Source Control fix", { thread: root, origin: from("source-control") }],
    ["a Linear session", { thread: root, origin: from("linear-agent") }],
    ["a dispatched task", { thread: root, origin: from("scott-tasks") }],
    ["a subthread", { thread: child, origin: from(null) }],
    ["a child of a popup thread", { thread: child, origin: from("t3-composer") }],
  ])("leave out %s", async (_name, context) => {
    expect(await given(context)).toEqual(NONE);
  });
});

describe("repairing a reply whose UI block fails", () => {
  const FIXED = 'Fixed.\n\n```ui\n$plan = ""\nCard("Plan", [Choice($plan, ["Basic", "Pro"])])\n```';

  async function setup(
    turnStatus: "completed" | "interrupted" = "completed",
    { failSends = 0 }: { failSends?: number } = {},
  ) {
    let failures = failSends;
    const host = createFakePluginHost({
      pluginId: "genui",
      sdk: {
        threads: {
          events: {
            list: async () => [{ type: "turn/completed", data: { status: turnStatus } }],
          },
          send: async () => {
            if (failures-- > 0) throw new Error("bb is restarting");
            return { ok: true };
          },
        },
      },
    });
    // Disposing removes the fake host's storage dir.
    onTestFinished(() => host.harness.lifecycle.dispose());
    await plugin(host.bb);
    const person = makePluginAgentConfigurationContext({
      thread: { id: "thr_person", parentThreadId: null },
    });
    await host.harness.resolveAgentConfiguration(person);
    // A `bb genui ask` trial: a person reads it, but its reply stays as written.
    await host.harness.resolveAgentConfiguration(
      makePluginAgentConfigurationContext({
        thread: { id: "thr_trial", parentThreadId: "thr_person" },
        pluginMetadata: { audience: "person", trial: true },
      }),
    );
    const idle = (text: string | null, id = "thr_person") =>
      host.harness.emitThreadEvent("thread.idle", {
        thread: makeThreadResponse({ id }),
        lastAssistantText: text,
      });
    const sent = () =>
      host.harness.inspection.sdk.callsTo("threads.send") as [
        { threadId: string; mode: string; input: { text: string; visibility?: string }[] },
      ][];
    return { host, idle, sent };
  }

  it("asks the agent, agent-only, to resend the broken block with its errors", async () => {
    const { host, idle, sent } = await setup();
    try {
      await idle(BROKEN);
      expect(sent()).toHaveLength(1);
      const [[request]] = sent();
      expect(request).toMatchObject({ threadId: "thr_person", mode: "start" });
      expect(request.input).toHaveLength(1);
      expect(request.input[0]!.visibility).toBe("agent-only");
      expect(request.input[0]!.text).toContain("Block 2:");
      expect(request.input[0]!.text).toContain("`Choice` value must be a state variable");
      expect(request.input[0]!.text).not.toContain("Block 1:");
    } finally {
      await host.harness.lifecycle.dispose();
    }
  });

  it("asks once per reply, never about the reply to its own request, and again for a later broken reply", async () => {
    const { host, idle, sent } = await setup();
    try {
      await idle(BROKEN);
      await idle(BROKEN); // the same idle delivered twice
      expect(sent()).toHaveLength(1);
      await idle(BROKEN.replace("Here are", "Still")); // the answer to the request, still broken
      expect(sent()).toHaveLength(1);
      await idle(BROKEN.replace("Here are", "Next")); // a later reply
      expect(sent()).toHaveLength(2);
    } finally {
      await host.harness.lifecycle.dispose();
    }
  });

  it("treats the next reply after a request as its answer, even an empty one, and ignores its idle delivered again", async () => {
    const LATER = BROKEN.replace("Here are", "Later");
    const R2 = BROKEN.replace("Here are", "Still");
    const empty = await setup();
    try {
      await empty.idle(BROKEN);
      await empty.idle(null); // the repair turn ended with no text
      await empty.idle(LATER);
      expect(empty.sent()).toHaveLength(2);
    } finally {
      await empty.host.harness.lifecycle.dispose();
    }
    const again = await setup();
    try {
      await again.idle(BROKEN);
      await again.idle(R2); // the answer, still broken
      await again.idle(R2); // its idle delivered again
      expect(again.sent()).toHaveLength(1);
    } finally {
      await again.host.harness.lifecycle.dispose();
    }
  });

  it("asks about the next broken reply when a request could not be sent", async () => {
    const { host, idle, sent } = await setup("completed", { failSends: 1 });
    try {
      await idle(BROKEN);
      await idle(BROKEN.replace("Here are", "Next"));
      expect(sent()).toHaveLength(2);
    } finally {
      await host.harness.lifecycle.dispose();
    }
  });

  it("returns before hashing or reading storage for a reply without a ```ui block once the thread's state is known", async () => {
    const { host, idle, sent } = await setup();
    try {
      const reads = vi.spyOn(host.bb.storage.kv, "get");
      await idle("First reply."); // the thread's state, read once
      expect(reads).toHaveBeenCalledTimes(1);
      await idle("No blocks here.");
      await idle(null);
      await idle("A ```ui mention inline, not a fence.");
      expect(reads).toHaveBeenCalledTimes(1);
      await idle(BROKEN);
      expect(reads).toHaveBeenCalledTimes(2);
      expect(sent()).toHaveLength(1);
      // A repair is pending: its answer is read even without a block.
      await idle("Done, fixed.");
      expect(reads).toHaveBeenCalledTimes(3);
      await idle("Nothing else.");
      expect(reads).toHaveBeenCalledTimes(3);
      await idle(BROKEN.replace("Here are", "Later"));
      expect(sent()).toHaveLength(2);
    } finally {
      await host.harness.lifecycle.dispose();
    }
  });

  it("reads a repair asked before a restart, so its answer is never repaired", async () => {
    const { host, idle, sent } = await setup();
    try {
      await host.bb.storage.kv.set("repair:thr_person", { asked: "an earlier process's reply" });
      await idle("Here it is, fixed."); // the answer, though it holds no block
      expect(await host.bb.storage.kv.get("repair:thr_person")).toMatchObject({
        answered: expect.any(String),
      });
      await idle(BROKEN);
      expect(sent()).toHaveLength(1);
    } finally {
      await host.harness.lifecycle.dispose();
    }
  });

  it("leaves working replies, other agents' threads, stopped turns and the setting off alone", async () => {
    const { host, idle, sent } = await setup();
    try {
      await idle(FIXED);
      await idle("No blocks here.");
      await idle(null);
      await idle('Cut off.\n\n```ui\nCard("Plan", [Choice(');
      await idle(BROKEN, "thr_spawned_by_agent");
      await idle(BROKEN, "thr_trial");
      expect(host.harness.inspection.sdk.calls).toEqual([]);
      await host.harness.behavior.setSettings({ uiRepair: false });
      await idle(BROKEN);
      expect(sent()).toEqual([]);
    } finally {
      await host.harness.lifecycle.dispose();
    }
    const stopped = await setup("interrupted");
    try {
      await stopped.idle(BROKEN);
      expect(stopped.sent()).toEqual([]);
    } finally {
      await stopped.host.harness.lifecycle.dispose();
    }
  });
});

it("stops the count it started, and the read under it, when the plugin unloads", async () => {
  let reading: AbortSignal | undefined;
  const { bb, harness } = createFakePluginHost({
    pluginId: "genui",
    sdk: {
      threads: {
        list: ({ signal }) =>
          new Promise((_, reject) => {
            reading = signal;
            signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
          }),
      },
    },
  });
  await plugin(bb);
  // The page's own call ends at once: nobody waits for the count.
  await expect(harness.behavior.callRpc("usage_stats", null)).resolves.toMatchObject({
    report: null,
  });
  await expect.poll(() => reading).toBeDefined();
  expect(reading?.aborted).toBe(false);
  await harness.lifecycle.dispose();
  expect(reading?.aborted).toBe(true);
});

it("has a block's other copies read what Refresh replaced", async () => {
  let reachable = true;
  const { bb, harness } = createFakePluginHost({
    pluginId: "genui",
    sdk: {
      threads: {
        get: async () => ({
          id: "thr_abcdefghij",
          environmentId: "env_abcdefghij",
          deletedAt: null,
        }),
      },
      environments: {
        get: async () => ({
          id: "env_abcdefghij",
          status: "ready",
          isGitRepo: true,
          mergeBaseBranch: null,
          defaultBranch: "main",
        }),
      },
      plugins: {
        callRpc: async () => {
          if (!reachable) throw new Error("m1 is offline");
          return {
            ok: true,
            value: {
              state: "read",
              head: { kind: "branch", name: "feat", sha: "f".repeat(40) },
              defaultBranch: "main",
              base: "main",
              uncommitted: { files: 0, additions: 0, deletions: 0 },
              mergeBase: { ahead: 0, behind: 0, commits: [] },
            },
          };
        },
      },
    } as never,
  });
  onTestFinished(() => harness.lifecycle.dispose());
  await plugin(bb);
  const told = harness.inspection.experimental_rpcInvalidations;
  const read = (refresh: boolean, blockKey: string | null = "b1") =>
    harness.behavior.callRpc("project_commits", { threadId: "thr_abcdefghij", blockKey, refresh });
  expect(await read(false)).toMatchObject({ ok: true });
  // The gallery keeps nothing.
  await read(true, null);
  expect(told).toEqual([]);
  expect(await read(true)).toMatchObject({ ok: true });
  expect(told).toEqual([[keptTag("thr_abcdefghij", "b1")]]);
  reachable = false;
  expect(await read(true)).toMatchObject({ ok: false });
  expect(told).toHaveLength(1);
});
