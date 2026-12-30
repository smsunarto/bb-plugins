import {
  experimental_DetailRow as DetailRow,
  experimental_ThreadContextCardRow as CardRow,
  experimental_useRpcQuery as useRpcQuery,
} from "@get-bb/plugin-sdk/app";
import { blockedLine } from "../lib/blocked-line";
import { gtdSidebarRpcContract } from "../lib/rpc-contract";
import { Icon } from "./hugeicon";

const NO_INPUT = {};

/** Why the thread is blocked; undefined when it is not, or not known yet. */
function useBlockedReason(threadId: string): string | undefined {
  const { data } = useRpcQuery({
    contract: gtdSidebarRpcContract,
    method: "listBlocked",
    input: NO_INPUT,
  });
  return data?.marks.find((mark) => mark.threadId === threadId)?.reason;
}

/** The reason in the thread's Info tab, in full: the one place a phone has room for it. */
export function BlockedInfoRow({ threadId }: { threadId: string }) {
  const reason = useBlockedReason(threadId);
  if (reason === undefined) return null;
  return (
    <DetailRow label="Blocked on" align="start">
      <span className="min-w-0 text-right wrap-anywhere">{reason}</span>
    </DetailRow>
  );
}

/** The reason in the thread's context card, cut to its one line with the rest in the tooltip. */
export function BlockedCardRow({ threadId }: { threadId: string }) {
  const reason = useBlockedReason(threadId);
  if (reason === undefined) return null;
  return (
    <CardRow
      leading={<Icon name="Blocked" className="size-4" aria-hidden />}
      label={blockedLine(reason)}
      title={blockedLine(reason)}
    />
  );
}
