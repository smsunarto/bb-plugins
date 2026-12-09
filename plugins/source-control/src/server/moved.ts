/**
 * Pull request watches, landed work, the `bb review` command, the babysit
 * skill, the reviewer's standing instructions, and `legacyChange` lookups for
 * PR links and historical `::code-review` cards.
 */
import { createHash } from "node:crypto";
import {
  defineCli,
  type BbPluginApi,
  type ExperimentalPluginRpcHandlersWithContext,
  type PluginAgentConfigurationContext,
  type PluginAgentToolContext,
} from "@get-bb/plugin-sdk";
import { instructionFiles } from "@bb-plugins/instructions";
import { Effect } from "effect";
import { z } from "zod";
import type { Placement } from "../core/change.ts";
import { changeKeySchema, prWatchTag, type ChangeKey } from "../core/ids.ts";
import {
  loginSchema,
  parsePrReference,
  prKey,
  type CommitRef,
  type Landed,
  type PrRef,
  type WatchRead,
} from "../core/watch.ts";
import type { sourceControlContract } from "../contract/rpc.ts";
import type { ReviewAnswer, ReviewRead } from "../forge/review.ts";
import type { ForgeHost, ForgeSites, SiteOutcome } from "./forge-sites.ts";
import { createLanded, SHARE_LANDED } from "./landed.ts";
import type { createPlacements } from "./placement.ts";
import { createPrWatcher, WATCH_PR } from "./pr-watch.ts";
import { rowsOf } from "./review-sources.ts";
import { playbook } from "./review-cli.ts";
import type { Store } from "./store.ts";

const files = instructionFiles(import.meta.url);

type BackgroundRead = ForgeSites["backgroundRead"];

const quiet = new Set(["side-chat", "review"]);
const answering = /^(Arena|Review) \((Claude|Codex)\)(?: — .+)?$/;
const NOT_OWNERS = new Set(["review", "guide", "ask"]);

/** Historical code-review id for a GitButler branch: first 12 hex of sha256(host, path, branch). */
function legacyBranchId(hostId: string, path: string, branch: string): string {
  return createHash("sha256").update(`${hostId}\0${path}\0${branch}`).digest("hex").slice(0, 12);
}

/**
 * Authors own their pull requests: they watch and land them. Review, guide
 * and Ask threads, and answering reviewer children, receive only their brief.
 */
export function ownsPullRequests(session: PluginAgentConfigurationContext): boolean {
  const { parentThreadId, title } = session.thread;
  const kind = (session.pluginMetadata as { kind?: unknown }).kind;
  return !(
    quiet.has(session.origin.pluginId ?? "") ||
    (typeof kind === "string" && NOT_OWNERS.has(kind)) ||
    (parentThreadId && answering.test(title ?? ""))
  );
}

/** The ChangeKey of a pull request from its head branch, as a checkout of it would derive it. */
function prChangeKey(ref: PrRef, head: { headOwner: string; branch: string }): ChangeKey {
  return changeKeySchema.parse(
    `gh:${ref.owner.toLowerCase()}/${ref.repo.toLowerCase()}:${head.headOwner.toLowerCase()}:${head.branch}`,
  );
}

const repoOf = (ref: { owner: string; repo: string }) => ({ owner: ref.owner, name: ref.repo });

/** The composer banner's reads of a thread's watches, and its Unwatch. */
function watchHandlers(watcher: ReturnType<typeof createPrWatcher>) {
  return {
    prWatches: ({ keys }) =>
      Object.fromEntries(keys.map((threadId) => [threadId, watchesOf(watcher, threadId)])),
    stopPrWatch: async ({ threadId, ref }) => ({ stopped: await watcher.stop(threadId, ref) }),
  } satisfies Partial<ExperimentalPluginRpcHandlersWithContext<typeof sourceControlContract>>;
}

/** One thread's watches as the banner shows them. */
function watchesOf(watcher: ReturnType<typeof createPrWatcher>, threadId: string) {
  return {
    watches: watcher.list(threadId).map((record) => ({
      ref: record.ref,
      account: record.account,
      url: record.url,
      title: record.title,
      state: record.state,
      mergeState: record.mergeState,
      checks: record.checks,
      polledAt: record.polledAt,
      error: record.error,
      ended: record.ended,
    })),
  };
}

export function createMoved(deps: {
  bb: BbPluginApi;
  store: Store;
  read: BackgroundRead;
  threadForgeHost: ReturnType<typeof createPlacements>["threadForgeHost"];
  run: <A>(effect: Effect.Effect<A>, signal?: AbortSignal) => Promise<A>;
  invalidate: (tags: readonly string[]) => void;
  now: () => number;
}) {
  const { bb, store } = deps;
  const placementsOf = (threadId: string): Placement[] => {
    const where = store.placement(threadId);
    return where?.state === "checkout" ? [where.placement] : [];
  };
  const read = (
    login: string | null,
    repo: { owner: string; name: string },
    what: ReviewRead,
    threadId: string | null,
    signal?: AbortSignal,
  ) => {
    const placements = threadId ? placementsOf(threadId) : store.checkouts();
    const fallback =
      threadId && placements.length === 0 ? deps.threadForgeHost(threadId) : undefined;
    return deps.run(deps.read(login, repo, what, placements, "any", fallback), signal);
  };
  const narrow = <K extends ReviewAnswer["kind"], T>(
    outcome: SiteOutcome<ReviewAnswer>,
    kind: K,
    pick: (answer: Extract<ReviewAnswer, { kind: K }>) => T,
  ): SiteOutcome<T> =>
    !outcome.ok
      ? outcome
      : outcome.value.kind === kind
        ? {
            ok: true,
            login: outcome.login,
            value: pick(outcome.value as Extract<ReviewAnswer, { kind: K }>),
          }
        : { ok: false, reason: "failed", message: "GitHub answered something else." };

  const readLandedGrouped = async (
    login: string | null,
    listed: { prs: PrRef[]; commits: CommitRef[] },
    threadId: string | null,
    signal?: AbortSignal,
  ): Promise<SiteOutcome<Landed>> => {
    const first: { owner: string; repo: string } | undefined = listed.prs[0] ?? listed.commits[0];
    if (!first) return { ok: false, reason: "failed", message: "Nothing listed." };
    type Group = {
      repo: { owner: string; name: string };
      prs: { index: number; ref: PrRef }[];
      commits: { index: number; ref: CommitRef }[];
    };
    const groups = new Map<string, Group>();
    const groupOf = (owner: string, repo: string) => {
      const key = `${owner}/${repo}`.toLowerCase();
      let group = groups.get(key);
      if (!group) {
        group = { repo: { owner, name: repo }, prs: [], commits: [] };
        groups.set(key, group);
      }
      return group;
    };
    listed.prs.forEach((ref, index) => groupOf(ref.owner, ref.repo).prs.push({ index, ref }));
    listed.commits.forEach((ref, index) =>
      groupOf(ref.owner, ref.repo).commits.push({ index, ref }),
    );
    if (login !== null || groups.size <= 1) {
      return narrow(
        await read(
          login,
          repoOf(first),
          { kind: "landed", prs: listed.prs, commits: listed.commits },
          threadId,
          signal,
        ),
        "landed",
        (a) => a.landed,
      );
    }
    const prResults = Array.from<Landed["prs"][number]>({ length: listed.prs.length });
    const commitResults = Array.from<Landed["commits"][number]>({ length: listed.commits.length });
    let resolvedLogin: string | null = null;
    for (const group of groups.values()) {
      const outcome = narrow(
        await read(
          null,
          group.repo,
          {
            kind: "landed",
            prs: group.prs.map((entry) => entry.ref),
            commits: group.commits.map((entry) => entry.ref),
          },
          threadId,
          signal,
        ),
        "landed",
        (a) => a.landed,
      );
      if (!outcome.ok) return outcome;
      resolvedLogin ??= outcome.login;
      group.prs.forEach((entry, i) => {
        prResults[entry.index] = outcome.value.prs[i]!;
      });
      group.commits.forEach((entry, i) => {
        commitResults[entry.index] = outcome.value.commits[i]!;
      });
    }
    return {
      ok: true,
      login: resolvedLogin!,
      value: { prs: prResults, commits: commitResults },
    };
  };

  const watcher = createPrWatcher({
    changed: (threadId) => deps.invalidate([prWatchTag(threadId)]),
    bb,
    store,
    now: deps.now,
    read: async (login, ref, threadId, signal): Promise<SiteOutcome<WatchRead>> =>
      narrow(
        await read(login, repoOf(ref), { kind: "watch", ref }, threadId, signal),
        "watch",
        (a) => a.read,
      ),
  });
  const landed = createLanded({
    bb,
    store,
    watcher,
    now: deps.now,
    read: (login, listed, threadId, signal): Promise<SiteOutcome<Landed>> =>
      readLandedGrouped(
        login,
        { prs: listed.prs, commits: listed.commits as CommitRef[] },
        threadId,
        signal,
      ),
  });

  const settings = bb.settings.define({
    reviewInstructions: {
      type: "string",
      label: "Review instructions",
      description:
        "Standing instructions every bb review of a Change gets, after the review criteria.",
      default: "",
      experimental_multiline: true,
    },
  });
  const instructions = {
    get: async () => (await settings.get()).reviewInstructions,
    set: async (text: string) => {
      await settings.experimental_set({ reviewInstructions: text });
    },
  };

  const watchParameters = z
    .object({
      reference: z.string().min(1),
      account: loginSchema.optional(),
      stop: z.boolean().optional(),
    })
    .strict();
  const watchTool = {
    name: WATCH_PR,
    ...files.tool(WATCH_PR),
    presentation: {
      label: { pending: "Updating pull request watch", completed: "Updated pull request watch" },
    },
    parameters: watchParameters,
    async execute(
      { reference, account, stop }: z.output<typeof watchParameters>,
      { threadId }: PluginAgentToolContext,
    ) {
      const ref = parsePrReference(reference);
      if (!ref) throw new Error("Use a GitHub pull request URL or owner/repo#123.");
      if (!stop) {
        const watching = await watcher.watch(threadId, ref, account);
        // An open pull request means the thread's work has not all landed.
        await landed.reopen(threadId, ref);
        return watching;
      }
      return (await watcher.stop(threadId, ref))
        ? `Stopped watching ${prKey(ref)}.`
        : `This thread was not watching ${prKey(ref)}.`;
    },
  };

  /**
   * An old card's target, or a pull request link, as a Change: by the stored
   * mapping, the checkouts' rows, or a GitHub read on the server and the asking thread's host.
   */
  async function legacyChange(
    lookup: string,
    threadId: string | null,
    host?: Effect.Effect<ForgeHost | null>,
  ): Promise<{ key: ChangeKey | null; problem: string | null }> {
    const stored = store.legacyBranch(lookup) ?? store.legacyBranch(lookup.replace(/^branch:/, ""));
    if (stored) return { key: stored, problem: null };
    if (lookup.startsWith("branch:")) {
      const id = lookup.slice("branch:".length);
      for (const placement of store.checkouts())
        for (const row of rowsOf(store, placement))
          if (legacyBranchId(placement.hostId, placement.path, row.branch) === id) {
            store.putLegacyBranch(id, row.key as ChangeKey);
            return { key: row.key as ChangeKey, problem: null };
          }
      return { key: null, problem: "This branch is no longer in a checkout Source Control reads." };
    }
    const ref = parsePrReference(lookup.replace(/^pr:/, ""));
    if (!ref) return { key: null, problem: "This card names no pull request." };
    // Keeping the host effect last lets a server account answer without asking bb about the thread.
    const placements = threadId ? [] : store.checkouts();
    const outcome = await deps.run(
      deps.read(
        null,
        repoOf(ref),
        { kind: "prHead", ref },
        placements,
        threadId ? "only" : "any",
        host,
      ),
    );
    if (!outcome.ok || outcome.value.kind !== "prHead")
      return {
        key: null,
        problem: outcome.ok ? "GitHub answered something else." : outcome.message,
      };
    const key = prChangeKey(ref, outcome.value.head);
    store.putLegacyBranch(lookup, key);
    return { key, problem: null };
  }

  const handlers = {
    legacyChange: async ({ keys, threadId }) => {
      let resolved: Promise<ForgeHost | null> | undefined;
      const host = threadId
        ? Effect.promise(() => (resolved ??= deps.run(deps.threadForgeHost(threadId))))
        : undefined;
      return Object.fromEntries(
        await Promise.all(
          keys.map(async (key) => [key, await legacyChange(key, threadId ?? null, host)] as const),
        ),
      );
    },
    landedCard: async (target) => {
      const outcome = await readLandedGrouped(
        target.account,
        { prs: target.prs, commits: target.commits },
        // With no account named, the thread's own host answers first, as it did for the title.
        target.account === null ? (target.threadId ?? null) : null,
      );
      if (outcome.ok) return { ok: true as const, landed: outcome.value };
      return {
        ok: false as const,
        message: outcome.message,
        away: outcome.reason === "away" || outcome.reason === "rate-limited",
      };
    },
    ...watchHandlers(watcher),
  } satisfies Partial<ExperimentalPluginRpcHandlersWithContext<typeof sourceControlContract>>;

  return {
    watcher,
    landed,
    instructions,
    handlers,
    register() {
      bb.agents.registerTool(watchTool);
      bb.agents.registerTool(landed.tool);
      bb.background.service("pr-watch", watcher.service);
      bb.background.service("landed", landed.service);
      try {
        bb.cli.register(
          defineCli({
            name: "review",
            summary: "Review playbooks.",
            commands: { playbook: playbook(bb) },
          }),
        );
      } catch (error) {
        bb.log.warn(`Could not register a command: ${String(error)}`);
      }
    },
    configure(session: PluginAgentConfigurationContext) {
      const own = ownsPullRequests(session);
      return {
        tools: own ? [WATCH_PR, SHARE_LANDED] : [],
        skills: own ? ["babysit-pr"] : [],
      };
    },
    /** The thread's turn ended; `reply` is its closing reply, null after a failed turn. */
    threadSettled(threadId: string, reply: string | null) {
      void watcher.flush(threadId).catch(() => {});
      if (reply !== null) void landed.replied(threadId, reply);
    },
    threadGone(threadId: string) {
      void watcher.forget(threadId);
      landed.forget(threadId);
    },
  };
}

export type Moved = ReturnType<typeof createMoved>;
