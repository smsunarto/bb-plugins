/**
 * What is known of a Change's pull request, for the views that would else say
 * "no pull request yet" before GitHub has answered.
 */
import { experimental_useRpcKeyedQuery as useRpcKeyedQuery } from "@get-bb/plugin-sdk/app";
import { useCallback, useMemo } from "react";
import { sourceControlContract } from "../../contract/rpc.ts";
import type { Problem } from "../../core/change.ts";
import type { ChangeReview } from "../../core/items.ts";
import type { ChangeDetail } from "../../core/review.ts";
import { useReadAgain } from "./hooks.ts";

type Ready = Extract<ChangeDetail, { state: "change" }>;

export type PullRequestRead = (
  | { state: "unread" | "none" | "read" }
  /** GitHub never answered. A read that failed after a good one is `read` or `none`. */
  | { state: "failed"; problem: Problem }
) & {
  retry: () => void;
  /** A Retry runs: what failed with the pull request, as its comments and checks, is being read. */
  retrying: boolean;
};

const noRows = () => null;

export function usePullRequestRead({ row, forge }: Ready): PullRequestRead {
  const { key, number } = row;
  const keys = useMemo(() => [key], [key]);
  // The reads `detail` and its comments came from, shared: a Retry lasts until its answer is in both.
  const { refetch } = useRpcKeyedQuery({
    contract: sourceControlContract,
    method: "changeDetail",
    keys,
  });
  // Only to read them again: whoever shows the comments holds their read, and this takes none of it.
  const { refetch: comments } = useRpcKeyedQuery({
    contract: sourceControlContract,
    method: "reviewForChange",
    keys,
    enabled: false,
    select: noRows,
  });
  const { retry, retrying } = useReadAgain(
    keys,
    useCallback(() => Promise.all([refetch(), comments()]), [refetch, comments]),
  );
  return useMemo(() => {
    const failed = forge.state === "failed" && forge.at === null;
    if (failed && !retrying) return { state: "failed", problem: forge.problem, retry, retrying };
    const unread = failed || forge.state === "unread";
    return { state: unread ? "unread" : number === null ? "none" : "read", retry, retrying };
  }, [forge, number, retry, retrying]);
}

/** Whether GitHub's comments are known. A later read that failed leaves the last ones known. */
export function commentsState(
  forge: ChangeReview["forge"],
  pr: PullRequestRead,
): "unread" | "failed" | "read" {
  if (pr.state === "unread") return "unread";
  if (forge.at !== null) return "read";
  if (pr.retrying) return "unread";
  if (forge.problem) return "failed";
  return pr.state === "read" ? "unread" : "read";
}
