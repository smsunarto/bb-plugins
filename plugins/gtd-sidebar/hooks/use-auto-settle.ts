import { useMemo } from "react";
import {
  experimental_useRpcMutation as useRpcMutation,
  experimental_useRpcQuery as useRpcQuery,
  type ExperimentalRpcOptimisticCache,
} from "@get-bb/plugin-sdk/app";
import { toast } from "sonner";
import { gtdSidebarRpcContract, type AutoSettleBehavior } from "../lib/rpc-contract";
import { useCommittedEvent } from "./use-committed-event";

const EMPTY_INPUT = {};
const EMPTY_OVERRIDES: Readonly<Record<string, AutoSettleBehavior>> = {};

export interface AutoSettleApi {
  behaviorFor(threadId: string): AutoSettleBehavior;
  setBehavior(threadId: string, behavior: AutoSettleBehavior): void;
}

export function useAutoSettle(): AutoSettleApi {
  const { data } = useRpcQuery({
    contract: gtdSidebarRpcContract,
    method: "listAutoSettle",
    input: EMPTY_INPUT,
  });
  const overrides = data?.overrides ?? EMPTY_OVERRIDES;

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
      behaviorFor: (threadId) => overrides[threadId] ?? "default",
      setBehavior,
    }),
    [overrides, setBehavior],
  );
}
