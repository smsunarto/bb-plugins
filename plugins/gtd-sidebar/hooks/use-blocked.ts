import { useMemo } from "react";
import {
  experimental_useRpcMutation as useRpcMutation,
  type ExperimentalRpcOptimisticCache,
} from "@get-bb/plugin-sdk/app";
import { toast } from "sonner";
import type { BlockedMark } from "../lib/blocked-line";
import { gtdSidebarRpcContract } from "../lib/rpc-contract";
import { useCommittedEvent } from "./use-committed-event";
import { useListRead, type ListRead } from "./use-list-gate";

const EMPTY_INPUT = {};

export interface BlockedApi {
  /** Without its answer no thread reads as blocked. */
  read: ListRead;
  marks: ReadonlyMap<string, BlockedMark>;
  /** Takes the mark back on the click; a failed write puts it back. */
  clear(threadId: string): void;
}

/** The threads that marked themselves blocked with the `mark_blocked` tool. */
export function useBlocked(): BlockedApi {
  const { data, read } = useListRead("listBlocked", "blocked threads");
  const stored = data?.marks;
  const marks = useMemo(
    () => new Map(stored?.map((mark) => [mark.threadId, mark] as const)),
    [stored],
  );
  const { mutate } = useRpcMutation({
    contract: gtdSidebarRpcContract,
    method: "clearBlocked",
    optimistic: (
      { threadId }: { threadId: string },
      cache: ExperimentalRpcOptimisticCache<typeof gtdSidebarRpcContract>,
    ) =>
      cache.update("listBlocked", EMPTY_INPUT, (current) => ({
        marks: current.marks.filter((mark) => mark.threadId !== threadId),
      })),
  });
  const clear = useCommittedEvent((threadId: string) => {
    void mutate({ threadId }).catch((error: unknown) => {
      toast.error(error instanceof Error ? error.message : "Couldn’t take the blocked mark back.");
    });
  });
  return useMemo(() => ({ read, marks, clear }), [read, marks, clear]);
}
