/**
 * Merging a pull request over `gh`. Ported from code-review
 * (`src/server/lib/pr-actions.ts`, `src/server/rpc/pr-action.ts`): the policy
 * is one GraphQL read, and the merge is GitHub's REST merge with `sha`, so
 * GitHub itself refuses when the head moved after the read. Never retried: a
 * lost answer leaves the outcome unknown, and the caller reads the pull
 * request again to find out.
 */
import { z } from "zod";
import type { ForgeResult } from "../core/change.ts";
import type { Repo } from "../core/ids.ts";
import { mergeIssue, type MergeMethod, type MergePolicy } from "../core/merge.ts";
import { classifyFailure, GhError, graphql, type Exec } from "./github.ts";

const POLICY_QUERY = `query MergePolicy($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    mergeCommitAllowed squashMergeAllowed rebaseMergeAllowed viewerPermission
    pullRequest(number: $number) { state isDraft headRefOid baseRefName mergeStateStatus }
  }
}`;

const policyAnswer = z.object({
  repository: z.object({
    mergeCommitAllowed: z.boolean(),
    squashMergeAllowed: z.boolean(),
    rebaseMergeAllowed: z.boolean(),
    viewerPermission: z.string().nullable(),
    pullRequest: z.object({
      state: z.enum(["OPEN", "CLOSED", "MERGED"]),
      isDraft: z.boolean(),
      headRefOid: z.string(),
      baseRefName: z.string(),
      mergeStateStatus: z.string(),
    }),
  }),
});

/** A merge may take GitHub longer than a read; past this its outcome is unknown. */
const MERGE_TIMEOUT_MS = 60_000;

/** Fresh repository policy and the acting account's merge permission for one pull request. */
export async function readMergePolicy(
  exec: Exec,
  target: { repo: Repo; number: number },
  signal?: AbortSignal,
): Promise<MergePolicy> {
  const raw = await graphql<{ repository?: { pullRequest?: unknown } | null }>(
    exec,
    POLICY_QUERY,
    { owner: target.repo.owner, name: target.repo.name, number: target.number },
    signal,
    { hasData: (data) => data.repository?.pullRequest != null },
  );
  if (!raw.repository?.pullRequest) {
    throw new GhError(
      "not-found",
      `GitHub has no pull request ${target.repo.owner}/${target.repo.name}#${target.number}.`,
    );
  }
  const parsed = policyAnswer.safeParse(raw);
  if (!parsed.success) {
    throw new GhError("failed", "GitHub answered the merge policy in a way not understood.");
  }
  const { repository } = parsed.data;
  const methods: MergeMethod[] = [];
  if (repository.mergeCommitAllowed) methods.push("merge");
  if (repository.squashMergeAllowed) methods.push("squash");
  if (repository.rebaseMergeAllowed) methods.push("rebase");
  return {
    ...repository.pullRequest,
    canMerge: ["WRITE", "MAINTAIN", "ADMIN"].includes(repository.viewerPermission ?? ""),
    methods,
  };
}

/** While GitHub is still computing the merge state, the policy is read again, a few times. */
const UNKNOWN_READS = 5;
const UNKNOWN_WAIT_MS = 2_000;

function pause(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((settle, fail) => {
    if (signal?.aborted) return fail(signal.reason);
    const timer = setTimeout(settle, ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        fail(signal.reason);
      },
      { once: true },
    );
  });
}

export type MergeWrite = {
  repo: Repo;
  number: number;
  method: MergeMethod;
  expectedHead: string;
  expectedBase: string;
};

function checkMergedTarget(write: MergeWrite, policy: MergePolicy): void {
  if (policy.baseRefName !== write.expectedBase) {
    throw new GhError(
      "failed",
      `#${write.number} merged into ${policy.baseRefName}. The reviewed target was ${write.expectedBase}. Check the merged pull request before proceeding.`,
    );
  }
  if (policy.state !== "MERGED" || policy.headRefOid !== write.expectedHead) {
    throw new GhError("failed", unconfirmed(write));
  }
}

const unconfirmed = (write: MergeWrite) =>
  `GitHub reported #${write.number} merged. Could not confirm the reviewed head on ${write.expectedBase}. Check the pull request before proceeding.`;

/** GitHub guards the head at write time. It has no equivalent base
 * condition, so verify the destination again before reporting success. */
export async function mergeAt(
  exec: Exec,
  write: MergeWrite,
  signal?: AbortSignal,
): Promise<ForgeResult> {
  let policy = await readMergePolicy(exec, write, signal);
  for (let read = 1; read < UNKNOWN_READS && policy.mergeStateStatus === "UNKNOWN"; read++) {
    await pause(UNKNOWN_WAIT_MS, signal);
    policy = await readMergePolicy(exec, write, signal);
  }
  if (policy.state === "MERGED") {
    checkMergedTarget(write, policy);
    return { status: "upToDate" };
  }
  if (policy.headRefOid !== write.expectedHead)
    return {
      status: "conflict",
      detail: `#${write.number} moved to ${policy.headRefOid.slice(0, 7)} since you looked.`,
    };
  if (policy.baseRefName !== write.expectedBase)
    return {
      status: "conflict",
      detail: `#${write.number} now targets ${policy.baseRefName}, not ${write.expectedBase}.`,
    };
  const issue = mergeIssue({
    policy,
    head: write.expectedHead,
    base: write.expectedBase,
    method: write.method,
  });
  if (issue) throw new GhError("failed", issue);
  const path = `repos/${write.repo.owner}/${write.repo.name}/pulls/${write.number}/merge`;
  const result = await exec(["api", "--method", "PUT", path, "--input", "-"], {
    stdin: JSON.stringify({ sha: write.expectedHead, merge_method: write.method }),
    timeoutMs: MERGE_TIMEOUT_MS,
    ...(signal ? { signal } : {}),
  });
  if (result.code !== 0 || result.failure) throw classifyFailure(result);
  let body: unknown;
  try {
    body = JSON.parse(result.stdout || "{}");
  } catch {
    throw new GhError("failed", "GitHub answered the merge in a way not understood.");
  }
  const answer = z.object({ merged: z.boolean(), message: z.string() }).safeParse(body);
  if (!answer.success)
    throw new GhError("failed", "GitHub answered the merge in a way not understood.");
  if (!answer.data.merged) throw new GhError("failed", answer.data.message);
  const after = await readMergePolicy(exec, write, signal).catch(() => {
    throw new GhError("failed", unconfirmed(write));
  });
  checkMergedTarget(write, after);
  return { status: "done" };
}
