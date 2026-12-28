/** The plugin on a fake bb whose threads live in memory, for the calls the plugin makes. */
import {
  createFakePluginHost,
  makePluginAgentConfigurationContext,
  makeThreadResponse,
} from "@get-bb/plugin-sdk/testing";
import { onTestFinished } from "vitest";
import plugin from "../src/server/server.ts";
import type { Advisor } from "../src/shared/contract.ts";

type Thread = ReturnType<typeof makeThreadResponse> & { hasPendingInteraction: boolean };
type Event = { type: string; data: Record<string, unknown> };
/** How a turn ends. `stopped` is the user's Stop, `interrupted` bb's own, such as a restart. */
type End = { text: string } | { error: string } | "stopped" | "interrupted";

export const CODEX = "codex";

export async function start(sdk: Record<string, unknown> = {}) {
  const threads = new Map<string, Thread>();
  const metadata = new Map<string, Record<string, unknown>>();
  const events = new Map<string, Event[]>();
  const outputs = new Map<string, string | null>();
  let created = 0;

  function add(overrides: Partial<Thread> = {}): Thread {
    created += 1;
    const thread: Thread = {
      ...makeThreadResponse({
        id: `thr_${created}`,
        providerId: CODEX,
        environmentId: "env_1",
        status: "active",
        createdAt: created,
        ...overrides,
      }),
      hasPendingInteraction: false,
    };
    threads.set(thread.id, thread);
    events.set(thread.id, []);
    return thread;
  }
  const get = (threadId: string) => {
    const thread = threads.get(threadId);
    if (thread === undefined) throw new Error(`no thread ${threadId}`);
    return thread;
  };
  const list = (query: { parentThreadId?: string; originPluginId?: string }) =>
    [...threads.values()].filter(
      (thread) =>
        thread.parentThreadId === query.parentThreadId &&
        thread.originPluginId === query.originPluginId &&
        thread.archivedAt === null,
    );

  const { bb, harness } = createFakePluginHost({
    pluginId: "scott-advisor",
    experimental_declaredIconNames: ["advisor"],
    sdk: {
      threads: {
        list: async (query: Parameters<typeof list>[0]) => list(query),
        get: async ({ threadId }: { threadId: string }) => ({ ...get(threadId) }),
        spawn: async ({ pluginMetadata, ...request }: Partial<Thread> & { pluginMetadata: {} }) => {
          const { providerId, parentThreadId, parentNotifications, visibility } = request;
          const thread = add({
            providerId,
            parentThreadId,
            parentNotifications,
            visibility,
            originPluginId: "scott-advisor",
          });
          metadata.set(thread.id, pluginMetadata);
          return thread;
        },
        send: async ({ threadId }: { threadId: string }) => {
          get(threadId).status = "active";
        },
        update: async ({ threadId, ...change }: { threadId: string } & Partial<Thread>) =>
          Object.assign(get(threadId), change),
        stop: async () => {},
        markRead: async () => {},
        output: async ({ threadId }: { threadId: string }) => ({
          output: outputs.get(threadId) ?? null,
        }),
        events: {
          list: async ({ threadId, limit }: { threadId: string; limit: number }) =>
            events.get(threadId)!.toReversed().slice(0, limit),
        },
        getPluginMetadata: async ({ threadId }: { threadId: string }) =>
          metadata.get(threadId) ?? {},
        updatePluginMetadata: async ({ threadId, set }: { threadId: string; set: object }) => {
          metadata.set(threadId, { ...metadata.get(threadId), ...set });
        },
      },
      plugins: { callRpc: async () => ({ kind: "unavailable" }) },
      ...sdk,
    } as never,
  });
  onTestFinished(() => harness.lifecycle.dispose());
  await plugin(bb);

  /** Records how a thread's turn ended, as bb does before it tells plugins. */
  function record(threadId: string, end: End) {
    const thread = get(threadId);
    const log = events.get(threadId)!;
    if (end === "stopped" || end === "interrupted") {
      const reason = end === "stopped" ? "manual-stop" : "server-restarted";
      log.push({ type: "system/thread/interrupted", data: { reason } });
      log.push({ type: "turn/completed", data: { status: "interrupted" } });
      outputs.set(threadId, null);
    } else {
      log.push({
        type: "turn/completed",
        data: { status: "error" in end ? "failed" : "completed" },
      });
      if ("text" in end) outputs.set(threadId, end.text);
    }
    thread.status = typeof end === "object" && "error" in end ? "error" : "idle";
    return { ...thread };
  }

  const calls = (method: string) =>
    harness.sdk.callsTo(method as never).map(([args]) => args as Record<string, unknown>);

  return {
    harness,
    add,
    get,
    record,
    calls,
    metadata,
    /** Ends a thread's turn and tells the plugin. */
    async finish(threadId: string, end: End) {
      const thread = record(threadId, end);
      const { errors } = await harness.emitThreadEvent(
        "experimental_thread.settled",
        typeof end === "object" && "error" in end
          ? { outcome: "failed", thread, error: end.error }
          : { outcome: "completed", thread, lastAssistantText: outputs.get(threadId) ?? null },
      );
      if (errors.length > 0) throw errors[0];
    },
    /** Calls the tool as the thread's agent. */
    async consult(threadId: string, signal = new AbortController().signal) {
      const result = await harness.callAgentTool("advisor", {}, { threadId, signal });
      return typeof result === "string" ? result : JSON.stringify(result);
    },
    advisorsOf: (parentThreadId: string) =>
      list({ parentThreadId, originPluginId: "scott-advisor" }),
    async view(threadId: string) {
      const views = (await harness.callRpc("advisors", { keys: [threadId] })) as Record<
        string,
        Advisor | null
      >;
      return views[threadId]!;
    },
    configure: (thread: Thread, pluginMetadata: Record<string, never> = {}) =>
      harness.resolveAgentConfiguration(
        makePluginAgentConfigurationContext({
          pluginMetadata,
          thread: { id: thread.id },
          provider: { id: thread.providerId },
        }),
      ),
  };
}
