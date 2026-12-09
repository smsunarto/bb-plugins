/**
 * Create PR: the agent's job, not a form's. A visible child of the thread,
 * on the thread's checkout, reads the branch, writes the title and
 * description, and opens the pull request with the checkout's own driver
 * (`but pr new`, or native Git and `gh`). Ported from gitbutler
 * (`src/server/rpc/request-review.ts`, `lib/review-requests.ts`,
 * `lib/prompts.ts`), with its prompts unchanged.
 *
 * One child per branch and checkout: which child is for which branch is kept
 * in plugin KV, so a second Create PR while one runs returns that one.
 */
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { instructionFiles } from "@bb-plugins/instructions";
import {
  describeProblem,
  findBranch,
  type Placement,
  type WorkspaceValue,
} from "../core/change.ts";
import { message, type HostCalls } from "./host-calls.ts";
import { fenced, quote } from "./review-start.ts";
import { isNotFound } from "./placement.ts";
import type { Store } from "./store.ts";

const files = instructionFiles(import.meta.url);

const RUNNING = new Set(["pending", "starting", "active", "stopping"]);

export type PublishRequest = { branch: string; threadId: string; running: boolean };
export type PublishResult = { ok: true; threadId: string } | { ok: false; message: string };

type Entry = { branch: string; threadId: string };

const kvKey = ({ hostId, path }: Placement) => `publish:${hostId}:${path}`;

/** What the PR child is told: gitbutler's prompt for the checkout's driver, its commands filled in. */
export function publishPrompt(
  branch: string,
  path: string,
  provider: WorkspaceValue["provider"],
): string {
  const name = quote(branch);
  if (provider === "git")
    return files.read("create-pr-git", {
      show: fenced(`cd ${quote(path)}
git status --short --branch
git log --oneline --decorate -20 ${name}
git diff HEAD`),
      configuration: fenced(`git config --get ${quote(`branch.${branch}.pushRemote`)}
git config --get 'remote.pushDefault'
git config --get 'gitbutler.project.pushremote'
git config --get ${quote(`branch.${branch}.remote`)}
git config --get ${quote(`branch.${branch}.merge`)}
git config --get 'gitbutler.project.targetref'
git for-each-ref --format='%(refname) %(upstream)' ${quote(`refs/heads/${branch}`)}
git remote`),
    });
  return files.read("create-pr", {
    show: fenced(`cd ${quote(path)}\nbut show ${name}`),
    prNew: fenced(`but pr new ${name} -F <file>`),
  });
}

/**
 * Before an agent publishes a branch (Create PR, Ship it, Ship all), the
 * checkout's host points an upstream naming another branch at the branch's
 * own name on its push remote, so the `but pr new` or `git push` the agent
 * runs never publishes it onto another branch's name. It writes only
 * config, so a head that moved since the last read does not stop it. Null
 * when it is ready, else why not.
 */
export function createTrackOwnName(deps: {
  store: Store;
  host: Pick<HostCalls, "vcsAction">;
  actionDeadlineMs: number;
}) {
  return async function track(placement: Placement, branch: string): Promise<string | null> {
    const readAs = deps.store.readAs(placement.hostId, placement.path);
    try {
      const result = await deps.host.vcsAction(
        placement.hostId,
        {
          path: placement.path,
          readAs,
          action: { kind: "track", branch },
          expected: { head: null, target: null },
        },
        { signal: AbortSignal.timeout(deps.actionDeadlineMs), timeoutMs: deps.actionDeadlineMs },
      );
      if (result.status === "done" || result.status === "upToDate") return null;
      if (result.status === "conflict") return result.detail;
      if (result.status === "failed") return describeProblem(result.problem);
      return `bb could not prepare ${branch} for publishing on ${placement.hostName}.`;
    } catch (error) {
      return `bb could not prepare ${branch} for publishing on ${placement.hostName}: ${message(error)}`;
    }
  };
}

export type TrackOwnName = ReturnType<typeof createTrackOwnName>;

export function createPublish(deps: { bb: BbPluginApi; store: Store; track: TrackOwnName }) {
  const { bb, store } = deps;
  /** Requests for one checkout take turns: their records share one KV entry. */
  const claims = new Map<string, Promise<PublishResult>>();

  /**
   * A child as the tab shows it, or null once deleted, or archived and
   * stopped. Any failure but "not found" is thrown, so a second child never
   * starts beside one still at work.
   */
  async function live(threadId: string): Promise<PublishRequest["running"] | null> {
    const child = await bb.sdk.threads.get({ threadId }).catch((error: unknown) => {
      if (isNotFound(error)) return null;
      throw error;
    });
    if (!child || child.deletedAt != null) return null;
    const running = RUNNING.has(child.status) || (child.queuedMessageCount ?? 0) > 0;
    if (child.archivedAt != null && !running) return null;
    return running;
  }

  async function requestsAt(
    placement: Placement,
    options: { strict?: boolean } = {},
  ): Promise<PublishRequest[]> {
    const entries = (await bb.storage.kv.get<Entry[]>(kvKey(placement))) ?? [];
    if (entries.length === 0) return [];
    const results = await Promise.all(
      entries.map(async (entry) => {
        try {
          const running = await live(entry.threadId);
          return running === null
            ? ({ status: "dead", entry } as const)
            : ({
                status: "live",
                entry,
                request: { branch: entry.branch, threadId: entry.threadId, running },
              } as const);
        } catch (error) {
          if (options.strict) throw error;
          // Transient per-entry error: keep the entry in KV rather than dropping a live child.
          return { status: "error", entry } as const;
        }
      }),
    );
    const deadCount = results.filter((item) => item.status === "dead").length;
    if (deadCount > 0) {
      const kept = results.filter((item) => item.status !== "dead").map((item) => item.entry);
      await bb.storage.kv.set(kvKey(placement), kept).catch(() => undefined);
    }
    return results.flatMap((item) => (item.status === "live" ? [item.request] : []));
  }

  /** Where the thread's branch is, and why Create PR cannot start there, if it cannot. */
  function locate(
    threadId: string,
    branchName: string,
    head: string,
  ): { refused: string } | { refused: null; placement: Placement; workspace: WorkspaceValue } {
    const where = store.placement(threadId);
    if (where?.state !== "checkout") return { refused: "This thread has no checkout." };
    const workspace = store.local(where.placement.hostId, where.placement.path).read?.value;
    const branch = workspace ? findBranch(workspace, branchName) : null;
    if (!workspace || !branch)
      return { refused: `${branchName} is not in this checkout any more.` };
    if (branch.head !== head)
      return { refused: "The branch changed since you looked. Review it and try again." };
    if (workspace.provider === "git" && workspace.checkedOut !== branchName)
      return { refused: `${branchName} is no longer checked out here. Refresh and try again.` };
    return { refused: null, placement: where.placement, workspace };
  }

  async function spawn(
    threadId: string,
    placement: Placement,
    workspace: WorkspaceValue,
    branch: string,
  ) {
    const parent = await bb.sdk.threads.get({ threadId });
    const child = await bb.sdk.threads.spawn({
      projectId: parent.projectId,
      environment: { type: "reuse", environmentId: placement.environmentId },
      providerId: parent.providerId,
      parentThreadId: threadId,
      visibility: "visible",
      title: `Create PR for ${branch}`,
      pluginMetadata: { kind: "publish", branch, hostId: placement.hostId, path: placement.path },
      prompt: publishPrompt(branch, placement.path, workspace.provider),
    });
    const entries = (await bb.storage.kv.get<Entry[]>(kvKey(placement))) ?? [];
    await bb.storage.kv.set(kvKey(placement), [
      ...entries.filter((entry) => entry.branch !== branch),
      { branch, threadId: child.id },
    ]);
    return child.id;
  }

  return {
    /** The Create PR children still around for the thread's checkout. */
    async requests(threadId: string): Promise<PublishRequest[]> {
      const where = store.placement(threadId);
      if (where?.state !== "checkout") return [];
      return requestsAt(where.placement);
    },

    /**
     * Starts the PR child for `branch` at `head`, or returns the one already
     * running for it. Refused when the branch moved or left the checkout.
     */
    create(threadId: string, branch: string, head: string): Promise<PublishResult> {
      const initial = locate(threadId, branch, head);
      if (initial.refused !== null) return Promise.resolve({ ok: false, message: initial.refused });
      const key = kvKey(initial.placement);
      const claim = (claims.get(key) ?? Promise.resolve(null))
        .catch(() => null)
        .then(async (): Promise<PublishResult> => {
          try {
            // Re-check inside the checkout lock in case the branch or head moved while queued.
            const current = locate(threadId, branch, head);
            if (current.refused !== null) return { ok: false, message: current.refused };
            const { placement, workspace } = current;
            const running = (await requestsAt(placement, { strict: true })).find(
              (request) => request.branch === branch && request.running,
            );
            if (running) return { ok: true, threadId: running.threadId };
            const refused = await deps.track(placement, branch);
            if (refused !== null) return { ok: false, message: refused };
            return { ok: true, threadId: await spawn(threadId, placement, workspace, branch) };
          } catch (error) {
            return { ok: false, message: message(error) };
          }
        });
      claims.set(key, claim);
      void claim.then(() => claims.get(key) === claim && claims.delete(key));
      return claim;
    },
  };
}

export type Publish = ReturnType<typeof createPublish>;
