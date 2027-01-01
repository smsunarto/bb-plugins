// The logo on a bb harness row: whose model it is, which rows ask, and what
// the backend reads to answer.
import assert from "node:assert/strict";
import { afterEach, describe, it, onTestFinished } from "vite-plus/test";
import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import type { PluginSidebarThread } from "@get-bb/plugin-sdk/app";
import { installInboxDomShims, makeSidebarProjects, makeSidebarThread } from "./helpers.ts";
import { modelTag } from "../lib/rpc-contract.ts";
import { createThreadModels } from "../lib/thread-models.ts";

installInboxDomShims();
const { cleanup, configure, screen } = await import("@testing-library/react");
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
});
