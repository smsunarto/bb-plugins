// The logo on a bb harness row: whose model it is, which rows ask, and what
// the backend reads to answer.
import assert from "node:assert/strict";
import { afterEach, describe, it, onTestFinished } from "vite-plus/test";
import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import type { PluginSidebarThread } from "@get-bb/plugin-sdk/app";
import {
  deferred,
  installInboxDomShims,
  makeSettledThread,
  makeSidebarProjects,
  makeSidebarThread,
} from "./helpers.ts";
import { resolveModelMaker } from "../lib/model-makers.ts";
import { modelTag } from "../lib/rpc-contract.ts";
import { createThreadModels } from "../lib/thread-models.ts";

installInboxDomShims();
const { cleanup, configure, screen, waitFor } = await import("@testing-library/react");
const { installTestPluginRuntime, loadPluginApp, renderSlot } =
  await import("@get-bb/plugin-sdk/testing/app");
installTestPluginRuntime();
// A busy machine can take over the default second to run a short timer.
configure({ asyncUtilTimeout: 10_000 });
const app = await loadPluginApp(() => import("../app.tsx"));
const inbox = app.threadLists[0]!;
afterEach(cleanup);

const harness = (id: string, overrides: object = {}) =>
  makeSidebarThread(id, { providerId: "bb-harness", ...overrides });

function mount(
  threads: readonly PluginSidebarThread[],
  threadModels: (input: { keys: string[] }) => unknown,
) {
  return renderSlot(
    inbox,
    {
      activeThreadId: null,
      activeProjectId: null,
      isCompactViewport: false,
      onNavigate() {},
      experimental_scrollElement: document.body,
    },
    {
      pluginId: "gtd-sidebar",
      settings: {},
      realtimeConnectionState: "connected",
      sidebarThreads: {
        status: "ready",
        threads,
        projects: makeSidebarProjects(),
        sections: [],
        experimental_archived: {
          status: "ready",
          hasNextPage: false,
          isFetchingNextPage: false,
          isFetchNextPageError: false,
          fetchNextPage: async () => {},
        },
      },
      rpc: {
        listLifecycle: () => ({ rows: [] }),
        listExpandedThreads: () => ({ threadIds: [] }),
        listAutomationThreads: () => ({ threadIds: [] }),
        listAutoSettle: () => ({ overrides: {} }),
        listBlocked: () => ({ marks: [] }),
        listGroups: () => ({ groups: [] }),
        threadModels,
      },
      sdk: {
        subscribe: () => () => {},
        hosts: { list: async () => [] },
        plugins: { list: async () => ({ plugins: [] }) },
        system: { config: async () => ({ primaryHostId: "local" }) },
      },
    } as never,
  );
}
const row = (id: string) => document.querySelector(`[data-gtd-row="${id}"]`)!;
const maker = (id: string) =>
  row(id).querySelector("[data-gtd-model-maker]")?.getAttribute("data-gtd-model-maker");

describe("a model's maker", () => {
  it("is told from the id each provider writes", () => {
    const cases: Record<string, string | null> = {
      "anthropic/claude-opus-4.5": "claude",
      "us.anthropic.claude-sonnet-4": "claude",
      "openai/gpt-5.2-codex": "openai",
      "o3-mini": "openai",
      "google/gemini-3-pro": "gemini",
      "x-ai/grok-4": "grok",
      "nvidia/llama-3.1-nemotron-70b": "nvidia",
      "meta-llama/llama-4-scout": "meta",
      "moonshotai/kimi-k2": "kimi",
      "z-ai/glm-4.6": "glm",
      "acme/unheard-of-1": null,
      "": null,
    };
    for (const [model, expected] of Object.entries(cases)) {
      assert.equal(resolveModelMaker(model), expected, model);
    }
  });
});

describe("a row", () => {
  it("shows the maker, bb's own mark without one, and nothing for other providers", async () => {
    const slot = mount(
      [harness("claude"), harness("odd"), harness("new"), makeSidebarThread("codex")],
      () => ({ claude: "anthropic/claude-opus-4.5", odd: "acme/one", new: null }),
    );
    await screen.findByRole("img", { name: "bb harness, Claude" });
    assert.equal(maker("claude"), "claude");
    assert.equal(maker("odd"), "unknown");
    assert.equal(maker("new"), "unknown");
    assert.equal(screen.getAllByRole("img", { name: "bb harness" }).length, 2);
    assert.equal(row("codex").querySelector(".gtd-model-logo"), null);
    const asked = slot.inspection.rpcCalls.filter(({ method }) => method === "threadModels");
    assert.deepEqual(
      asked.map(({ input }) => [...(input as { keys: string[] }).keys].sort()),
      [["claude", "new", "odd"]],
      "one request for all of them",
    );
  });

  it("shimmers until the model is known", async () => {
    const answer = deferred<Record<string, string>>();
    mount([harness("a")], () => answer.promise);
    await waitFor(() => assert.ok(row("a").querySelector(".gtd-model-logo.animate-pulse")));
    assert.equal(maker("a"), undefined);
    answer.resolve({ a: "openai/gpt-5.2" });
    await screen.findByRole("img", { name: "bb harness, OpenAI" });
  });

  it("falls back to bb's mark when the models can't be read", async () => {
    mount([harness("a")], () => Promise.reject(new Error("offline")));
    await screen.findByRole("img", { name: "bb harness" });
  });

  it("asks nothing when bb lists the model, or for a row that isn't drawn", async () => {
    const slot = mount(
      [
        harness("listed", { experimental_model: "google/gemini-3-pro" }),
        harness("unused", { experimental_model: null }),
        makeSettledThread("folded", { providerId: "bb-harness" }),
      ],
      () => ({}),
    );
    await screen.findByRole("img", { name: "bb harness, Gemini" });
    assert.equal(maker("unused"), "unknown");
    assert.equal(document.querySelector('[data-gtd-row="folded"]'), null);
    assert.equal(
      slot.inspection.rpcCalls.some(({ method }) => method === "threadModels"),
      false,
    );
  });
});

describe("the backend", () => {
  function setup(models: Record<string, string | null | Error>) {
    const read: string[] = [];
    let running = 0;
    let most = 0;
    const host = createFakePluginHost({
      pluginId: "gtd-sidebar",
      sdk: {
        threads: {
          events: {
            list: async (args: {
              threadId: string;
              types: string[];
              order: string;
              limit: number;
            }) => {
              const { threadId, ...rest } = args;
              assert.deepEqual(rest, { types: ["client/turn/requested"], order: "desc", limit: 1 });
              read.push(threadId);
              most = Math.max(most, ++running);
              await new Promise((resolve) => setTimeout(resolve, 1));
              running -= 1;
              const model = models[threadId];
              if (model instanceof Error) throw model;
              return model == null
                ? []
                : [
                    {
                      type: "client/turn/requested",
                      data: model === "" ? {} : { execution: { model } },
                    },
                  ];
            },
          },
        },
      } as never,
    });
    onTestFinished(() => host.harness.lifecycle.dispose());
    const turn = (id: string, providerId = "bb-harness", visibility = "visible") =>
      host.harness.behavior.emitThreadEvent("thread.active", {
        thread: makeThreadResponse({ id, providerId, visibility, status: "active" } as never),
      } as never);
    return {
      ask: createThreadModels(host.bb),
      read,
      invalidated: () => host.harness.inspection.experimental_rpcInvalidations,
      turn,
      most: () => most,
    };
  }

  it("reads each thread once, four at a time, and null before a first turn", async () => {
    const ids = Array.from({ length: 11 }, (_, index) => `t${index}`);
    const { ask, read, most } = setup({ t0: "openai/gpt-5.2" });
    const answers = await ask([...ids, "t0"]);
    assert.equal(answers.t0, "openai/gpt-5.2");
    assert.equal(answers.t1, null);
    assert.deepEqual([...read].sort(), [...ids].sort());
    assert.equal(most(), 4);
    await ask(ids);
    assert.equal(read.length, ids.length, "the second time comes from memory");
  });

  it("tries a failed read again, and leaves the others their answers", async () => {
    const models: Record<string, string | Error> = { a: new Error("gone"), b: "x-ai/grok-4" };
    const { ask, read } = setup(models);
    assert.deepEqual(await ask(["a", "b"]), { a: null, b: "x-ai/grok-4" });
    models.a = "z-ai/glm-4.6";
    assert.deepEqual(await ask(["a", "b"]), { a: "z-ai/glm-4.6", b: "x-ai/grok-4" });
    assert.deepEqual(read, ["a", "b", "a"]);
  });

  it("forgets a thread on its next turn, and reads it only when a row asks", async () => {
    const models: Record<string, string> = { a: "openai/gpt-5.2" };
    const { ask, read, invalidated, turn } = setup(models);
    await ask(["a"]);
    models.a = "x-ai/grok-4";
    await turn("a");
    await turn("codex", "codex");
    await turn("worker", "bb-harness", "hidden");
    assert.deepEqual(read, ["a"], "a turn alone reads nothing");
    assert.deepEqual(invalidated(), [[modelTag("a")]]);
    assert.deepEqual(await ask(["a"]), { a: "x-ai/grok-4" });
    assert.deepEqual(read, ["a", "a"]);
  });

  it("has a row ask again on the turn after a failed read", async () => {
    const models: Record<string, string | Error> = { a: new Error("gone") };
    const { ask, invalidated, turn } = setup(models);
    const slot = mount([harness("a")], ({ keys }) => ask(keys));
    await screen.findByRole("img", { name: "bb harness" });
    models.a = "anthropic/claude-opus-4.5";
    await turn("a");
    assert.deepEqual(invalidated(), [[modelTag("a")]]);
    await slot.behavior.experimental_invalidateRpc([modelTag("a")]);
    await screen.findByRole("img", { name: "bb harness, Claude" });
  });

  it("remembers a thousand threads, the oldest out first", async () => {
    const ids = Array.from({ length: 1001 }, (_, index) => `t${index}`);
    const { ask, read } = setup({});
    await ask(ids);
    await ask(["t1000", "t1"]);
    assert.equal(read.length, 1001);
    await ask(["t0"]);
    assert.equal(read.length, 1002);
  });

  it("takes an event without a model for none, and answers the rest", async () => {
    const { ask } = setup({ a: "", b: "x-ai/grok-4" });
    assert.deepEqual(await ask(["a", "b"]), { a: null, b: "x-ai/grok-4" });
  });
});
