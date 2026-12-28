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
import type { ChangeDetail } from "../../core/review.ts";

type Ready = Extract<ChangeDetail, { state: "change" }>;

export type PullRequestRead = (
  | { state: "unread" | "none" | "read" }
  /** GitHub never answered. A read that failed after a good one is `read` or `none`. */
  | { state: "failed"; problem: Problem }
) & { retry: () => void };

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
  if (forge.state === "failed" && forge.at === null)
    return retrying
      ? { state: "unread", retry }
      : { state: "failed", problem: forge.problem, retry };
  if (forge.state === "unread") return { state: "unread", retry };
  return { state: number === null ? "none" : "read", retry };
}
