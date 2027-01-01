import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { CLOUD_PROVIDER_ID } from "../../shared/cloud.ts";
import { CloudError } from "./connection.ts";
import type { Links } from "./compat-links.ts";
import type { ExternalHost, Host, Launch, Turn } from "./types.ts";

export const bootstrap = "Link this existing Devin Cloud session";
export type Import = Parameters<ExternalHost["bind"]>[0];
type Threads = BbPluginApi["sdk"]["threads"];

export function isBootstrap(input: readonly Turn["input"][number][]) {
  return (
    input.every((part) => part.visibility === "agent-only") &&
    input.some((part) => part.type === "text" && part.text === bootstrap)
  );
}

export async function cloudThread(bb: BbPluginApi, threadId: string) {
  const thread = await bb.sdk.threads.get({ threadId });
  if (
    thread.providerId !== CLOUD_PROVIDER_ID ||
    thread.environmentId !== null ||
    thread.deletedAt !== null
  )
    throw new CloudError("This thread isn’t connected to Devin Cloud.");
  return thread;
}

async function recoverSpawn(threads: Threads, projectId: string, ticket: string, pluginId: string) {
  for (const archived of [false, true]) {
    for (let offset = 0; ; offset += 100) {
      const rows = await threads.list({
        projectId,
        archived,
        originPluginId: pluginId,
        limit: 100,
        offset,
      });
      const threadIds = rows.filter((row) => row.providerId === CLOUD_PROVIDER_ID).map((r) => r.id);
      if (threadIds.length) {
        const matches = await threads.experimental_listPluginMetadata({ threadIds });
        const found = matches.threads.find((r) => r.metadata.devinBindTicket === ticket);
        if (found) return found.threadId;
      }
      if (rows.length < 100) break;
    }
  }
  return undefined;
}

export function bindings(bb: BbPluginApi, host: Host, links: Links, signal: AbortSignal) {
  async function spawn(args: Import) {
    const { threads } = bb.sdk;
    const { providerThreadId: id, projectId } = args;
    const previous = links.bySession(id);
    if (previous?.thread) return previous.thread;
    const ticket = previous?.ticket ?? links.reserve(id);
    if (previous) {
      const existing = await recoverSpawn(threads, projectId, ticket, bb.pluginId);
      if (existing) {
        links.claim(ticket, existing);
        return existing;
      }
    }
    signal.throwIfAborted();
    const thread = await threads.spawn({
      providerId: CLOUD_PROVIDER_ID,
      projectId,
      environment: { type: "project-default" },
      visibility: "visible",
      model: "devin-default",
      reasoningLevel: "medium",
      title: args.title,
      pluginMetadata: { devinBindTicket: ticket },
      input: [{ type: "text", text: bootstrap, visibility: "agent-only", mentions: [] }],
    });
    links.claim(ticket, thread.id);
    return thread.id;
  }
  async function bind(args: Import) {
    signal.throwIfAborted();
    if (args.threadId) {
      links.draft({ ...args, threadId: args.threadId });
      return args.threadId;
    }
    const threadId = await spawn(args);
    const { threads } = bb.sdk;
    // spawn can return before the provider has accepted the local turn.
    const completed = await threads.events.wait({
      threadId,
      type: "turn/completed",
      waitMs: 12000,
      signal,
    });
    const [identity] = await threads.events.list({
      threadId,
      types: ["thread/identity"],
      order: "desc",
      limit: 1,
      signal,
    });
    if (
      completed?.type !== "turn/completed" ||
      completed.data.status !== "completed" ||
      identity?.type !== "thread/identity" ||
      identity.data.providerThreadId !== args.providerThreadId
    )
      throw new CloudError("Waiting for BB to finish linking this session.");
    // A setup turn alone never needs attention, even if history is slow or empty.
    await threads.markRead({ threadId, signal });
    signal.throwIfAborted();
    links.linked(threadId);
    return threadId;
  }
  async function start(
    threadId: string,
    prepare: (launch: Launch) => Promise<{ providerThreadId: string }>,
  ) {
    const { threads } = bb.sdk;
    const [thread, meta, [request]] = await Promise.all([
      cloudThread(bb, threadId),
      threads.getPluginMetadata({ threadId, signal }),
      threads.events.list({
        threadId,
        types: ["client/turn/requested"],
        order: "desc",
        limit: 1,
        signal,
      }),
    ]);
    signal.throwIfAborted();
    if (request?.type !== "client/turn/requested" || thread.archivedAt !== null)
      throw new CloudError("Cannot verify the first message for this Cloud thread.");
    const { input, originPluginId } = request.data;
    if (typeof meta.devinBindTicket === "string") {
      if (
        thread.originPluginId !== bb.pluginId ||
        originPluginId !== bb.pluginId ||
        !isBootstrap(input)
      )
        throw new CloudError("This Devin session cannot change context.");
      return { providerThreadId: links.claim(meta.devinBindTicket, threadId) };
    }
    if (
      links.byThread(threadId) ||
      request.data.source !== "spawn" ||
      request.data.retryOfRequestId ||
      request.data.senderThreadId ||
      isBootstrap(input)
    )
      throw new CloudError("Start a new thread to start another Devin session.");
    const project = await bb.sdk.projects.get({ projectId: thread.projectId, signal });
    signal.throwIfAborted();
    return prepare({
      threadId,
      projectId: thread.projectId,
      gitRemoteUrl: project.gitRemoteUrl,
      input,
    });
  }
  function consume(params: Turn) {
    if (!isBootstrap(params.input)) return false;
    const link = links.byThread(params.threadId);
    if (!link?.ticket || link.session !== params.providerThreadId)
      throw new CloudError("Unverified Devin Cloud link.");
    signal.throwIfAborted();
    host.emit(params.threadId, [
      { kind: "input.accepted", clientRequestId: params.clientRequestId },
      { kind: "turn.open" },
      { kind: "turn.boundary", status: "completed" },
    ]);
    return true;
  }
  return { bind, start, consume };
}
