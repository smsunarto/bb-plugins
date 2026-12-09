/**
 * The checkout host's entry: each checkout's workspace from its provider
 * (plain git or GitButler), its patches, revision-pinned writes, a signal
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
import type { VcsAction } from "../core/change.ts";
import type { CheckoutTarget } from "../core/checkout-reads.ts";
import type { Checkout } from "./checkout.ts";
import { runBut, waitForPendingExits } from "./cli.ts";
import { readBaseHistory } from "./history.ts";
import { parseOplog } from "./parse.ts";
import { projectFork } from "./actions.ts";
import { hostForge, primed, type ParentOf } from "./fork.ts";
import { branchFork } from "./git-workspace.ts";
import { forget, share } from "./memo.ts";
import {
  act,
  hostFailure,
  problemOf,
  providers,
  resolveCheckout,
  type ProviderKind,
} from "./providers.ts";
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
 * Asks whether the checkout is a fork the way the write will need it: plain
 * git about the branch's own upstream; GitButler about its target's remote,
 * and for a `track`, which may name a branch no stack applies, about the
 * branch's too. Both ask about `origin`, so GitHub is asked at most once.
 *
 * A GitButler `track` asks about the branch whether or not a stack applies
 * it, though the write for an applied branch reads only the target's
 * answer. Which stacks apply is known only from a `but status`: read before
 * the queue, it would be paid on every GitButler track and could be stale
 * by the time the write runs. The question is paid only in the layout
 * below, bounded, remembered, and asked outside the queue. It reaches GitHub
 * only when the branch tracks its own name on a GitHub remote other than
 * `origin`, `origin` is on GitHub, and nothing else sets where it pushes
 * (`forkQuestion` in git-workspace.ts).
 */
async function primeFork(
  resolved: { checkout: Checkout; provider: ProviderKind },
  action: Extract<VcsAction, { kind: "push" | "track" }>,
  ask: ParentOf,
  signal: AbortSignal,
): Promise<void> {
  const cwd = resolved.checkout.path;
  const branch = () => branchFork(cwd, action.branch, ask, signal);
  if (resolved.provider === "git") await branch();
  else
    await Promise.all([projectFork(cwd, ask, signal), action.kind === "track" ? branch() : null]);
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

export default experimental_defineHostEntry({
  contract: sourceControlHostContract,
  experimental_signals: sourceControlHostSignals,
  handlers: {
    async workspace({ path, readAs, fresh }, context) {
      const { signal } = context;
      try {
        const result = await share(
          `workspace\0${path}\0${readAs}`,
          signal,
          async (shared, setScope) => {
            const initialDir = knownCommonDir(path);
            if (initialDir !== undefined && writeQueues.has(initialDir)) {
              await waitForWrite(initialDir, shared);
            }
            let resolved = await resolveCheckout(path, readAs, shared);
            if (resolved.state === "not-git") {
              return { outcome: { state: "not-git" as const, path }, checkout: null };
            }
            setScope(resolved.checkout.commonDir);
            // Coordinate with any active write so mid-write detached/locked state is not reported.
            if (writeQueues.has(resolved.checkout.commonDir)) {
              await waitForWrite(resolved.checkout.commonDir, shared);
              resolved = await resolveCheckout(path, readAs, shared);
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
            const value = await providers[resolved.provider].read(resolved.checkout, shared);
            return {
              outcome: { state: "workspace" as const, value },
              checkout: resolved.checkout,
            };
          },
          fresh,
          knownCommonDir(path),
        );
        if (result.checkout) ensureWatching(path, result.checkout, context);
        return { ok: true as const, value: result.outcome };
      } catch (error) {
        if (signal.aborted) throw error;
        return { ok: false as const, error: hostFailure(error) };
      }
    },

    async patches({ path, readAs, source }, { signal }) {
      const sourceKey = source.kind === "commit" ? `c:${source.commitId}` : "u";
      try {
        return await share(
          `patches\0${path}\0${readAs}\0${sourceKey}`,
          signal,
          async (shared, setScope) => {
            const resolved = await resolveCheckout(path, readAs, shared);
            if (resolved.state === "not-git")
              return {
                ok: false as const,
                error: { code: "not-found" as const, message: "Not a Git checkout." },
              };
            setScope(resolved.checkout.commonDir);
            const provider = resolved.state === "detached" ? "git" : resolved.provider;
            const { files } = await providers[provider].patches(resolved.checkout, source, shared);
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

    async oplog({ path }, { signal }) {
      try {
        return await share(
          `oplog\0${path}`,
          signal,
          async (shared, setScope) => {
            const resolved = await resolveCheckout(path, "auto", shared);
            if (resolved.state !== "checkout" || resolved.provider !== "gitbutler")
              return { ok: true as const, value: { entries: [] } };
            setScope(resolved.checkout.commonDir);
            const payload = await runBut(resolved.checkout.path, ["oplog", "list"], shared);
            return { ok: true as const, value: { entries: parseOplog(payload) } };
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
            const resolved = await resolveCheckout(path, "git", shared);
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
            const resolved = await resolveCheckout(path, "git", shared);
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
        const resolved = await resolveCheckout(path, "git", context.signal);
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

    async vcsAction({ path, readAs, action, expected }, context) {
      const { signal } = context;
      let resolved;
      try {
        resolved = await resolveCheckout(path, readAs, signal);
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
      // can change where the branch publishes. GitButler asks whenever its target tracks a
      // remote other than origin: which branches a push takes is known only inside the queue.
      // A GitButler track also asks about the branch, applied or not (see `primeFork`).
      const forge = primed(hostForge);
      if (action.kind === "push" || action.kind === "track")
        await primeFork(resolved, action, forge.ask, signal).catch(() => null);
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
            again = await resolveCheckout(path, readAs, signal);
          } catch (error) {
            if (signal.aborted) throw error;
            return { status: "failed" as const, problem: problemOf(error) };
          }
          if (again.state !== "checkout" || again.provider !== resolved.provider)
            return { status: "conflict" as const, detail: "The checkout changed while waiting." };
          current = again;
        }
        const result = await act(
          current.checkout,
          current.provider,
          action,
          expected,
          signal,
          forge.answered,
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
