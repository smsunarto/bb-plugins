/**
 * Advisor threads. A thread has one advisor: its newest hidden child of this plugin, found through
 * bb rather than kept in a table here. The advisor stores its last requested model and outcome.
 */
import type { BbPluginApi, PluginThreadEventPayloads } from "@get-bb/plugin-sdk";
import type { InstructionFiles } from "@bb-plugins/instructions";
import { z } from "zod";
import {
  advisorTag,
  outcomeSchema,
  type Advisor,
  type AdvisorModel,
  type Outcome,
} from "../shared/contract.ts";
import { quotaFailure } from "./quota.ts";
import { isApproval } from "./summary.ts";

type SettledEvent = PluginThreadEventPayloads["experimental_thread.settled"];
export type Thread = SettledEvent["thread"];

/** Marks a thread as an advisor. `outcome` is null from a request until its reply is stored. */
const metadataSchema = z.object({
  role: z.literal("advisor"),
  model: z.string().optional(), // Older advisors have only the outcome.
  outcome: outcomeSchema.nullable(),
});
export const isAdvisor = (metadata: Readonly<Record<string, unknown>>) =>
  metadata.role === "advisor";

const RUNNING: ReadonlySet<string> = new Set(["pending", "starting", "active", "stopping"]);

/** Plugins that start threads for the user rather than for work of their own. */
const COMPOSERS: ReadonlySet<string | null> = new Set([null, "t3-composer"]);

/**
 * Whether an agent ends its turn while its advisor works. An idle thread reads as finished to its
 * parent, and to a plugin that runs a thread for its report, so only a thread the user drives
 * pauses. Any other waits inside the tool call.
 */
export const pauses = (caller: Pick<Thread, "parentThreadId" | "originPluginId">) =>
  caller.parentThreadId === null && COMPOSERS.has(caller.originPluginId);

/** What the caller gets: the advice, or why there is none. */
export type Reply = { advice: string } | { reason: string; retryAt?: number };

/** A review some caller waits for. */
export interface Review {
  /** The advisor's thread ID, once bb has the request. Rejects when bb refused it. */
  advisor: Promise<string>;
  /** Takes the reply, for a caller that waits in its call. Null when it is not there after `ms`. */
  take(ms: number, signal: AbortSignal): Promise<Reply | null>;
}

interface RunningReview extends Review {
  finish(reply: Reply): void;
  /** Set once the caller has ended the turn it asked in. */
  paused: boolean;
  /** When the advisor replied. */
  repliedAt: number | null;
}

/**
 * How long a reply waits for a caller that was between two calls when it came. Later the caller may
 * have moved on, and an old `Approved` must not pass for a new review.
 */
const KEEP_REPLY_MS = 2 * 60_000;

export const errorText = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

export function createReviews(
  bb: BbPluginApi,
  files: InstructionFiles,
  /** One line on the advice, or null when it asks for no change. */
  summarize: (advice: string) => Promise<string | null>,
) {
  /** By caller thread, until the caller has the reply. */
  const running = new Map<string, RunningReview>();
  /** Advisors a banner last showed as waiting for an approval. */
  const blocked = new Set<string>();

  const changed = (callerThreadId: string) =>
    bb.rpc.experimental_invalidate([advisorTag(callerThreadId)]);

  async function find(callerThreadId: string) {
    const advisors = await bb.sdk.threads.list({
      parentThreadId: callerThreadId,
      originPluginId: bb.pluginId,
      includeHidden: true,
      archived: false,
      limit: 20,
    });
    return advisors.toSorted((a, b) => b.createdAt - a.createdAt)[0] ?? null;
  }

  async function metadataOf(threadId: string) {
    const metadata = metadataSchema.safeParse(await bb.sdk.threads.getPluginMetadata({ threadId }));
    return metadata.data;
  }

  const store = (threadId: string, outcome: Outcome) =>
    bb.sdk.threads.updatePluginMetadata({ threadId, set: { outcome } });

  /**
   * The text that asks an advisor again, or null when it cannot go on. bb cannot move a thread, so
   * the advisor of a caller that moved stays in its own checkout and is told where the caller works.
   */
  async function askingAgain(
    caller: Thread,
    advisor: Pick<Thread, "environmentId">,
  ): Promise<string | null> {
    const text = files.read("consult-again", { threadId: caller.id });
    if (advisor.environmentId === caller.environmentId) return text;
    if (advisor.environmentId === null || caller.environmentId === null) return null;
    const [own, { hostId, path }] = await Promise.all([
      bb.sdk.environments.get({ environmentId: advisor.environmentId }),
      bb.sdk.environments.get({ environmentId: caller.environmentId }),
    ]);
    if (path === null || own.hostId !== hostId || own.status !== "ready") return null;
    // Every turn in a deleted checkout fails, and bb lists one as empty.
    const { paths } = await bb.sdk.environments.paths({
      environmentId: own.id,
      folders: "main",
      includeDirectories: true,
      includeFiles: true,
      limit: 1,
    });
    return paths.length === 0 ? null : `${text}\n\n${files.read("moved", { path })}`;
  }

  /** Sends a caller's request to its advisor, and returns the advisor's thread ID. */
  async function ask(caller: Thread, { serviceTier, ...model }: AdvisorModel): Promise<string> {
    const tier = serviceTier === undefined ? {} : { serviceTier };
    const parentNotifications = pauses(caller) ? "auto" : "off";
    const pending = { role: "advisor", model: model.model, outcome: null };
    const advisor = await find(caller.id);
    const text =
      advisor?.providerId === model.providerId ? await askingAgain(caller, advisor) : null;
    // A new advisor finds the earlier advice in the caller's own thread.
    if (advisor === null || text === null) {
      const { id } = await bb.sdk.threads.spawn({
        ...model,
        ...tier,
        projectId: caller.projectId,
        environment:
          caller.environmentId === null
            ? { type: "project-default" }
            : { type: "reuse", environmentId: caller.environmentId },
        parentThreadId: caller.id,
        lifecycleOwnerThreadId: caller.id,
        parentNotifications,
        visibility: "hidden",
        title: "Advisor",
        pluginMetadata: pending,
        prompt: files.read("consult", { threadId: caller.id }),
      });
      return id;
    }
    // A review from before this plugin reloaded goes on without a second request.
    const previous = await metadataOf(advisor.id);
    if (RUNNING.has(advisor.status) && !previous?.outcome) return advisor.id;
    // The provider doesn't identify the account. Keep a reset local to this
    // advisor and the model that actually ran, even if settings changed meanwhile.
    if (previous?.model === model.model) {
      const outcome = previous.outcome ?? (await recover(advisor.id, caller.id));
      if (
        outcome.state === "failed" &&
        outcome.retryAt !== undefined &&
        Date.now() < outcome.retryAt
      )
        throw new Error(outcome.reason);
    }
    await bb.sdk.threads.updatePluginMetadata({ threadId: advisor.id, set: pending });
    await bb.sdk.threads.update({ threadId: advisor.id, parentNotifications });
    await bb.sdk.threads.send({
      threadId: advisor.id,
      mode: "auto",
      model: model.model,
      reasoningLevel: model.reasoningLevel,
      ...tier,
      input: [{ type: "text", text, mentions: [] }],
    });
    return advisor.id;
  }

  async function addSummary(
    threadId: string,
    callerThreadId: string,
    advice: string,
    finishedAt: number,
  ) {
    const summary = await summarize(advice);
    // A newer failure or approval can share the same millisecond.
    const current = (await metadataOf(threadId))?.outcome;
    if (current?.state !== "advised" || current.finishedAt !== finishedAt) return;
    await store(
      threadId,
      summary === null
        ? { state: "approved", finishedAt }
        : { state: "advised", finishedAt, summary },
    );
    changed(callerThreadId);
  }

  /** Stores how an advisor's turn ended, and sums up its advice for the banner. */
  async function settle(threadId: string, callerThreadId: string, reply: Reply): Promise<Outcome> {
    const finishedAt = Date.now();
    if ("reason" in reply || isApproval(reply.advice)) {
      const outcome: Outcome =
        "reason" in reply
          ? { state: "failed", finishedAt, ...reply }
          : { state: "approved", finishedAt };
      await store(threadId, outcome);
      return outcome;
    }
    const outcome: Outcome = { state: "advised", finishedAt, summary: null };
    await store(threadId, outcome);
    void addSummary(threadId, callerThreadId, reply.advice, finishedAt).catch((error: unknown) =>
      bb.log.warn(`summary not stored: ${errorText(error)}`),
    );
    return outcome;
  }

  /** What an advisor's last turn left, and whether the user stopped it. */
  async function lastTurn(
    threadId: string,
    text: string | null,
  ): Promise<{ reply: Reply; stopped: boolean }> {
    const events = await bb.sdk.threads.events.list({
      threadId,
      types: ["turn/completed", "system/thread/interrupted"],
      order: "desc",
      limit: 2,
    });
    const end = events[0];
    if (
      end?.type === "system/thread/interrupted" ||
      (end?.type === "turn/completed" && end.data.status === "interrupted")
    ) {
      const stopped = events.some(
        ({ type, data }) => type === "system/thread/interrupted" && data.reason === "manual-stop",
      );
      return { reply: { reason: stopped ? "it was stopped" : "it was interrupted" }, stopped };
    }
    const advice = text?.trim() ?? "";
    if (!advice) return { reply: { reason: "it gave no answer" }, stopped: false };
    const reply = quotaFailure(advice, end?.createdAt ?? Date.now()) ?? { advice };
    return { reply, stopped: false };
  }

  /** A turn that ended during a plugin reload never sent us its settled event. */
  async function recover(threadId: string, callerThreadId: string) {
    const { output } = await bb.sdk.threads.output({ threadId });
    const { reply } = await lastTurn(threadId, output);
    return settle(threadId, callerThreadId, reply);
  }

  /** The review `threadId` is working on, while its caller waits for one. */
  async function reviewBy(threadId: string, callerThreadId: string) {
    const review = running.get(callerThreadId);
    if (review === undefined || review.repliedAt !== null) return undefined;
    return (await review.advisor.catch(() => null)) === threadId ? review : undefined;
  }

  async function advisorSettled(event: SettledEvent, callerThreadId: string) {
    if (event.outcome === "cancelled") return;
    const { thread } = event;
    const review = await reviewBy(thread.id, callerThreadId);
    let reply: Reply = { reason: "its thread was removed" };
    let stopped = false;
    try {
      if (event.outcome === "completed")
        ({ reply, stopped } = await lastTurn(thread.id, event.lastAssistantText));
      if (event.outcome === "failed") {
        const reason = event.error ?? "its turn failed";
        reply = quotaFailure(reason, Date.now()) ?? { reason };
      }
      if (event.outcome === "completed" || event.outcome === "failed")
        await settle(thread.id, callerThreadId, reply);
    } finally {
      if (review !== undefined) {
        // bb brings a paused caller the reply. Any other takes it in a call.
        if (thread.parentNotifications === "auto") running.delete(callerThreadId);
        review.repliedAt = Date.now();
        review.finish(reply);
      }
      changed(callerThreadId);
    }
    // Neither the user's own chat with the advisor nor a turn that failed needs more.
    if (review === undefined || event.outcome !== "completed") return;
    // bb wakes a paused caller itself, except when the user stopped its child.
    if (stopped && thread.parentNotifications === "auto") {
      const text = files.read("unavailable", { reason: "it was stopped" });
      await bb.sdk.threads.send({
        threadId: callerThreadId,
        senderThreadId: thread.id,
        mode: "auto",
        input: [{ type: "text", text, mentions: [] }],
      });
    }
    // Frees the advisor's process, which bb would keep for a while. A new request restarts it.
    const advisor = await bb.sdk.threads.get({ threadId: thread.id });
    if (advisor.status === "idle" && advisor.queuedMessageCount === 0)
      await bb.sdk.threads.stop({ threadId: thread.id });
  }

  async function callerSettled({ outcome, thread }: SettledEvent) {
    const review = running.get(thread.id);
    if (review === undefined || review.paused || outcome !== "completed") return;
    if (pauses(thread)) {
      // Waiting isn't finished: once read, the thread is neither unread nor announced as done.
      review.paused = true;
      await bb.sdk.threads.markRead({ threadId: thread.id });
    } else {
      // The turn that waited for this review is over, mostly because the user stopped it.
      if (review.repliedAt === null) await bb.sdk.threads.stop({ threadId: await review.advisor });
      else running.delete(thread.id);
    }
  }

  const callerOf = (thread: Pick<Thread, "originPluginId" | "parentThreadId">) =>
    thread.originPluginId === bb.pluginId ? thread.parentThreadId : null;

  bb.events.on("experimental_thread.settled", async (event) => {
    const callerThreadId = callerOf(event.thread);
    await (callerThreadId === null ? callerSettled(event) : advisorSettled(event, callerThreadId));
  });
  bb.events.on("thread.active", ({ thread }) => {
    const callerThreadId = callerOf(thread);
    if (callerThreadId !== null) changed(callerThreadId);
  });
  bb.events.on("interaction.pending", ({ thread }) => {
    const callerThreadId = callerOf(thread);
    if (callerThreadId !== null) changed(callerThreadId);
  });
  // bb has no event for an answered approval, but the advisor's log moves on after one.
  bb.events.on("experimental_thread.events", ({ thread }) => {
    const callerThreadId = blocked.has(thread.id) ? callerOf(thread) : null;
    if (callerThreadId !== null) changed(callerThreadId);
  });

  return {
    /** Asks the caller's advisor for advice, or joins the review it is already waiting for. */
    request(caller: Thread, model: AdvisorModel): Review {
      const current = running.get(caller.id);
      if (
        current !== undefined &&
        (current.repliedAt === null || Date.now() - current.repliedAt < KEEP_REPLY_MS)
      )
        return current;
      const { promise: reply, resolve: finish } = Promise.withResolvers<Reply>();
      const review: RunningReview = {
        advisor: ask(caller, model),
        finish,
        paused: false,
        repliedAt: null,
        async take(ms, signal) {
          if (signal.aborted) return null;
          const { promise: ended, resolve: end } = Promise.withResolvers<null>();
          const timer = setTimeout(end, ms, null);
          signal.addEventListener("abort", () => end(null), { once: true });
          const taken = await Promise.race([reply, ended]);
          clearTimeout(timer);
          // The caller's next call asks for a new review.
          if (taken !== null && running.get(caller.id) === review) running.delete(caller.id);
          return taken;
        },
      };
      running.set(caller.id, review);
      review.advisor.catch(() => running.delete(caller.id)).finally(() => changed(caller.id));
      return review;
    },

    /** The caller's advisor for its banner, or null when it never asked one. */
    async view(callerThreadId: string): Promise<Advisor | null> {
      const advisor = await find(callerThreadId);
      if (advisor === null) return null;
      const threadId = advisor.id;
      if (running.get(callerThreadId)?.repliedAt === null || RUNNING.has(advisor.status)) {
        const waits = advisor.hasPendingInteraction;
        if (waits) blocked.add(threadId);
        else blocked.delete(threadId);
        return { threadId, status: { state: waits ? "needs-approval" : "reviewing" } };
      }
      const stored = (await metadataOf(threadId))?.outcome;
      return { threadId, status: stored ?? (await recover(threadId, callerThreadId)) };
    },
  };
}
