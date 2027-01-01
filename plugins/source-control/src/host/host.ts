/**
 * The checkout host's entry: each checkout's Git workspace, patches and revision-pinned writes, a signal
 * when a watched checkout changes, and GitHub reads when this host is the
 * forge site for a change.
 */
import { experimental_defineHostEntry } from "@get-bb/plugin-sdk/host";
import type { ExperimentalHostRpcContext } from "@get-bb/plugin-sdk/host";
import {
  sourceControlHostContract,
  sourceControlHostSignals,
  type ForgeAccount,
  type HostFailure,
} from "../contract/host.ts";
import { execGh } from "../forge/exec-gh.ts";
import {
  accountExec,
  GhError,
  readAccounts,
  readPullRequest,
  setDraftAt,
  closeAt,
  submitReviewAt,
} from "../forge/github.ts";
import { isInternalBranch, type WorkspaceValue } from "../core/change.ts";
import type { CheckoutTarget } from "../core/checkout-reads.ts";
import { githubHome } from "../core/ids.ts";
import type { Checkout } from "./checkout.ts";
import { waitForPendingExits } from "./cli.ts";
import { readBaseHistory } from "./history.ts";
import { type Forge, hostForge, primed } from "./fork.ts";
import { branchFork, readGitWorkspace, readGitPatches } from "./git-workspace.ts";
import { forget, share } from "./memo.ts";
import { act, hostFailure, problemOf, resolveCheckout } from "./providers.ts";
import { rangeCommits, rangeFiles, rangePatches, resolveBase } from "./range.ts";
import { readCheckoutFiles, readCheckoutPatches, readCheckoutStatus } from "./checkout-reads.ts";
import { mergeAt } from "../forge/merge.ts";
import { runReviewRead } from "../forge/review.ts";
import {
  changed,
  keepWatching,
  knownCommonDir,
  renew,
  stopAll,
  watchInBackground,
} from "./repository-state.ts";

type Context = ExperimentalHostRpcContext<typeof sourceControlHostSignals>;

/** `gh` as the account the server chose for the repository. */
const asAccount = accountExec(execGh, Date.now);
const ghFor = (account: ForgeAccount) =>
  account ? asAccount(account.login, account.active) : execGh;

function ghFailure(error: unknown): HostFailure {
  if (error instanceof GhError) {
    const code = error.code === "gh-missing" ? "gh-missing" : error.code;
    return { code, message: error.message };
  }
  return { code: "failed", message: error instanceof Error ? error.message : String(error) };
}

/** The answer for a checkout whose branch is never shown: which branch it is, with nothing read. */
function unreadWorkspace({ path, commonDir, remotes }: Checkout, branch: string): WorkspaceValue {
  return {
    provider: "git",
    path,
    commonDir,
    checkedOut: branch,
    github: githubHome(remotes),
    uncommitted: [],
    moreUncommitted: 0,
    conflicted: [],
    stacks: [],
    target: null,
  };
}

/** Keeps the checkout watched without blocking the workspace read's critical path. */
function ensureWatching(name: string, checkout: Checkout, context: Context): void {
  const { path: real, gitDir, commonDir } = checkout;
  watchInBackground({ name, real, gitDir, commonDir }, context);
}

function targetKey(target: CheckoutTarget): string {
  if (target.kind === "uncommitted") return "u";
  if (target.kind === "branch") return `b:${target.base}`;
  return `c:${target.sha}`;
}

/**
 * The last write queued on each shared Git directory. Linked checkouts share
 * refs, so they share this queue. A write's checks only hold until another
 * write lands, so one repository's writes run one at a time, checks included.
 */
const writeQueues = new Map<string, Promise<unknown>>();

function oneAtATime<T>(commonDir: string, write: () => Promise<T>): Promise<T> {
  const result = (writeQueues.get(commonDir) ?? Promise.resolve()).then(write);
  // Hold the repository until any aborted/timed-out child exits (releasing locks),
  // and remove the entry once the last queued write settles.
  const queue: Promise<unknown> = result
    .catch(() => undefined)
    .then(() => waitForPendingExits(commonDir))
    .finally(() => {
      if (writeQueues.get(commonDir) === queue) writeQueues.delete(commonDir);
    });
  writeQueues.set(commonDir, queue);
  return result;
}

async function waitForWrite(commonDir: string, signal: AbortSignal): Promise<void> {
  while (writeQueues.has(commonDir)) {
    if (signal.aborted) throw signal.reason ?? new Error("aborted");
    const active = writeQueues.get(commonDir);
    if (!active) return;
    let onAbort = () => {};
    const aborted = new Promise<never>((_resolve, reject) => {
      onAbort = () => reject(signal.reason ?? new Error("aborted"));
      signal.addEventListener("abort", onAbort, { once: true });
    });
    await Promise.race([active, aborted]).finally(() => {
      signal.removeEventListener("abort", onAbort);
    });
  }
}

export function createHostEntry(forge: Forge = hostForge) {
  return experimental_defineHostEntry({
    contract: sourceControlHostContract,
    experimental_signals: sourceControlHostSignals,
    handlers: {
      async workspace({ path, fresh, unwatched }, context) {
        const { signal } = context;
        try {
          const result = await share(
            `workspace\0${path}`,
            signal,
            async (shared, setScope) => {
              const initialDir = knownCommonDir(path);
              if (initialDir !== undefined && writeQueues.has(initialDir)) {
                await waitForWrite(initialDir, shared);
              }
              let resolved = await resolveCheckout(path, shared);
              if (resolved.state === "not-git") {
                return { outcome: { state: "not-git" as const, path }, checkout: null };
              }
              setScope(resolved.checkout.commonDir);
              // Coordinate with any active write so mid-write detached/locked state is not reported.
              if (writeQueues.has(resolved.checkout.commonDir)) {
                await waitForWrite(resolved.checkout.commonDir, shared);
                resolved = await resolveCheckout(path, shared);
                if (resolved.state === "not-git") {
                  return { outcome: { state: "not-git" as const, path }, checkout: null };
                }
                setScope(resolved.checkout.commonDir);
              }
              if (resolved.state === "detached") {
                return {
                  outcome: { state: "detached" as const, path: resolved.checkout.path },
                  checkout: resolved.checkout,
                };
              }
              // A leftover GitButler branch is shown nowhere, so nothing of it is read. It answers as a
              // workspace, which a server of any version accepts, and its branch says what it is.
              const { branch } = resolved.checkout;
              const value =
                branch !== null && isInternalBranch(branch)
                  ? unreadWorkspace(resolved.checkout, branch)
                  : await readGitWorkspace(resolved.checkout, shared);
              return {
                outcome: { state: "workspace" as const, value },
                checkout: resolved.checkout,
              };
            },
            fresh,
            knownCommonDir(path),
          );
          if (result.checkout && !unwatched) ensureWatching(path, result.checkout, context);
          return { ok: true as const, value: result.outcome };
        } catch (error) {
          if (signal.aborted) throw error;
          return { ok: false as const, error: hostFailure(error) };
        }
      },

      async patches({ path, source }, { signal }) {
        const sourceKey = source.kind === "commit" ? `c:${source.commitId}` : "u";
        try {
          return await share(
            `patches\0${path}\0${sourceKey}`,
            signal,
            async (shared, setScope) => {
              const resolved = await resolveCheckout(path, shared);
              if (resolved.state === "not-git")
                return {
                  ok: false as const,
                  error: { code: "not-found" as const, message: "Not a Git checkout." },
                };
              setScope(resolved.checkout.commonDir);
              const { files } = await readGitPatches(resolved.checkout, source, shared);
              return { ok: true as const, value: { files } };
            },
            undefined,
            knownCommonDir(path),
          );
        } catch (error) {
          if (signal.aborted) throw error;
          return { ok: false as const, error: hostFailure(error) };
        }
      },

      async baseHistory({ path, from, limit }, { signal }) {
        try {
          return await share(
            `baseHistory\0${path}\0${from}\0${limit}`,
            signal,
            async (shared, setScope) => {
              const resolved = await resolveCheckout(path, shared);
              if (resolved.state === "not-git")
                return {
                  ok: false as const,
                  error: { code: "not-found" as const, message: "Not a Git checkout." },
                };
              setScope(resolved.checkout.commonDir);
              const value = await readBaseHistory(resolved.checkout.path, from, limit, shared);
              return { ok: true as const, value };
            },
            undefined,
            knownCommonDir(path),
          );
        } catch (error) {
          if (signal.aborted) throw error;
          return { ok: false as const, error: hostFailure(error) };
        }
      },

      async range({ path, base, head, read }, { signal }) {
        const readKey = read.kind === "patches" ? `p:${read.paths.join("\x01")}` : read.kind;
        try {
          return await share(
            `range\0${path}\0${base}\0${head}\0${readKey}`,
            signal,
            async (shared, setScope) => {
              const resolved = await resolveCheckout(path, shared);
              if (resolved.state === "not-git")
                return {
                  ok: false as const,
                  error: { code: "not-found" as const, message: "Not a Git checkout." },
                };
              setScope(resolved.checkout.commonDir);
              const cwd = resolved.checkout.path;
              const from = await resolveBase(cwd, base, shared);
              if (!from)
                return {
                  ok: false as const,
                  error: {
                    code: "not-found" as const,
                    message: "This checkout has no branch on its remote to compare with.",
                  },
                };
              if (read.kind === "files")
                return {
                  ok: true as const,
                  value: {
                    kind: "files" as const,
                    files: await rangeFiles(cwd, from, head, shared),
                  },
                };
              if (read.kind === "commits")
                return {
                  ok: true as const,
                  value: {
                    kind: "commits" as const,
                    commits: await rangeCommits(cwd, from, head, shared),
                  },
                };
              const { files } = await rangePatches(cwd, from, head, read.paths, shared);
              return { ok: true as const, value: { kind: "patches" as const, files } };
            },
            undefined,
            knownCommonDir(path),
          );
        } catch (error) {
          if (signal.aborted) throw error;
          return { ok: false as const, error: hostFailure(error) };
        }
      },

      async checkoutStatus({ path, base }, { signal }) {
        try {
          const value = await share(
            `checkoutStatus\0${path}\0${base ?? ""}`,
            signal,
            async (shared, setScope) => {
              const status = await readCheckoutStatus(path, base, shared);
              const commonDir = knownCommonDir(path);
              if (commonDir !== undefined) setScope(commonDir);
              return status;
            },
            undefined,
            knownCommonDir(path),
          );
          return { ok: true as const, value };
        } catch (error) {
          if (signal.aborted) throw error;
          return { ok: false as const, error: hostFailure(error) };
        }
      },

      async checkoutFiles({ path, target }, { signal }) {
        try {
          const value = await share(
            `checkoutFiles\0${path}\0${targetKey(target)}`,
            signal,
            async (shared, setScope) => {
              const files = await readCheckoutFiles(path, target, shared);
              const commonDir = knownCommonDir(path);
              if (commonDir !== undefined) setScope(commonDir);
              return files;
            },
            undefined,
            knownCommonDir(path),
          );
          return { ok: true as const, value };
        } catch (error) {
          if (signal.aborted) throw error;
          return { ok: false as const, error: hostFailure(error) };
        }
      },

      async checkoutPatches({ path, target, files }, { signal }) {
        const filesKey = files
          .map((file) => `${file.previousPath ?? ""}\x01${file.path}`)
          .join("\x02");
        try {
          const patches = await share(
            `checkoutPatches\0${path}\0${targetKey(target)}\0${filesKey}`,
            signal,
            async (shared, setScope) => {
              const read = await readCheckoutPatches(path, target, files, shared);
              const commonDir = knownCommonDir(path);
              if (commonDir !== undefined) setScope(commonDir);
              return read;
            },
            undefined,
            knownCommonDir(path),
          );
          return { ok: true as const, value: { patches } };
        } catch (error) {
          if (signal.aborted) throw error;
          return { ok: false as const, error: hostFailure(error) };
        }
      },

      async renewWatch({ path }, context) {
        if (renew(path)) return { watching: true };
        try {
          const resolved = await resolveCheckout(path, context.signal);
          if (resolved.state === "not-git") return { watching: false };
          await keepWatching(
            {
              name: path,
              real: resolved.checkout.path,
              gitDir: resolved.checkout.gitDir,
              commonDir: resolved.checkout.commonDir,
            },
            context,
          );
          return { watching: true };
        } catch (error) {
          if (context.signal.aborted) throw error;
          return { watching: false };
        }
      },

      async vcsAction({ path, action, expected }, context) {
        const { signal } = context;
        let resolved;
        try {
          resolved = await resolveCheckout(path, signal);
        } catch (error) {
          if (signal.aborted) throw error;
          return { status: "failed" as const, problem: problemOf(error) };
        }
        if (resolved.state === "not-git")
          return { status: "conflict" as const, detail: "The path is no longer a Git checkout." };
        if (resolved.state === "detached")
          return { status: "conflict" as const, detail: "The checkout has no branch checked out." };
        const { commonDir } = resolved.checkout;
        const configOnly = action.kind === "track";
        // Push and track may need GitHub's word on whether the checkout is a fork. It is asked
        // here, bounded and remembered, and the write acts on that answer: inside the write queue
        // nothing asks, so no write there waits on GitHub. Plain git asks only when the answer
        const scopedForge = primed(forge);
        if (action.kind === "push" || action.kind === "track")
          await branchFork(resolved.checkout.path, action.branch, scopedForge.ask, signal).catch(
            () => null,
          );
        if (signal.aborted) throw signal.reason ?? new Error("aborted");
        return oneAtATime(commonDir, async () => {
          if (signal.aborted) throw signal.reason ?? new Error("aborted");
          let current = resolved;
          if (!configOnly) {
            // Nothing read before the write is handed out after it; `track` forgets only once it wrote.
            forget(commonDir);
            // Read again inside the queue: a write queued before this one may have moved it.
            // `track` writes only config, so the checkout as first read serves it.
            let again;
            try {
              again = await resolveCheckout(path, signal);
            } catch (error) {
              if (signal.aborted) throw error;
              return { status: "failed" as const, problem: problemOf(error) };
            }
            if (again.state !== "checkout")
              return { status: "conflict" as const, detail: "The checkout changed while waiting." };
            current = again;
          }
          const result = await act(
            current.checkout,
            action,
            expected,
            signal,
            scopedForge.answered,
          );
          // A question or a refusal wrote nothing, nor did a `track` with nothing to point;
          // anything else may have, a fetch before an up-to-date push included.
          const untouched =
            result.status === "confirm" ||
            result.status === "conflict" ||
            (configOnly && result.status === "upToDate");
          if (untouched) return result;
          // The change signal forgets too; this holds when that signal fails.
          forget(commonDir);
          await changed(commonDir, context, path).catch(() => undefined);
          return result;
        });
      },

      async forgeAccounts(_input, { signal }) {
        try {
          return { ok: true as const, value: { accounts: await readAccounts(execGh, signal) } };
        } catch (error) {
          if (signal.aborted) throw error;
          return { ok: false as const, error: ghFailure(error) };
        }
      },
      async forgeCall(operation, { signal }) {
        try {
          const { op: _op, account, ...query } = operation;
          return {
            ok: true as const,
            value: await readPullRequest(ghFor(account), query, signal),
          };
        } catch (error) {
          if (signal.aborted) throw error;
          return { ok: false as const, error: ghFailure(error) };
        }
      },
      async forgeReview({ read, account }, { signal }) {
        try {
          return { ok: true as const, value: await runReviewRead(ghFor(account), read, signal) };
        } catch (error) {
          if (signal.aborted) throw error;
          return { ok: false as const, error: ghFailure(error) };
        }
      },
      async forgeSubmitReview({ account, ...write }, { signal }) {
        try {
          return { ok: true as const, value: await submitReviewAt(ghFor(account), write, signal) };
        } catch (error) {
          if (signal.aborted) throw error;
          return { ok: false as const, error: ghFailure(error) };
        }
      },
      async forgeMerge({ account, ...write }, { signal }) {
        try {
          return { ok: true as const, value: await mergeAt(ghFor(account), write, signal) };
        } catch (error) {
          if (signal.aborted) throw error;
          return { ok: false as const, error: ghFailure(error) };
        }
      },
      async forgeWrite(input, { signal }) {
        try {
          const value =
            input.op === "pr.close"
              ? await closeAt(ghFor(input.account), input, signal)
              : await setDraftAt(ghFor(input.account), input, signal);
          return { ok: true as const, value };
        } catch (error) {
          if (signal.aborted) throw error;
          return { ok: false as const, error: ghFailure(error) };
        }
      },
    },
    dispose: stopAll,
  });
}

export default createHostEntry();
