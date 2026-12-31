// render_ui end to end on the server: from the tool call to what a reply, its
// markdown, a repair and `bb genui stats` read back.
import {
  createFakePluginHost,
  makePluginAgentConfigurationContext,
  makeThreadResponse,
} from "@get-bb/plugin-sdk/testing";
import { describe, expect, it, onTestFinished } from "vite-plus/test";
import plugin from "./server";

const ASKS = '$plan = ""\nCard("Plan", [Choice($plan, ["Basic", "Pro"])])';

async function setup() {
  const threads = new Map(
    ["thr_a", "thr_b"].map((id) => [id, makeThreadResponse({ id, sourceThreadId: null })]),
  );
  const host = createFakePluginHost({
    pluginId: "genui",
    sdk: {
      threads: {
        get: async ({ threadId }: { threadId: string }) => {
          const thread = threads.get(threadId);
          if (thread === undefined) throw Object.assign(new Error("gone"), { status: 404 });
          return thread;
        },
        list: async () => [],
        // The repair reads whether the turn completed.
        events: { list: async () => [{ type: "turn/completed", data: { status: "completed" } }] },
        send: async () => ({ ok: true }),
      },
    } as never,
  });
  onTestFinished(() => host.harness.lifecycle.dispose());
  await plugin(host.bb);
  const render = async (input: object, threadId = "thr_a") => {
    const result = await host.harness.behavior.callAgentTool("render_ui", input, { threadId });
    if (typeof result === "string") throw new Error(result);
    const text = result.content.map((part) => (part.type === "text" ? part.text : "")).join("");
    return { text, isError: result.isError === true, id: /id="([^"]+)"/.exec(text)?.[1] ?? "" };
  };
  const read = (id: string, threadId = "thr_a") =>
    host.harness.behavior.callRpc("get_ui", { threadId, id });
  return { host, render, read };
}

describe("render_ui", () => {
  it("returns only the line a reply carries, and its thread reads the spec back", async () => {
    const { render, read } = await setup();
    const shown = await render({
      spec: 'Card("Done", [Metric("Requests", 18, source: "illustrative")])',
    });
    expect(shown.text).toMatch(/^::ui\{id="[a-z0-9]{10}"\}$/);
    expect(shown.isError).toBe(false);
    expect(await read(shown.id)).toMatchObject({
      language: "ui",
      source: expect.stringContaining("Requests"),
    });
    expect(await read(shown.id, "thr_b")).toBeNull();
  });

  it("says on the line that a UI waits for the user", async () => {
    const { render } = await setup();
    expect((await render({ spec: ASKS })).text).toMatch(
      /^::ui\{id="[a-z0-9]{10}" status="your turn"\}$/,
    );
  });

  it("reads HTML as an app", async () => {
    const { render, read } = await setup();
    const { id, isError } = await render({ spec: "<title>Orbit</title><p>Hello</p>" });
    expect(isError).toBe(false);
    expect(await read(id)).toMatchObject({ language: "app" });
  });

  it("answers a failing spec, page or file with its errors, and stores nothing", async () => {
    const { host, render } = await setup();
    const broken = await render({ spec: 'Card("Plan", [Choice("Plan", ["Basic"])])' });
    expect(broken).toMatchObject({ isError: true, id: "" });
    expect(broken.text).toContain("`Choice` value must be a state variable");
    const app = await render({ spec: "<script>const = 1</script>" });
    expect(app).toMatchObject({ isError: true, id: "" });
    const file = await render({ spec: 'Card("Log", [Snippet("/etc/passwd", 1, 2)])' });
    expect(file).toMatchObject({ isError: true, id: "" });
    const rows = host.bb.storage.database().prepare("SELECT COUNT(*) AS n FROM stored_ui").get();
    expect(rows).toEqual({ n: 0 });
  });

  it("passes on what it corrected, after the line", async () => {
    const { render } = await setup();
    const { text, isError } = await render({ spec: 'card("Plan", ["x"])' });
    expect(isError).toBe(false);
    expect(text).toMatch(/^::ui\{id="[a-z0-9]{10}"\}\n\nIt renders, with these warnings/);
  });

  it("is forgotten with its thread", async () => {
    const { host, render, read } = await setup();
    const { id } = await render({ spec: ASKS });
    await host.harness.emitThreadEvent("thread.deleted", {
      thread: makeThreadResponse({ id: "thr_a", sourceThreadId: null }),
    });
    expect(await read(id)).toBeNull();
  });

  it("shows in a fork and a side chat from the moment they are made", async () => {
    const { host, render, read } = await setup();
    const before = await render({ spec: ASKS });
    for (const [id, visibility] of [
      ["thr_fork", "visible"],
      ["thr_chat", "hidden"],
    ] as const) {
      await host.harness.emitThreadEvent("thread.created", {
        thread: makeThreadResponse({
          id,
          sourceThreadId: "thr_a",
          originKind: "fork",
          visibility,
          createdAt: Date.now() + 1,
        }),
      });
      expect(await read(before.id, id)).toMatchObject({ language: "ui" });
    }
    await host.harness.emitThreadEvent("thread.deleted", {
      thread: makeThreadResponse({ id: "thr_a", sourceThreadId: null }),
    });
    expect(await read(before.id, "thr_fork")).not.toBeNull();
    expect(await read(before.id, "thr_a")).toBeNull();
  });

  it("shows in the reply's markdown, for its own thread", async () => {
    const { host, render } = await setup();
    const { text } = await render({ spec: 'Metric("Requests", 18, source: "illustrative")' });
    const markdown = (threadId: string) =>
      host.harness.behavior.callRpc("render_markdown", { threadId, text });
    expect(await markdown("thr_a")).toEqual({ markdown: expect.stringContaining("Requests") });
    expect(await markdown("thr_b")).toEqual({ markdown: "_This UI is no longer available._" });
  });

  it("is repaired when a reply carries a line its thread has nothing for", async () => {
    const { host, render } = await setup();
    await host.harness.resolveAgentConfiguration(
      makePluginAgentConfigurationContext({ thread: { id: "thr_a", parentThreadId: null } }),
    );
    const idle = (lastAssistantText: string) =>
      host.harness.emitThreadEvent("thread.idle", {
        thread: makeThreadResponse({ id: "thr_a" }),
        lastAssistantText,
      });
    const sent = () =>
      host.harness.inspection.sdk.callsTo("threads.send") as [{ input: { text: string }[] }][];
    await idle(`Done.\n\n${(await render({ spec: ASKS })).text}`);
    expect(sent()).toEqual([]);
    await idle('Done.\n\n::ui{id="mistyped00"}');
    expect(sent()).toHaveLength(1);
    expect(sent()[0]![0].input[0]!.text).toContain('no UI with the id "mistyped00"');
  });
});

it("bb genui stats prints the numbers the Usage page shows", async () => {
  const host = createFakePluginHost({
    pluginId: "genui",
    sdk: {
      threads: {
        list: async () => [makeThreadResponse({ id: "thr_a", status: "idle" })],
        timeline: async () => ({
          rows: [
            {
              kind: "conversation",
              role: "assistant",
              id: "row_1",
              text: '```ui\nCard("Private", [Text("x")])\n```',
              createdAt: 1,
            },
          ],
          timelinePage: { olderCursor: null },
        }),
      },
    } as never,
  });
  onTestFinished(() => host.harness.lifecycle.dispose());
  await plugin(host.bb);
  const json = await host.harness.runCli(["stats", "--json"]);
  expect(json.exitCode).toBe(0);
  const { report } = (await host.harness.behavior.callRpc("usage_stats", null)) as {
    report: unknown;
  };
  expect(JSON.parse(json.stdout ?? "")).toEqual(report);
  expect(json.stdout).not.toContain("Private");
  const text = await host.harness.runCli(["stats"]);
  expect(text.stdout).toMatch(/\nCard +Layout +1 +1 +1\n/);
});
