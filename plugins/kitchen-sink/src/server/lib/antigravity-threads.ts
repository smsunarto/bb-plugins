import { createHash } from "node:crypto";
import { instructionFiles } from "@bb-plugins/instructions";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { AntigravityAutoSwitch, AutoSwitchDeps } from "./antigravity-auto-switch.ts";
import { modelGroup, type ModelGroup } from "./antigravity-usage.ts";

const PROVIDER = "acp-antigravity";
/**
 * bb starts a new `agy` for a thread's next turn when this value changed since
 * its last one, resuming the same conversation. That is how a switch reaches a
 * thread that was already open, without stopping anything.
 */
const ACCOUNT_ENV = "BB_ANTIGRAVITY_ACCOUNT";
/** Plugins that answer agy's quota notice in their own threads; a second message would double the work. */
const ANSWERS_ITSELF = new Set(["captain", "scott-advisor"]);

/** Every skill in this plugin's `skills/`. It registers no tools. */
const SKILLS = ["project-scripts", "subthread", "test-remotely"];

const instructions = instructionFiles(import.meta.url);

/** Tells accounts apart without naming them. */
const tag = (email: string) => createHash("sha256").update(email).digest("hex").slice(0, 12);

type Bb = Pick<BbPluginApi, "sdk" | "events" | "providers" | "log" | "agents">;

/** The bb server's own host, which doesn't change while it runs. */
export function primaryHost(bb: Pick<Bb, "sdk">): () => Promise<string | null> {
  let known: Promise<string | null> | null = null;
  return () => {
    known ??= bb.sdk.system.config().then(
      (config) => config.primaryHostId,
      (error: unknown) => {
        known = null;
        throw error;
      },
    );
    return known;
  };
}

/** What automatic switching asks of bb's threads. */
export function antigravityThreads(
  bb: Pick<Bb, "sdk">,
  thisHost: () => Promise<string | null>,
): AutoSwitchDeps["threads"] {
  const { sdk } = bb;
  const providers = new Map<string, string>();
  async function isAntigravity(threadId: string): Promise<boolean> {
    let provider = providers.get(threadId);
    if (provider === undefined) {
      provider = (await sdk.threads.get({ threadId })).providerId;
      providers.set(threadId, provider);
    }
    return provider === PROVIDER;
  }

  const threads: AutoSwitchDeps["threads"] = {
    async running() {
      const [running, hostId] = await Promise.all([sdk.threads.listRunning(), thisHost()]);
      const local = running.filter((thread) => thread.hostId === hostId);
      const ids = new Set(local.map((thread) => thread.id));
      for (const id of providers.keys()) if (!ids.has(id)) providers.delete(id);
      // A thread deleted meanwhile isn't running.
      const matches = await Promise.all([...ids].map((id) => isAntigravity(id).catch(() => false)));
      return [...ids].filter((_, index) => matches[index]);
    },

    async isRunning(threadId) {
      return (await sdk.threads.get({ threadId })).status === "active";
    },

    async latest(threadId) {
      const [request] = await sdk.threads.events.list({
        threadId,
        types: ["client/turn/requested"],
        order: "desc",
        limit: "1",
      });
      const data = request?.data as
        | { requestId?: unknown; execution?: { model?: unknown } }
        | undefined;
      const model = data?.execution?.model;
      return {
        group: typeof model === "string" ? modelGroup(model) : null,
        requestId: typeof data?.requestId === "string" ? data.requestId : null,
      };
    },

    async resume(threadId, { failed, requestId }) {
      const [thread, latest] = await Promise.all([
        sdk.threads.get({ threadId }),
        threads.latest(threadId),
      ]);
      if (latest.requestId !== requestId) return;
      // The user's own next message already goes on with the new account.
      if (thread.archivedAt !== null || thread.queuedMessageCount > 0) return;
      if (failed) {
        const turnRequestId = thread.failedTurn?.turnRequestId;
        if (turnRequestId === undefined) return;
        await sdk.threads.retry({
          threadId,
          turnRequestId,
          reason: "Antigravity switched accounts",
        });
        return;
      }
      if (thread.status !== "idle") return;
      await sdk.threads.send({
        threadId,
        // bb refuses this when a turn started meanwhile.
        mode: "start",
        input: [
          {
            type: "text",
            text: instructions.read("antigravity-continue"),
            mentions: [],
            visibility: "agent-only",
          },
        ],
      });
    },
  };
  return threads;
}

/** Feed Antigravity turns on this machine to automatic switching, and its account to their sessions. */
export function connectAntigravityThreads(
  bb: Bb,
  auto: AntigravityAutoSwitch,
  thisHost: () => Promise<string | null>,
): void {
  const warn = (error: unknown) =>
    bb.log.warn(
      `Antigravity turn not followed: ${error instanceof Error ? error.message : "unknown error"}`,
    );
  /** Threads this machine runs. Others sign in with another machine's keyring. */
  const local = new Set<string>();
  /** The model group of a message bb is about to dispatch, before the thread has it on record. */
  const requested = new Map<string, ModelGroup | null>();

  function gone(threadId: string): void {
    local.delete(threadId);
    requested.delete(threadId);
    auto.gone(threadId);
  }

  // bb calls this right before it resolves the environment below, for every turn. The message,
  // and its model, are on record only later. The selection is what bb gives without this call.
  bb.agents.configure(({ provider, thread }) => {
    if (provider.id === PROVIDER) requested.set(thread.id, modelGroup(provider.model));
    return { tools: [], skills: SKILLS };
  });

  bb.providers.experimental_contributeEnv(PROVIDER, async ({ threadId, hostId }) => {
    if (threadId === null) return [];
    const group = requested.get(threadId) ?? null;
    if (hostId !== (await thisHost())) {
      gone(threadId);
      return [];
    }
    local.add(threadId);
    const account = await auto.accountFor(threadId, group);
    return account === null
      ? []
      : [
          {
            name: ACCOUNT_ENV,
            value: tag(account),
            reason: "Starts a new Antigravity session when the selected Google account changed",
          },
        ];
  });

  bb.events.on("thread.active", ({ thread }) => {
    if (local.has(thread.id)) auto.started(thread.id).catch(warn);
  });

  /** `text` for a thread this machine runs, else null: another machine's quota is not this one's. */
  async function ifLocal(threadId: string, text: string | null): Promise<string | null> {
    if (local.has(threadId)) return text;
    // It started before this plugin loaded, or elsewhere.
    const [thread, hostId] = await Promise.all([
      bb.sdk.threads.get({ threadId, include: "host" }),
      thisHost(),
    ]);
    return "host" in thread && thread.host?.id === hostId ? text : null;
  }
  /** bb keeps an agent's own words in the event's detail and may give only "Provider error" itself. */
  async function failureText(threadId: string, error: string | null): Promise<string | null> {
    const [event] = await bb.sdk.threads.events.list({
      threadId,
      types: ["provider/error", "client/turn/requested"],
      order: "desc",
      limit: "1",
    });
    const detail =
      event?.type === "provider/error" ? (event.data as { detail?: unknown }).detail : undefined;
    return typeof detail === "string" ? `${error ?? ""}\n${detail}` : error;
  }
  bb.events.on("thread.idle", ({ thread, lastAssistantText }) => {
    if (thread.providerId !== PROVIDER) return;
    const resume = !ANSWERS_ITSELF.has(thread.originPluginId ?? "");
    const text = lastAssistantText === null ? null : ifLocal(thread.id, lastAssistantText);
    auto.ended(thread.id, { text, failed: false, resume }).catch(warn);
  });
  bb.events.on("thread.failed", ({ thread, error }) => {
    if (thread.providerId !== PROVIDER) return;
    const resume = !ANSWERS_ITSELF.has(thread.originPluginId ?? "");
    const text = failureText(thread.id, error).then((words) => ifLocal(thread.id, words));
    auto.ended(thread.id, { text, failed: true, resume }).catch(warn);
  });
  bb.events.on("thread.archived", ({ thread }) => gone(thread.id));
  bb.events.on("thread.deleted", ({ thread }) => gone(thread.id));
}
