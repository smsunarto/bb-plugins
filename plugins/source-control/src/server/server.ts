import {
  experimental_PluginRpcRefusal as Refusal,
  type BbPluginApi,
  type ExperimentalPluginRpcHandlersWithContext,
  type PluginAgentToolContext,
} from "@get-bb/plugin-sdk";
import { instructionFiles } from "@bb-plugins/instructions";
import { makePluginRuntime, type PluginRuntime } from "@bb-plugins/effect-bridge";
import { FORGE_DEADLINE_MS } from "../core/deadlines.ts";
import { Effect } from "effect";
import { z } from "zod";
import {
  ACTION_DEADLINE_MS,
  sourceControlHostContract,
  sourceControlHostSignals,
} from "../contract/host.ts";
import { sourceControlContract } from "../contract/rpc.ts";
import type { ChangeKey } from "../core/ids.ts";
import { createShipGroup, createShipThread } from "./ship-group.ts";
import { parseCheckoutWorkKey } from "../core/checkout-work.ts";
import { parsePrReference, prKey, prLookup } from "../core/watch.ts";
import { groupDirective, MAX_GROUP, shareDirective, type GroupEntry } from "../core/directive.ts";
import { execGh } from "../forge/exec-gh.ts";
import type { Exec } from "../forge/github.ts";
import { REPLY, replyTool } from "./batches.ts";
import { createAsk, type Ask } from "./ask.ts";
import { createPublish, createTrackOwnName, type Publish } from "./publish.ts";
import { createFixChecks, type FixChecks } from "./fix-checks.ts";
import { createCheckoutChat } from "./checkout-chat.ts";
import { createForgeSites, MERGE_DEADLINE_MS, type HostForge } from "./forge-sites.ts";
import {
  createGuides,
  type Guides,
  WRITE_GUIDE,
  writeGuideEnabled,
  writeGuideTool,
} from "./guides.ts";
import { HOST_DEADLINE_MS, type HostCalls } from "./host-calls.ts";
import { SharedWork } from "./shared.ts";
import { openStore, type Store } from "./store.ts";
import { createThreadChanges } from "./thread-changes.ts";
import { worktreeBaseTool, WORKTREE_BASE } from "./worktree-base.ts";
import { worktreeHostSetting } from "./worktree-host.ts";
import { createMoved, type Moved } from "./moved.ts";
import { createCheckoutReads, type CheckoutReads } from "./checkout-reads.ts";
import { CHECKOUT_CONCURRENCY } from "./local-read.ts";
import { checkoutId, createPlacements } from "./placement.ts";
import { fromAnotherSite, imageResponse } from "./pr-images.ts";
import { PR_IMAGE_PATH } from "../core/pr-images.ts";
import { localMatch } from "./review-change.ts";
import { withStackSummaryTags } from "./stack-summary.ts";

export type SourceControlDeps = {
  serverExec: Exec;
  now: () => number;
  /** How long a write may run on the host. */
  actionDeadlineMs?: number;
  /** How long a host read may take before it counts as slow. */
  hostDeadlineMs?: number;
  /** How long a checkout's workspace read may take before it counts as slow. */
  workspaceDeadlineMs?: number;
};

type HostClient = ReturnType<typeof hostClient>;
type Changes = ReturnType<typeof createThreadChanges>;
type Runtime = PluginRuntime<SharedWork>;

const files = instructionFiles(import.meta.url);
const SHARE_CHANGE = "source_control_share_change";

const hostClient = (bb: BbPluginApi) =>
  bb.hosts.experimental_client({
    contract: sourceControlHostContract,
    experimental_signals: sourceControlHostSignals,
  });

/** The checkout calls, bound to the host client. */
function checkoutCalls(host: HostClient): HostCalls {
  return {
    workspace: (hostId, input, options) => host.call("workspace", input, { hostId, ...options }),
    renewWatch: (hostId, path, options) =>
      host.call("renewWatch", { path }, { hostId, ...options }),
    vcsAction: (hostId, input, options) => host.call("vcsAction", input, { hostId, ...options }),
    patches: (hostId, input, options) => host.call("patches", input, { hostId, ...options }),
    range: (hostId, input, options) => host.call("range", input, { hostId, ...options }),
    baseHistory: (hostId, input, options) =>
      host.call("baseHistory", input, { hostId, ...options }),
    checkoutStatus: (hostId, input, options) =>
      host.call("checkoutStatus", input, { hostId, ...options }),
    checkoutFiles: (hostId, input, options) =>
      host.call("checkoutFiles", input, { hostId, ...options }),
    checkoutPatches: (hostId, input, options) =>
      host.call("checkoutPatches", input, { hostId, ...options }),
  };
}

/** The forge calls a host makes when it is the forge site. */
function forgeCalls(host: HostClient): HostForge {
  const options = (hostId: string, signal: AbortSignal) => ({
    hostId,
    signal,
    timeoutMs: FORGE_DEADLINE_MS,
  });
  return {
    accounts: (hostId, signal) => host.call("forgeAccounts", {}, options(hostId, signal)),
    pullRequest: (hostId, query, signal) =>
      host.call("forgeCall", { op: "pr.read", ...query }, options(hostId, signal)),
    setDraft: (hostId, write, signal) =>
      host.call("forgeWrite", { op: "pr.setDraft", ...write }, options(hostId, signal)),
    close: (hostId, write, signal) =>
      host.call("forgeWrite", { op: "pr.close", ...write }, options(hostId, signal)),
    // A merge is never retried, and may take GitHub longer than a read.
    merge: (hostId, write, signal) =>
      host.call("forgeMerge", write, { hostId, signal, timeoutMs: MERGE_DEADLINE_MS }),
    review: (hostId, input, signal) => host.call("forgeReview", input, options(hostId, signal)),
    submitReview: (hostId, write, signal) =>
      host.call("forgeSubmitReview", write, options(hostId, signal)),
  };
}

/** Writes to a pull request (draft or ready, merge), and what a merge needs. Never retried. */
function forgeHandlers(runtime: Runtime, changes: Changes) {
  return {
    // A write is not stopped by its caller leaving: only unloading the plugin stops it.
    forgeAction: ({ threadId, action, expected }) =>
      runtime.run(changes.forgeAction(threadId, action, expected)),
    changeForgeAction: ({ key, action, expected }) =>
      runtime.run(changes.review.forgeAction(key, action, expected)),
    mergePolicy: ({ key, number }, context) =>
      runtime.run(changes.review.mergePolicy(key, number), context.experimental_signal),
  } satisfies Partial<ExperimentalPluginRpcHandlersWithContext<typeof sourceControlContract>>;
}

type CheckoutChat = ReturnType<typeof createCheckoutChat>;

/** Fix checks: the composer's prompt, then the thread the reader sends. Starting it is never retried. */
function fixHandlers(runtime: Runtime, fix: FixChecks) {
  return {
    fixChecksPrompt: ({ key, head, checks }, context) =>
      runtime.run(fix.prompt(key, head, checks), context.experimental_signal),
    startFix: ({ key, head, request }) => fix.start(key, head, request),
  } satisfies Partial<ExperimentalPluginRpcHandlersWithContext<typeof sourceControlContract>>;
}

/** Coalesces rapid `checkoutChanged` bursts on the same checkout after the leading read. */
const CHECKOUT_SIGNAL_DEBOUNCE_MS = 250;

/** Fire-and-observe RPC helper: ignores client-disconnect aborts cleanly while the plugin is alive. */
async function runFireAndObserve(
  runtime: Runtime,
  effect: Effect.Effect<unknown, unknown>,
  signal: AbortSignal,
  disposed: () => boolean,
): Promise<{ ok: true }> {
  try {
    await runtime.run(effect, signal);
  } catch (error) {
    if (signal.aborted && !disposed()) return { ok: true as const };
    throw error;
  }
  return { ok: true as const };
}

/** The selected Change on the review page: its header, a read now, and its files, patches and commits. */
function changeReadHandlers(runtime: Runtime, review: Changes["review"], disposed: () => boolean) {
  return {
    changeDetail: ({ keys, prNumber, threadId }, context) =>
      prNumber === undefined
        ? review.detail(keys)
        : runtime.run(review.prLinkDetail(keys[0]!, threadId), context.experimental_signal),
    stackSummary: ({ key }) => review.stackSummary(key),
    refreshChange: ({ key }, context) =>
      runFireAndObserve(runtime, review.retry(key), context.experimental_signal, disposed),
    retrySignIns: (_input, context) =>
      runFireAndObserve(runtime, review.retrySignIns, context.experimental_signal, disposed),
    retryAccount: ({ login }, context) =>
      runFireAndObserve(runtime, review.retryAccount(login), context.experimental_signal, disposed),
    changeFiles: ({ key, revision }, context) =>
      runtime.run(review.files(key, revision), context.experimental_signal),
    changePatches: ({ key, revision, paths }, context) =>
      runtime.run(review.patches(key, revision, paths), context.experimental_signal),
    changeCommits: ({ key, revision }, context) =>
      runtime.run(review.commits(key, revision), context.experimental_signal),
  } satisfies Partial<ExperimentalPluginRpcHandlersWithContext<typeof sourceControlContract>>;
}

/** Read-only histories of the thread's checkout: the target under the base. */
function historyHandlers(runtime: Runtime, changes: Changes) {
  return {
    baseHistory: ({ threadId, from, limit }, context) =>
      runtime.run(changes.baseHistory(threadId, from, limit), context.experimental_signal),
  } satisfies Partial<ExperimentalPluginRpcHandlersWithContext<typeof sourceControlContract>>;
}

/** A Change's reading guide and viewed marks; only the review page's open starts a run. */
function guideHandlers(guides: Guides) {
  return {
    guideForChange: ({ keys }) => guides.read(keys),
    openGuide: ({ key }) => guides.open(key),
    rewriteGuide: ({ key }) => guides.rewrite(key),
    setViewed: ({ key, path, blob, viewed }) => {
      guides.setViewed(key, path, blob, viewed);
      return { ok: true as const };
    },
    setViewedBatch: ({ key, marks, viewed }) => {
      guides.setViewedBatch(key, marks, viewed);
      return { ok: true as const };
    },
  } satisfies Partial<ExperimentalPluginRpcHandlersWithContext<typeof sourceControlContract>>;
}

/** Create PR: a child thread per branch that writes and opens the pull request; Ship all: one message. */
function publishHandlers(
  publish: Publish,
  shipGroup: ReturnType<typeof createShipGroup>,
  shipThread: ReturnType<typeof createShipThread>,
) {
  return {
    shipGroup: ({ threadId, changes }) => shipGroup(threadId, changes),
    shipThread: ({ threadId, at, mode, expected }) => shipThread(threadId, at, mode, expected),
    createPullRequest: ({ threadId, branch, head }) => publish.create(threadId, branch, head),
    publishRequests: async ({ threadId }) => ({ requests: await publish.requests(threadId) }),
  } satisfies Partial<ExperimentalPluginRpcHandlersWithContext<typeof sourceControlContract>>;
}

/** The Change's Ask thread, and a thread to fix a checkout's missing tool. */
function askHandlers(ask: Ask) {
  return {
    askForChange: ({ keys }) => ask.read(keys),
    ask: (question) => ask.ask(question),
    openAskAsThread: ({ key }) => ask.openAsThread(key),
    askToFix: ({ threadId }) => ask.toFix(threadId),
  } satisfies Partial<ExperimentalPluginRpcHandlersWithContext<typeof sourceControlContract>>;
}

/** A Change's review items, drafts and selection, and sending batches. */
function reviewHandlers(runtime: Runtime, review: Changes["review"]) {
  const { items, batches } = review;
  return {
    reviewForChange: ({ keys }) => items.read(keys),
    saveDraft: ({ key, draft }) => ({ ok: true as const, draft: items.saveDraft(key, draft) }),
    deleteDraft: ({ key, id }) => {
      items.deleteDraft(key, id);
      return { ok: true as const };
    },
    setSelected: ({ key, ids, selected }) => {
      items.setSelected(key, ids, selected);
      return { ok: true as const };
    },
    dismissItem: ({ key, id }) => {
      items.dismiss(key, id);
      return { ok: true as const };
    },
    setTray: ({ key, tray }) => {
      items.setTray(key, tray);
      return { ok: true as const };
    },
    agentTargets: async ({ key, opener }) => ({ targets: await batches.targets(key, opener) }),
    // A send is not stopped by its caller leaving: a retry with the same id finds where it got to.
    sendBatch: ({ key, batch }) => runtime.run(batches.send(key, batch)),
    stopAgent: ({ key, batchId }) => batches.stop(key, batchId),
    changeConversation: ({ key }, context) =>
      runtime.run(items.conversation(key), context.experimental_signal),
  } satisfies Partial<ExperimentalPluginRpcHandlersWithContext<typeof sourceControlContract>>;
}

/**
 * bb resumes a page's watches while the plugin is still registering, after a
 * reload or a restart, when host calls are refused. A service starts only once
 * the plugin is active, so watches wait for it.
 */
function activation(bb: BbPluginApi) {
  let activate = () => {};
  const active = new Promise<void>((resolve) => {
    activate = resolve;
  });
  bb.background.service("activation", {
    start(signal) {
      activate();
      return new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve()));
    },
  });
  return <A, E>(work: Effect.Effect<A, E>) =>
    Effect.andThen(
      Effect.promise(() => active),
      work,
    );
}

/** An open list only shortens the background reader's waits: its rows are kept fresh either way. */
function watchPageOpen(bb: BbPluginApi, runtime: Runtime, review: Changes["review"]) {
  bb.rpc.experimental_whileWatched("reviewPageOpen", (_read, signal) =>
    runtime.run(review.watchPage, signal).then(
      () => undefined,
      () => undefined,
    ),
  );
}

function registerRpc(
  bb: BbPluginApi,
  runtime: Runtime,
  changes: Changes,
  guides: Guides,
  ask: Ask,
  moved: Moved,
  publish: Publish,
  ship: { group: ReturnType<typeof createShipGroup>; thread: ReturnType<typeof createShipThread> },
  fix: FixChecks,
  checkoutChat: CheckoutChat,
  reads: CheckoutReads,
  disposed: () => boolean,
) {
  const afterRegistration = activation(bb);
  const items = changes.review.items;
  bb.rpc.register(
    sourceControlContract,
    {
      changeForThread: ({ keys }) => changes.read(keys),
      statusForThread: ({ keys }) => changes.status(keys),
      // A caller that stops waiting stops only its wait; the shared read still lands in the store.
      refreshThread: ({ threadId, reprobe, at }, context) => {
        // A card reads only through the thread it is in.
        if (at !== undefined && parseCheckoutWorkKey(at)?.threadId !== threadId)
          throw new Refusal({
            code: "invalid",
            message: "This card names no checkout of this thread's.",
          });
        return runFireAndObserve(
          runtime,
          at === undefined
            ? reprobe
              ? changes.retry(threadId)
              : changes.refresh(threadId)
            : reprobe
              ? Effect.andThen(Effect.sync(changes.reprobe), changes.checkoutWork.retry(at))
              : changes.checkoutWork.refresh(at),
          context.experimental_signal,
          disposed,
        );
      },
      patches: ({ threadId, source }, context) =>
        runtime.run(changes.patches(threadId, source), context.experimental_signal),
      checkoutStatus: ({ environmentId, base }, context) =>
        runtime.run(reads.status(environmentId, base), context.experimental_signal),
      checkoutFiles: ({ environmentId, target }, context) =>
        runtime.run(reads.files(environmentId, target), context.experimental_signal),
      checkoutPatches: ({ environmentId, target, files }, context) =>
        runtime.run(reads.patches(environmentId, target, files), context.experimental_signal),
      ...historyHandlers(runtime, changes),
      ...fixHandlers(runtime, fix),
      checkoutChat: (input) => checkoutChat(input),
      // A write is not stopped by its caller leaving: only unloading the plugin stops it.
      vcsAction: ({ threadId, action, expected }) =>
        runtime.run(changes.act(threadId, action, expected)),
      checksForChange: ({ keys }) => changes.checks(keys),
      reviewPageOpen: () => ({ ok: true as const }),
      pageSources: (_input, context) =>
        runtime.run(changes.review.pageSources(), context.experimental_signal),
      inbox: ({ keys }) => changes.review.inbox(keys),
      retryHost: ({ hostId }, context) =>
        runFireAndObserve(
          runtime,
          changes.review.retryHost(hostId),
          context.experimental_signal,
          disposed,
        ),
      hostChanges: ({ keys }, context) =>
        runtime.run(changes.review.hostChanges(keys), context.experimental_signal),
      checkoutHosts: (_input, context) =>
        runtime.run(changes.review.checkoutHosts(), context.experimental_signal),
      ...changeReadHandlers(runtime, changes.review, disposed),
      ...changes.checkoutWork.handlers,
      ...forgeHandlers(runtime, changes),
      ...reviewHandlers(runtime, changes.review),
      ...guideHandlers(guides),
      ...askHandlers(ask),
      ...publishHandlers(publish, ship.group, ship.thread),
      ...moved.handlers,
    },
    { experimental_discoverable: true },
  );
  bb.rpc.experimental_whileWatched("changeForThread", (read, signal) => {
    if (!("key" in read)) return undefined;
    // Ends when the last watcher leaves, which interrupts the watch.
    return runtime.run(afterRegistration(changes.watch(read.key)), signal).then(
      () => undefined,
      () => undefined,
    );
  });
  // The review page: the open Change is read only while a page watches it.
  const watchWith =
    <K extends string>(watch: (key: K) => Effect.Effect<unknown, unknown>) =>
    (read: { key?: string } | object, signal: AbortSignal) => {
      if (!("key" in read) || typeof read.key !== "string") return undefined;
      return runtime.run(afterRegistration(watch(read.key as K)), signal).then(
        () => undefined,
        () => undefined,
      );
    };
  watchPageOpen(bb, runtime, changes.review);
  bb.rpc.experimental_whileWatched("changeDetail", watchWith(changes.review.watchChange));
  bb.rpc.experimental_whileWatched("workAtCheckout", watchWith(changes.checkoutWork.watch));
  // Items read from the store only; a watcher brings any behind the Change's head up to it.
  bb.rpc.experimental_whileWatched(
    "reviewForChange",
    watchWith((key: ChangeKey) => Effect.sync(() => items.settleIfBehind(key))),
  );
  bb.rpc.experimental_whileWatched("statusForThread", (read, signal) => {
    if (!("key" in read)) return undefined;
    return runtime.run(afterRegistration(changes.glance(read.key)), signal).then(
      () => undefined,
      () => undefined,
    );
  });
}

/**
 * The pull request text's GitHub images, which the page points here: a
 * redirect to GitHub, or the failed state as an image. bb's "local" auth
 * admits the page's own origin and a plain image request, which sends none.
 */
function registerImageRoute(
  bb: BbPluginApi,
  runtime: Runtime,
  changes: Changes,
  disposed: () => boolean,
) {
  bb.http.route("GET", PR_IMAGE_PATH, async (context) => {
    if (fromAnotherSite(context.req.raw.headers))
      return imageResponse({
        kind: "rejected",
        reason: "Images are served to bb's own page.",
        status: 403,
      });
    const url = new URL(context.req.url);
    try {
      const answer = await runtime.run(
        changes.review.images.image(
          url.searchParams.get("change") ?? undefined,
          url.searchParams.get("src") ?? undefined,
        ),
        context.req.raw.signal,
      );
      return imageResponse(answer);
    } catch (error) {
      if (context.req.raw.signal.aborted && !disposed()) return new Response(null, { status: 499 });
      throw error;
    }
  });
}

function listen(
  bb: BbPluginApi,
  runtime: Runtime,
  host: HostClient,
  changes: Changes,
  guides: Guides,
  ask: Ask,
  moved: Moved,
  disposed: () => boolean,
) {
  // Leading + trailing per-checkout debounce: first signal runs immediately; rapid bursts coalesce.
  const signalState = new Map<
    string,
    { hostId: string; path: string; timer: ReturnType<typeof setTimeout>; pending: boolean }
  >();
  bb.onDispose(() => {
    for (const entry of signalState.values()) clearTimeout(entry.timer);
    signalState.clear();
  });
  const triggerCheckoutSignal = (hostId: string, path: string) => {
    const id = checkoutId({ hostId, path });
    const existing = signalState.get(id);
    if (existing) {
      existing.pending = true;
      return;
    }
    const scheduleCooldown = () => {
      const entry = {
        hostId,
        path,
        pending: false,
        timer: setTimeout(() => {
          signalState.delete(id);
          if (disposed() || !entry.pending) return;
          scheduleCooldown();
          runtime.fork(changes.checkoutChanged(hostId, path));
        }, CHECKOUT_SIGNAL_DEBOUNCE_MS),
      };
      signalState.set(id, entry);
    };
    scheduleCooldown();
    runtime.fork(changes.checkoutChanged(hostId, path));
  };

  bb.onDispose(
    host.experimental_onSignal("checkoutChanged", ({ hostId, payload }) => {
      if (disposed()) return;
      const unique = [...new Set(payload.paths)];
      if (unique.length === 1) {
        triggerCheckoutSignal(hostId, unique[0]!);
        return;
      }
      const immediate: string[] = [];
      for (const path of unique) {
        const id = checkoutId({ hostId, path });
        const existing = signalState.get(id);
        if (existing) {
          existing.pending = true;
          continue;
        }
        const entry = {
          hostId,
          path,
          pending: false,
          timer: setTimeout(() => {
            signalState.delete(id);
            if (disposed() || !entry.pending) return;
            triggerCheckoutSignal(hostId, path);
          }, CHECKOUT_SIGNAL_DEBOUNCE_MS),
        };
        signalState.set(id, entry);
        immediate.push(path);
      }
      if (immediate.length > 0) {
        runtime.fork(
          Effect.forEach(immediate, (path) => changes.checkoutChanged(hostId, path), {
            concurrency: CHECKOUT_CONCURRENCY,
            discard: true,
          }),
        );
      }
    }),
  );
  const turnEnded = (
    threadId: string,
    failed: boolean,
    reply: string | null,
    error: string | null = null,
  ) => {
    runtime.fork(changes.checkoutWork.turnEnded(threadId));
    changes.review.batches.threadStatus(threadId, failed ? "failed" : "idle");
    // A guide run that stops without writing failed with what it said; either way its slot is free.
    guides.threadEnded(threadId, { said: reply, error });
    // A thread that stops working hears what its watched pull requests did meanwhile.
    moved.threadSettled(threadId, reply);
  };
  // The Changes list hears of a turn's work at its end. A hidden run is not the reader's work,
  // and placing it would list its checkout.
  const checkoutMayHaveMoved = (thread: { id: string; visibility: string }) => {
    if (thread.visibility !== "hidden")
      runtime.fork(
        Effect.andThen(changes.review.turnEnded(thread.id), changes.settleOwn(thread.id)),
      );
  };
  // The idle event carries the closing reply, so no thread's events are listed to find it.
  bb.events.on("thread.idle", ({ thread, lastAssistantText }) => {
    turnEnded(thread.id, false, lastAssistantText ?? null);
    checkoutMayHaveMoved(thread);
  });
  // A failed turn wrote no closing reply: there is no landed directive to look for.
  bb.events.on("thread.failed", ({ thread, error }) => {
    turnEnded(thread.id, true, null, error ?? null);
    checkoutMayHaveMoved(thread);
  });
  // An agent a batch went to: "fixing" while it runs, gone once archived.
  bb.events.on("thread.active", ({ thread }) =>
    changes.review.batches.threadStatus(thread.id, "running"),
  );
  bb.events.on("thread.archived", ({ thread }) => {
    changes.review.batches.threadStatus(thread.id, "gone");
    guides.threadEnded(thread.id);
    moved.threadGone(thread.id);
  });
  bb.events.on("thread.deleted", ({ thread }) => {
    changes.threadDeleted(thread.id);
    ask.threadDeleted(thread.id);
    moved.threadGone(thread.id);
  });
  // A removed machine's checkouts and reads go with it; an offline one keeps them.
  bb.events.on("experimental_host.deleted", ({ host }) => {
    changes.review.forgetHost(host.id);
  });
}

const shareTargetSchema = z.union([
  z.object({ branch: z.string().min(1) }).strict(),
  z.object({ pullRequest: z.string().min(1), takeOver: z.boolean().optional() }).strict(),
]);
const shareChangeInput = z
  .object({
    targets: z.array(shareTargetSchema).min(1).max(MAX_GROUP).optional(),
    owned: z.boolean().optional(),
  })
  .strict();

/** One share target as a Change at the head shared, or why it is not one. */
async function shareTarget(
  threadId: string,
  target: z.infer<typeof shareTargetSchema>,
  changes: Changes,
  moved: Moved,
): Promise<GroupEntry | string> {
  if ("branch" in target) {
    const found = changes.branchChange(threadId, target.branch);
    return "problem" in found ? found.problem : { key: found.key, revision: found.head };
  }
  const ref = parsePrReference(target.pullRequest);
  if (!ref) return `${target.pullRequest} is not a GitHub pull request.`;
  const lookup = prLookup(ref);
  const found = (await moved.handlers.legacyChange({ keys: [lookup], threadId }))[lookup];
  return found?.key
    ? { key: found.key, revision: null }
    : `${target.pullRequest}: ${found?.problem ?? "Source Control cannot find it."}`;
}

/**
 * The calling thread's Change as a card, or several branches and pull
 * requests as one card: the directive names their keys and heads, nothing else.
 */
function shareChangeTool(runtime: Runtime, changes: Changes, moved: Moved) {
  return {
    name: SHARE_CHANGE,
    ...files.tool(SHARE_CHANGE),
    presentation: {
      label: { pending: "Sharing the Change", completed: "Shared the Change" },
    },
    parameters: shareChangeInput,
    async execute(input: z.infer<typeof shareChangeInput>, { threadId }: PluginAgentToolContext) {
      // Called mid-turn, so the store may predate the thread's latest commit: read it now.
      if (!changes.keyOf(threadId)) changes.reprobe();
      await runtime.run(changes.settleNow(threadId));
      const { ownership } = moved;
      if (input.owned && input.targets) throw new Error("Choose owned or targets.");
      if (input.owned || input.targets) {
        await ownership.refresh(threadId);
        const targets: z.infer<typeof shareTargetSchema>[] =
          input.targets ?? ownership.list(threadId).map((ref) => ({ pullRequest: prKey(ref) }));
        if (!targets.length) throw new Error("No pull requests recorded for this thread.");
        if (targets.length > MAX_GROUP) throw new Error("Share at most 25 targets at a time.");
        const found = await Promise.all(
          targets.map((target) => shareTarget(threadId, target, changes, moved)),
        );
        const problems = found.filter((entry) => typeof entry === "string");
        if (problems.length > 0)
          throw new Error(`Nothing was shared. Fix these and call again:\n${problems.join("\n")}`);
        const entries = found.filter((entry) => typeof entry !== "string");
        if (new Set(entries.map((entry) => entry.key)).size !== entries.length)
          throw new Error(
            "Two targets are the same Change. Name each branch or pull request once.",
          );
        const deliveries = entries.flatMap(({ key }, index) => {
          const target = targets[index]!;
          if ("branch" in target) return ownership.branch(key);
          const ref = parsePrReference(target.pullRequest)!;
          return [{ ref, key, takeOver: target.takeOver === true }];
        });
        ownership.check(threadId, deliveries);
        ownership.remember(
          threadId,
          deliveries.map(({ ref }) => ref),
        );
        // One target is the single card: a grouped card holds at least two.
        const [only] = entries;
        return entries.length === 1 && only
          ? shareDirective(only.key, only.revision)
          : groupDirective(entries);
      }
      const key = changes.keyOf(threadId);
      if (!key)
        throw new Error(
          "This thread has no branch of its own in its checkout yet. For work committed elsewhere, pass `targets` with its pull request; for uncommitted work here, write `::source-control` on its own line instead.",
        );
      // The no-input form already resolved this thread's own checkout.
      const detail = changes.review.detail([key])[key];
      const attached = ownership.branch(key);
      if (attached.length) {
        await ownership.refresh(threadId);
        ownership.check(threadId, attached);
        ownership.remember(
          threadId,
          attached.map(({ ref }) => ref),
        );
      }
      const head = detail?.state === "change" ? detail.head : null;
      return shareDirective(key, head);
    },
  };
}

/**
 * Only authors may share work. Every thread can answer
 * review comments: a batch can reach a running thread, whose session keeps the
 * tools it started with.
 */
function registerAgents(
  bb: BbPluginApi,
  runtime: Runtime,
  changes: Changes,
  guides: Guides,
  moved: Moved,
) {
  bb.agents.registerTool(writeGuideTool(guides));
  bb.agents.registerTool(shareChangeTool(runtime, changes, moved));
  bb.agents.registerTool(
    worktreeBaseTool((threadId) => runtime.run(changes.worktreeSource(threadId))),
  );
  bb.agents.registerTool(replyTool(changes.review.batches));
  moved.register();
  bb.agents.configure((session) => {
    const authors = moved.configure(session);
    return {
      tools: [
        ...(writeGuideEnabled(session) ? [WRITE_GUIDE] : []),
        ...(authors.own ? [SHARE_CHANGE, WORKTREE_BASE] : []),
        REPLY,
        ...authors.tools,
      ],
      skills: authors.skills,
    };
  });
}

const DEFAULT_GUIDE_PROVIDER = "claude-code";
const DEFAULT_GUIDE_MODEL = "claude-opus-5-6";

/** Which model writes guides; defaults to Claude Code on the latest Opus. */
function guideSettings(bb: BbPluginApi) {
  const settings = bb.settings.define({
    guideProvider: {
      type: "string",
      label: "Guide provider",
      description:
        "Provider for the hidden runs that write a Change's reading guide. Defaults to claude-code.",
      default: DEFAULT_GUIDE_PROVIDER,
    },
    guideModel: {
      type: "string",
      label: "Guide model",
      description:
        "Model for those runs. Defaults to claude-opus-5-6 when using claude-code; leave empty with another provider to use that provider's default.",
      default: DEFAULT_GUIDE_MODEL,
    },
  });
  return async () => {
    const values = await settings.get();
    const providerId = values.guideProvider.trim() || DEFAULT_GUIDE_PROVIDER;
    const rawModel = values.guideModel.trim();
    const model = rawModel || (providerId === DEFAULT_GUIDE_PROVIDER ? DEFAULT_GUIDE_MODEL : "");
    return { providerId, ...(model ? { model } : {}) };
  };
}

/** The Changes list's one background reader: starts once the plugin is active, stops with it. */
function registerKeepFresh(bb: BbPluginApi, runtime: Runtime, changes: Changes) {
  bb.background.service("keep-fresh", { start: runtime.service(changes.review.keepFresh) });
}

function registerReconcileService(bb: BbPluginApi, guides: Guides, changes: Changes) {
  // Once active: waiting guide runs start, and running guides/batches a restart left are reconciled.
  bb.background.service("guides", {
    start(signal) {
      guides.resume();
      changes.review.batches.reconcile();
      return new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve()));
    },
  });
}

function registerShipAndSupport(
  bb: BbPluginApi,
  runtime: Runtime,
  host: HostClient,
  store: Store,
  sites: ReturnType<typeof createForgeSites>,
  changes: Changes,
  guides: Guides,
  ask: Ask,
  moved: Moved,
  placements: ReturnType<typeof createPlacements>,
  worktreeHost: ReturnType<typeof worktreeHostSetting>,
  deps: SourceControlDeps,
  disposed: () => boolean,
) {
  // Before an agent may push: Create PR, Ship to main and Ship all point the branch at its own name.
  const track = createTrackOwnName({
    host: checkoutCalls(host),
    actionDeadlineMs: deps.actionDeadlineMs ?? ACTION_DEADLINE_MS,
  });
  registerRpc(
    bb,
    runtime,
    changes,
    guides,
    ask,
    moved,
    createPublish({ bb, store, track }),
    {
      group: createShipGroup({
        bb,
        detail: changes.review.detail,
        store,
        track,
        ownership: moved.ownership,
      }),
      thread: createShipThread({
        bb,
        read: changes.read,
        readAt: changes.checkoutWork.read,
        track,
      }),
    },
    createFixChecks({ bb, store, sites, worktreeHost }),
    createCheckoutChat({ bb, store }),
    createCheckoutReads({
      host: checkoutCalls(host),
      placements,
      hostDeadlineMs: deps.hostDeadlineMs ?? HOST_DEADLINE_MS,
    }),
    disposed,
  );
  registerAgents(bb, runtime, changes, guides, moved);
  registerImageRoute(bb, runtime, changes, disposed);
  listen(bb, runtime, host, changes, guides, ask, moved, disposed);
}

/** The plugin with its outside world injected, for tests. */
export function createSourceControl(deps: SourceControlDeps) {
  return async function plugin(bb: BbPluginApi): Promise<void> {
    let disposed = false;
    const isDisposed = () => disposed;
    bb.onDispose(() => {
      disposed = true;
    });
    const runtime = await makePluginRuntime(bb, SharedWork.layer);
    const host = hostClient(bb);
    const store: Store = openStore(bb);
    const share = await runtime.run(SharedWork);
    const worktreeHost = worktreeHostSetting(bb);
    const invalidate = (tags: readonly string[]) => {
      if (!disposed) bb.rpc.experimental_invalidate(withStackSummaryTags(store, tags));
    };
    const fork = (work: Parameters<Runtime["fork"]>[0]) => {
      if (!disposed) runtime.fork(work);
    };
    const placements = createPlacements({ bb, store, now: deps.now });
    const sites = createForgeSites({
      serverExec: deps.serverExec,
      now: deps.now,
      host: forgeCalls(host),
      // The checkouts' own lookup, so a Retry that asks again asks for both.
      connected: (hostId, options) => changes.connected(hostId, options),
    });
    const changes: Changes = createThreadChanges({
      bb,
      store,
      sites,
      share,
      host: checkoutCalls(host),
      now: deps.now,
      disposed: isDisposed,
      actionDeadlineMs: deps.actionDeadlineMs ?? ACTION_DEADLINE_MS,
      fork,
      worktreeHost,
      ...(deps.hostDeadlineMs === undefined ? {} : { hostDeadlineMs: deps.hostDeadlineMs }),
      ...(deps.workspaceDeadlineMs === undefined
        ? {}
        : { workspaceDeadlineMs: deps.workspaceDeadlineMs }),
      // Bound below: the guides are built from these Changes.
      // A first run only: the server never retries a guide on its own.
      pathReviewsMoved: (keys, checkout) => guides.checkoutRead(keys, checkout),
    });
    const detailOf = (key: ChangeKey) => changes.review.detail([key])[key]!;
    const guides = createGuides({
      bb,
      store,
      detail: detailOf,
      refresh: changes.review.refresh,
      files: changes.review.files,
      invalidate,
      fork,
      now: deps.now,
      model: guideSettings(bb),
      worktreeHost,
      runsAt: changes.paths.runsAt,
      checkoutOf: (key) => localMatch(store, key)?.placement ?? null,
    });
    registerReconcileService(bb, guides, changes);
    registerKeepFresh(bb, runtime, changes);
    const ask = createAsk({
      bb,
      store,
      detail: detailOf,
      owners: changes.owners,
      invalidate,
      now: deps.now,
      worktreeHost,
    });
    const moved = createMoved({
      bb,
      store,
      read: sites.backgroundRead,
      readPublications: (threadId) => runtime.run(changes.readPublications(threadId)),
      threadForgeHost: placements.threadForgeHost,
      run: (effect, signal) => runtime.run(effect, signal),
      invalidate,
      now: deps.now,
    });
    registerShipAndSupport(
      bb,
      runtime,
      host,
      store,
      sites,
      changes,
      guides,
      ask,
      moved,
      placements,
      worktreeHost,
      deps,
      isDisposed,
    );
  };
}

export default createSourceControl({ serverExec: execGh, now: Date.now });
