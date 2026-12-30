import {
  experimental_DetailRow as DetailRow,
  experimental_ThreadContextCardRow as CardRow,
  experimental_useRpcQuery as useRpcQuery,
} from "@get-bb/plugin-sdk/app";
import { blockedLine } from "../lib/blocked-line";
import { gtdSidebarRpcContract } from "../lib/rpc-contract";
import { Icon } from "./hugeicon";

const NO_INPUT = {};

/** The row's mark as one of bb's named icons, which is all its Info rows take. */
export const BLOCKED_ICON = {
  name: "gtd-sidebar/blocked",
  component: ({ className }: { className?: string }) => (
    <Icon name="Blocked" className={className} aria-hidden />
  ),
};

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
    <DetailRow icon={BLOCKED_ICON.name} label="Blocked on" align="start">
      <span className="wrap-anywhere">{reason}</span>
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
