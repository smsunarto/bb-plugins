import type { FakeSdkOverrides } from "@get-bb/plugin-sdk/testing";
import {
  createFakePluginHost,
  makeMessageDispatchHookContext,
  makeThreadResponse,
} from "@get-bb/plugin-sdk/testing";
import { expect, onTestFinished } from "vite-plus/test";
import { CLOUD_PROVIDER_ID } from "../src/shared/cloud.ts";
import type { Bridge, Delta, Host, Turn } from "../src/server/cloud/types.ts";
import { cloudProvider } from "../src/server/cloud/provider.ts";
import { ownerContract, ownerRpc } from "../src/server/cloud/compat-access.ts";
import { cloudContract } from "../src/server/rpc/cloud.ts";
import { openTargetStore } from "../src/server/lib/targets.ts";
import { openJournal } from "../src/server/cloud/store.ts";
import { DevinService } from "./devin-service.ts";
import { turn } from "./cloud-fixture.ts";

type Thread = ReturnType<typeof makeThreadResponse>;
type Event = { type: string; seq: number; data: object };
type Local = {
  thread: Thread;
  events: Event[];
  deltas: Delta[];
  metadata: object;
  read: boolean;
  input: Turn["input"];
};
const providerId = CLOUD_PROVIDER_ID;
type ThreadOperations = {
  rows: Map<string, Local>;
  get: (id: string) => Local;
  add: (
    projectId: string,
    input: Turn["input"],
    metadata: object,
    pluginId: string,
    title?: string,
  ) => Thread;
  archive: (id: string, value: boolean) => Promise<void>;
  open: (id: string) => Promise<unknown>;
  late: boolean;
  lose?: "spawn" | "history";
};
function threadSdk({
  rows,
  get,
  add,
  archive,
  open,
  late,
  lose,
}: ThreadOperations): FakeSdkOverrides["threads"] {
  return {
    get: ({ threadId }) => get(threadId).thread,
    getPluginMetadata: ({ threadId }) => get(threadId).metadata,
    experimental_listCascade: ({ threadIds }) => ({
      threads: threadIds.map((threadId) => ({ threadId, cascadeThreadIds: [] })),
    }),
    list: () => [...rows.values()].map((r) => r.thread),
    experimental_listPluginMetadata: ({ threadIds }) => ({
      threads: threadIds.map((threadId) => ({ threadId, metadata: get(threadId).metadata })),
    }),
    spawn: async (args) => {
      if (
        !args.input ||
        !args.pluginMetadata ||
        args.providerId !== providerId ||
        args.originPluginId !== "devin"
      )
        throw new Error("Missing plugin attribution");
      const thread = add(
        args.projectId,
        args.input,
        args.pluginMetadata,
        args.originPluginId,
        args.title,
      );
      if (!late) await open(thread.id);
      if (lose === "spawn") {
        lose = undefined;
        throw new Error("BB connection interrupted before the spawn response");
      }
      return thread;
    },
    update: ({ threadId, title }) => {
      if (title) get(threadId).thread.title = title;
    },
    markRead: ({ threadId }) => {
      get(threadId).read = true;
    },
    archive: ({ threadId }) => archive(threadId, true),
    unarchive: ({ threadId }) => archive(threadId, false),
    delete: ({ threadId, childThreadsConfirmed }) => {
      if (childThreadsConfirmed) throw new Error("Cannot delete descendants");
      rows.delete(threadId);
    },
    events: {
      list: ({ threadId, types, afterSeq, beforeSeq, order, limit }) => {
        const result = get(threadId).events.filter(
          (e) =>
            (!types || types.some((type) => type === e.type)) &&
            e.seq > Number(afterSeq ?? 0) &&
            e.seq < Number(beforeSeq ?? Infinity),
        );
        return (order === "desc" ? result.reverse() : result).slice(0, Number(limit ?? 100));
      },
      wait: async ({ threadId, type, afterSeq }) => {
        const row = get(threadId);
        if (late && row.events.length === 1) await open(threadId);
        if (lose === "history" && afterSeq) {
          lose = undefined;
          throw new Error("Lost replay acknowledgement");
        }
        return row.events.find((e) => e.type === type && e.seq > Number(afterSeq ?? 0)) ?? null;
      },
    },
  };
}
export async function compatFixture(
  options: {
    lose?: ThreadOperations["lose"];
    late?: boolean;
    projectId?: string;
    version?: string;
  } = {},
) {
  const service = await new DevinService().listen();
  let provider: Bridge;
  const rows = new Map<string, Local>();
  const get = (id: string) => {
    const row = rows.get(id);
    if (!row) throw new Error("No such thread");
    return row;
  };
  const errors: unknown[] = [];
  async function archive(id: string, value: boolean) {
    const row = get(id);
    if ((row.thread.archivedAt !== null) === value) return;
    row.thread.archivedAt = value ? Date.now() : null;
    const result = await harness.behavior.emitThreadEvent(
      value ? "thread.archived" : "thread.unarchived",
      { thread: { ...row.thread } },
    );
    errors.push(...result.errors);
  }
  function dispatch(thread: Thread, input: Turn["input"], originPluginId: string | null = null) {
    const gate = harness.inspection.registrations.hooks["message.dispatch"]!;
    return gate(
      makeMessageDispatchHookContext({ thread, input: { blocks: input }, originPluginId }),
    );
  }
  function add(
    projectId: string,
    input: Turn["input"],
    metadata: object = {},
    pluginId: string | null = null,
    title = "Draft",
  ) {
    const id = "thr_" + rows.size;
    const thread = makeThreadResponse({
      id,
      providerId,
      environmentId: null,
      archivedAt: null,
      projectId,
      title,
      originPluginId: pluginId,
      status: "pending",
    });
    const data = {
      source: "spawn",
      input,
      originPluginId: pluginId,
      senderUserId: "usr_fake_owner",
    };
    const events = [{ type: "client/turn/requested", seq: 1, data }];
    rows.set(id, { thread, events, metadata, read: false, deltas: [], input });
    return thread;
  }
  async function open(id: string) {
    const { thread, input, events } = get(id);
    const decision = await dispatch(thread, input, thread.originPluginId);
    if (decision.action !== "proceed") throw new Error(JSON.stringify(decision));
    const params = turn({ threadId: id, providerThreadId: "" });
    const ref = await provider.threadStart({ ...params, instructionMode: "append" });
    events.push({ type: "thread/identity", seq: events.length + 1, data: ref });
    await provider.turnStart({ ...params, ...ref, input });
    return { ...ref, threadId: id };
  }
  const { bb, harness } = createFakePluginHost({
    pluginId: "devin",
    settings: {
      cloudToken: "cog_fixture",
      ...(options.projectId ? { cloudImportProject: options.projectId } : {}),
    },
    sdk: {
      system: { version: () => ({ currentVersion: options.version ?? "0.52.1" }) },
      plugins: {
        callRpc: async ({ method, input, pluginId }) =>
          harness.callRpc(method, input, { experimental_caller: { kind: "plugin", pluginId } }),
      },
      projects: {
        get: ({ projectId }) => ({
          id: projectId,
          gitRemoteUrl: projectId === "rampage" ? "https://github.com/owner/repo.git" : null,
        }),
      },
      threads: threadSdk({
        rows,
        get,
        add,
        archive,
        open,
        late: !!options.late,
        lose: options.lose,
      }),
    },
  });
  Object.defineProperty(bb.providers, "experimental_supportsExternalSessions", { value: false });
  openTargetStore(bb);
  const store = openJournal(bb.storage.database());
  const cloud = await cloudProvider(bb, (_, signal) => service.network(signal));
  cloud.register();
  bb.rpc.register(
    { ...cloudContract, cloudOwner: ownerContract },
    { ...cloud.rpc, cloudOwner: ownerRpc("devin") },
  );
  function unexpected(): never {
    throw new Error("Not expected");
  }
  const bridge: Host = {
    modelsChanged() {},
    readAttachment: unexpected,
    writeAttachment: unexpected,
    callTool: unexpected,
    requestInteraction: unexpected,
    emit(threadId, deltas) {
      const row = get(threadId);
      row.deltas.push(...deltas);
      for (const delta of deltas) {
        if (
          delta.kind === "input.provider" ||
          delta.kind === "item.textClose" ||
          delta.kind === "item.close"
        )
          row.events.push({ type: "item/completed", seq: row.events.length + 1, data: delta });
        if (delta.kind === "turn.open" || delta.kind === "turn.boundary") {
          const end = delta.kind === "turn.boundary";
          row.events.push({
            type: end ? "turn/completed" : "turn/started",
            seq: row.events.length + 1,
            data: delta,
          });
          row.thread.status = end ? "idle" : "active";
        }
      }
    },
  };
  async function restart() {
    await provider?.dispose?.();
    provider = cloud.declaration.experimental_serverBridge(bridge);
    await provider.recoverThreads?.({ threads: [] });
    return sync();
  }
  const sync = () => harness.callRpc("refreshCloud", null);
  onTestFinished(async () => {
    await provider?.dispose?.();
    await harness.lifecycle.dispose();
    service.close();
    expect(errors).toEqual([]);
  });
  return {
    service,
    bb,
    store,
    forget: (id: string) => cloud.forget(id),
    rows,
    get,
    get bridge() {
      return provider;
    },
    harness,
    archive,
    host: bridge,
    sync,
    restart,
    dispatch,
    add,
    open,
  };
}
