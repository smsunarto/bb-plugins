/**
 * What is known of a Change's pull request, for the views that would else say
 * "no pull request yet" before GitHub has answered.
 */
import {
  experimental_useRpcKeyedQuery as useRpcKeyedQuery,
  experimental_useRpcMutation as useRpcMutation,
} from "@get-bb/plugin-sdk/app";
import { useCallback, useMemo, useState } from "react";
import { sourceControlContract } from "../../contract/rpc.ts";
import type { Problem } from "../../core/change.ts";
import type { ChangeReview } from "../../core/items.ts";
import type { ChangeDetail } from "../../core/review.ts";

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

export function usePullRequestRead({ row, forge }: Ready): PullRequestRead {
  const { key, number } = row;
  const refresh = useRpcMutation({ contract: sourceControlContract, method: "refreshChange" });
  const keys = useMemo(() => [key], [key]);
  // The read `detail` came from, shared: a Retry lasts until its answer is in there.
  const { refetch } = useRpcKeyedQuery({
    contract: sourceControlContract,
    method: "changeDetail",
    keys,
  });
  const { mutate } = refresh;
  const [retrying, setRetrying] = useState(false);
  const retry = useCallback(() => {
    setRetrying(true);
    void mutate({ key })
      .catch(() => undefined)
      .then(refetch)
      .finally(() => setRetrying(false));
  }, [mutate, key, refetch]);
  const again = { retry, retrying };
  if (forge.state === "failed" && forge.at === null)
    return retrying
      ? { state: "unread", ...again }
      : { state: "failed", problem: forge.problem, ...again };
  if (forge.state === "unread") return { state: "unread", ...again };
  return { state: number === null ? "none" : "read", ...again };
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
