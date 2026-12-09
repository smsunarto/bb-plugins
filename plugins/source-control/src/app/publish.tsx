/**
 * Create PR on the thread's own branch when GitHub has none for it: a child
 * thread writes the description and opens it, as gitbutler's Create PR did
 * (`plugins/gitbutler/src/app/branch-actions.tsx`). The tab finds that child
 * again after a remount, and watches it until it stops.
 */
import {
  experimental_useRpcMutation as useRpcMutation,
  experimental_useRpcQuery as useRpcQuery,
  useBbNavigate,
} from "@get-bb/plugin-sdk/app";
import { useEffect, useRef, useState } from "react";
import { sourceControlContract } from "../contract/rpc.ts";
import { useHostGate } from "./host-gate.ts";
import { useActive } from "./surface-active.ts";
import { CompactButton } from "@bb-plugins/ui/button";
import { COARSE_TARGET_CLASS, Pending, ReasonHint } from "./ui.tsx";

/** While a child works, the tab looks this often to see it finish. */
const PUBLISH_POLL_MS = 5_000;

/**
 * Create PR's state for one branch: the child already working on it, if any,
 * and `start`, which asks the server for one at the head the reader sees.
 */
export function useCreatePullRequest(threadId: string, branch: string, head: string) {
  // A hidden tab, a background page, or a dropped connection neither reads nor polls.
  const active = useActive();
  const requests = useRpcQuery({
    contract: sourceControlContract,
    method: "publishRequests",
    input: { threadId },
    enabled: active,
  });
  const mutation = useRpcMutation({ contract: sourceControlContract, method: "createPullRequest" });
  const [error, setError] = useState<string | null>(null);
  const inFlight = useRef(false);
  const gate = useHostGate();
  const current = requests.data?.requests.find((request) => request.branch === branch);
  const running = current?.running ?? false;
  const { refetch } = requests;
  useEffect(() => {
    if (!running || !active) return undefined;
    const timer = setInterval(() => void refetch(), PUBLISH_POLL_MS);
    return () => clearInterval(timer);
  }, [running, active, refetch]);
  const start = async () => {
    if (inFlight.current) return;
    inFlight.current = true;
    setError(null);
    try {
      const answer = await mutation.mutate({ threadId, branch, head });
      if (!answer.ok) setError(answer.message);
      await refetch();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Couldn't start the PR thread.");
    } finally {
      inFlight.current = false;
    }
  };
  return { current, running, pending: mutation.isPending, error, gate, start };
}

export type CreatePullRequestState = ReturnType<typeof useCreatePullRequest>;

export function CreatePullRequestButton({
  branch,
  busy,
  state,
}: {
  branch: string;
  busy: boolean;
  state: CreatePullRequestState;
}) {
  if (state.running) return null;
  const reason = state.gate ?? (busy ? "Another action is running" : null);
  return (
    <ReasonHint reason={reason} className="flex shrink-0">
      <CompactButton
        size="sm"
        variant="outline"
        className={COARSE_TARGET_CLASS}
        disabled={busy || state.gate !== null || state.pending}
        data-host-bound="createPullRequest"
        aria-label={`Create PR for ${branch}`}
        data-testid="sc-create-pr"
        onClick={() => void state.start()}
      >
        <Pending pending={state.pending} icon="GitPullRequest" />
        Create PR
      </CompactButton>
    </ReasonHint>
  );
}

export function CreatePullRequestStatus({
  state,
  className,
}: {
  state: CreatePullRequestState;
  className?: string;
}) {
  const navigate = useBbNavigate();
  const { current, error } = state;
  if (!current && !error) return null;
  return (
    <>
      {current ? (
        // `output` is the native polite live region, so the hand-off is announced.
        <output
          data-testid="sc-create-pr-status"
          className={`flex min-w-0 items-center gap-2 text-xs leading-4 text-muted-foreground${className ? ` ${className}` : ""}`}
        >
          <span className="me-auto min-w-0">
            {current.running
              ? "A subthread is writing and opening the PR."
              : "The PR subthread stopped without opening a PR."}
          </span>
          <CompactButton
            size="sm"
            variant="ghost"
            className={COARSE_TARGET_CLASS}
            onClick={() => navigate.toThread(current.threadId)}
          >
            Open subthread
          </CompactButton>
        </output>
      ) : null}
      {error ? (
        <span
          role="alert"
          className={`text-xs leading-4 text-warning${className ? ` ${className}` : ""}`}
        >
          {error}
        </span>
      ) : null}
    </>
  );
}

export function CreatePullRequest({
  threadId,
  branch,
  head,
  busy,
}: {
  threadId: string;
  branch: string;
  /** The head the reader sees: the child starts only while the branch is still there. */
  head: string;
  busy: boolean;
}) {
  const state = useCreatePullRequest(threadId, branch, head);
  return (
    <>
      <CreatePullRequestButton branch={branch} busy={busy} state={state} />
      <CreatePullRequestStatus state={state} className="order-last basis-full" />
    </>
  );
}
