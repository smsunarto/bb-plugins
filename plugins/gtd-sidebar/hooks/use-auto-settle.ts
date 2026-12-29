import { useMemo } from "react";
import {
  experimental_useRpcMutation as useRpcMutation,
  type ExperimentalRpcOptimisticCache,
} from "@get-bb/plugin-sdk/app";
import { toast } from "sonner";
import { gtdSidebarRpcContract, type AutoSettleBehavior } from "../lib/rpc-contract";
import { useCommittedEvent } from "./use-committed-event";
import { useListRead, type ListRead } from "./use-list-gate";

const EMPTY_INPUT = {};

export interface AutoSettleApi {
  read: ListRead;
  /** Undefined until the read answers. */
  behaviorFor(threadId: string): AutoSettleBehavior | undefined;
  setBehavior(threadId: string, behavior: AutoSettleBehavior): void;
}

export function useAutoSettle(): AutoSettleApi {
  const { data, read } = useListRead("listAutoSettle", "auto-settle");
  const overrides = data?.overrides;

  const mutation = useRpcMutation({
    contract: gtdSidebarRpcContract,
    method: "setAutoSettle",
    optimistic: (
      input: { threadId: string; behavior: AutoSettleBehavior },
      cache: ExperimentalRpcOptimisticCache<typeof gtdSidebarRpcContract>,
    ) => {
      cache.update("listAutoSettle", EMPTY_INPUT, (current) => {
        const next = { ...current.overrides };
        if (input.behavior === "never") next[input.threadId] = "never";
        else delete next[input.threadId];
        return { overrides: next };
      });
    },
  });

  const setBehavior = useCommittedEvent((threadId: string, behavior: AutoSettleBehavior) => {
    void mutation.mutate({ threadId, behavior }).catch((error: unknown) => {
      toast.error(
        error instanceof Error ? error.message : "Couldn’t update auto-settle preference.",
      );
    });
  });

  return useMemo<AutoSettleApi>(
    () => ({
      read,
      behaviorFor: (threadId) => overrides && (overrides[threadId] ?? "default"),
      setBehavior,
    }),
    [read, overrides, setBehavior],
  );
}
