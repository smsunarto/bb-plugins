import { createHash } from "node:crypto";
import { brotliDecompressSync } from "node:zlib";
import {
  createFakePluginHost,
  makePluginAgentConfigurationContext,
  makeThreadResponse,
} from "@get-bb/plugin-sdk/testing";
import { describe, expect, it, onTestFinished } from "vite-plus/test";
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

const BROKEN =
  'Here are the options.\n\n```ui\nCard("Ok", [Text("fine")])\n```\n\n```ui\nCard("Plan", [Choice("Plan", ["Basic", "Pro"])])\n```';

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
