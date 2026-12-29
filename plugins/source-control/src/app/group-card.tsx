/**
 * Several Changes an agent shared as one card: each one's own card, then
 * Ship all, which asks the thread's agent to ship those not yet merged, and
 * Merge all once each of those is a pull request ready to merge. Once every
 * pull request has merged the card says so and offers neither. Ported from
 * code-review's grouped Review card (`src/app/review-embed.tsx`). Merge all
 * does not ask the agent: it merges each pull request in card order, pinned
 * to the head and base shown when the reader chose it, and stops at the first
 * that does not merge.
 */
import {
  experimental_useRpcKeyedQuery as useRpcKeyedQuery,
  experimental_useRpcMutation as useRpcMutation,
} from "@get-bb/plugin-sdk/app";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { GroupEntry } from "../core/directive.ts";
import type { ChangeDetail } from "../core/review.ts";
import { sourceControlContract } from "../contract/rpc.ts";
import { ChangeCard, useSeen } from "./chat-card.tsx";
import { useEscapeLayer } from "./escape.ts";
import { useShownFailure } from "./page/hooks.ts";
import { cx, plural } from "./format.ts";
import { mergeAll, mergeAllText } from "./merge-all.ts";
import {
  mergeTarget,
  readyToMerge,
  runTrackedMerge,
  useChangeMerge,
  type MergeTarget,
} from "./merge.tsx";
import { CompactButton } from "@bb-plugins/ui/button";
import { Skeleton } from "@bb-plugins/ui/skeleton";
import { COARSE_TARGET_CLASS, Pending, RETRY_ROW_CLASS, RetryButton } from "./ui.tsx";

/** One place on the card: a Change, or a note for a target that did not resolve. */
export type GroupItem =
  | { id: string; entry: GroupEntry }
  /** `reading`: bb is still looking the target up. */
  | { id: string; note: ReactNode; reading?: boolean };

const FOOTER =
  "flex w-full max-w-[576px] min-w-0 flex-col gap-2 rounded-lg border border-solid border-border bg-background px-3 py-2 text-xs leading-4 text-foreground";

/** Where the card's pull requests stand, as each one's own card reads it now. */
type GroupStatus =
  | { kind: "reading" }
  | {
      kind: "read";
      total: number;
      merged: number;
      closed: number;
      /** Notes, and Changes bb could not read: Merge all cannot vouch for them. */
      unread: number;
      /** Neither merged nor closed: what Ship all asks the agent to ship. */
      remaining: GroupEntry[];
      /** The remaining pull requests, when every place on the card allows Merge all. */
      targets: MergeTarget[] | null;
    };

function groupStatus(
  items: readonly GroupItem[],
  details: Readonly<Record<string, ChangeDetail>> | undefined,
  readFailed: boolean,
): GroupStatus {
  if (items.some((item) => "note" in item && item.reading)) return { kind: "reading" };
  let merged = 0;
  let closed = 0;
  let unread = 0;
  const remaining: GroupEntry[] = [];
  const targets: MergeTarget[] = [];
  let mergeable = true;
  for (const item of items) {
    if (!("entry" in item)) {
      unread += 1;
      continue;
    }
    const detail = details?.[item.entry.key];
    if (
      !detail ||
      detail.state === "pending" ||
      (detail.state === "change" && detail.forge.state === "unread")
    ) {
      if (!readFailed) return { kind: "reading" };
      unread += 1;
    } else if (detail.state === "missing") unread += 1;
    else if (detail.row.state === "merged") merged += 1;
    else if (detail.row.state === "closed") closed += 1;
    else {
      remaining.push(item.entry);
      const target = readyToMerge(detail) ? mergeTarget(detail) : null;
      if (target) targets.push(target);
      else mergeable = false;
    }
  }
  return {
    kind: "read",
    total: items.length,
    merged,
    closed,
    unread,
    remaining,
    targets: mergeable && unread === 0 && targets.length > 0 ? targets : null,
  };
}

type GroupStatusRead = {
  status: GroupStatus;
  readFailed: boolean;
  retry: () => void;
};

/** The card's pull requests, read like each card reads its own. */
function useGroupStatus(items: readonly GroupItem[], enabled: boolean): GroupStatusRead {
  const keys = useMemo(
    () => items.flatMap((item) => ("entry" in item ? [item.entry.key] : [])),
    [items],
  );
  const query = useRpcKeyedQuery({
    contract: sourceControlContract,
    method: "changeDetail",
    keys,
    enabled: enabled && keys.length > 0,
  });
  const failed = useShownFailure(query, keys.join() || null, enabled) !== null;
  const status = useMemo(() => groupStatus(items, query.data, failed), [items, query.data, failed]);
  const { refetch } = query;
  const retry = useCallback(() => void refetch(), [refetch]);
  return { status, readFailed: failed, retry };
}

/** "1 of 3 merged. 1 closed." for a card with work left or places it cannot read. */
function summaryText(status: Extract<GroupStatus, { kind: "read" }>): string {
  const parts: string[] = [];
  if (status.merged > 0) parts.push(`${status.merged} of ${status.total} merged.`);
  if (status.closed > 0) parts.push(`${status.closed} closed.`);
  if (status.unread > 0) parts.push(`${status.unread} could not be read.`);
  return parts.join(" ");
}

function useShipAll(threadId: string, entries: readonly GroupEntry[]) {
  const ship = useRpcMutation({ contract: sourceControlContract, method: "shipGroup" });
  const [sent, setSent] = useState<string | null>(null);
  const inFlight = useRef(false);
  const send = async () => {
    if (inFlight.current) return;
    inFlight.current = true;
    setSent(null);
    try {
      const result = await ship.mutate({ threadId, changes: [...entries] });
      setSent(result.ok ? "Asked the agent to ship them." : result.message);
    } catch (error) {
      setSent(error instanceof Error ? error.message : "The request failed.");
    } finally {
      inFlight.current = false;
    }
  };
  return { send, pending: ship.isPending, sent };
}

/** Merge all: an inline confirm, then each pull request in turn. */
function useMergeAll() {
  const merge = useChangeMerge();
  const [confirming, setConfirming] = useState<MergeTarget[] | null>(null);
  const [running, setRunning] = useState<{ index: number; total: number } | null>(null);
  const [outcome, setOutcome] = useState<string | null>(null);
  const inFlight = useRef(false);
  const run = async (targets: MergeTarget[]) => {
    if (inFlight.current) return;
    inFlight.current = true;
    setConfirming(null);
    setOutcome(null);
    setRunning({ index: 0, total: targets.length });
    try {
      const result = await mergeAll(targets, {
        merge: (target, method) => runTrackedMerge(target, merge, method),
        onStart: (index) => setRunning({ index, total: targets.length }),
      });
      setOutcome(mergeAllText(result));
    } finally {
      inFlight.current = false;
      setRunning(null);
    }
  };
  return { confirming, setConfirming, running, outcome, run };
}

type ShipAll = ReturnType<typeof useShipAll>;
type MergeAll = ReturnType<typeof useMergeAll>;

function GroupMergeButton({
  targets,
  scope,
  busy,
  merging,
}: {
  targets: MergeTarget[] | null;
  scope: "all" | "remaining";
  busy: boolean;
  merging: MergeAll;
}) {
  if (!targets && merging.running === null) return null;
  const label = merging.running
    ? `Merging ${merging.running.index + 1} of ${merging.running.total}`
    : `Merge ${scope} ${targets!.length}`;
  return (
    <CompactButton
      size="sm"
      variant="default"
      className={cx("min-w-0 flex-[1_1_8rem]", COARSE_TARGET_CLASS)}
      data-testid="sc-group-merge"
      disabled={busy}
      // The run keeps the heads and bases seen now, whatever arrives meanwhile.
      onClick={() => {
        if (targets) merging.setConfirming(targets);
      }}
    >
      <Pending pending={merging.running !== null} icon="GitMerge" />
      {label}
    </CompactButton>
  );
}

/** What the card can still do: reading, all merged, or Ship and Merge for what is left. */
function GroupActions({
  read,
  readFailed,
  onRetry,
  ship,
  merging,
}: {
  read: Extract<GroupStatus, { kind: "read" }>;
  readFailed: boolean;
  onRetry: () => void;
  ship: ShipAll;
  merging: MergeAll;
}) {
  const { remaining, targets, total } = read;
  if (read.merged === total && merging.running === null)
    return (
      <p className="m-0 text-muted-foreground" data-testid="sc-group-landed">
        All {total} merged.
      </p>
    );
  // "all" while nothing on the card is done or unreadable, else only what is left.
  const scope = remaining.length === total ? "all" : "remaining";
  const busy = ship.pending || merging.running !== null;
  const summary = summaryText(read);
  const showActions = remaining.length > 0 || merging.running !== null;
  return (
    <>
      {summary || readFailed ? (
        <div className={cx("flex min-w-0 items-center gap-2", readFailed && RETRY_ROW_CLASS)}>
          {summary ? (
            <p className="m-0 min-w-0 flex-1 text-muted-foreground" data-testid="sc-group-summary">
              {summary}
            </p>
          ) : null}
          {readFailed ? (
            <RetryButton pending={false} onClick={onRetry} name="Retry reading changes" />
          ) : null}
        </div>
      ) : null}
      {showActions ? (
        <div className="flex min-w-0 flex-wrap gap-2">
          {remaining.length > 0 ? (
            <CompactButton
              size="sm"
              variant="outline"
              className={cx("min-w-0 flex-[1_1_8rem]", COARSE_TARGET_CLASS)}
              data-testid="sc-group-ship"
              disabled={busy}
              onClick={() => void ship.send()}
            >
              <Pending pending={ship.pending} icon="Sent" />
              Ship {scope} {remaining.length}
            </CompactButton>
          ) : null}
          <GroupMergeButton targets={targets} scope={scope} busy={busy} merging={merging} />
        </div>
      ) : null}
    </>
  );
}

function GroupFooter({ threadId, read }: { threadId: string; read: GroupStatusRead }) {
  const { status, readFailed, retry } = read;
  const ship = useShipAll(threadId, status.kind === "read" ? status.remaining : []);
  const merging = useMergeAll();
  const cancel = useRef<HTMLButtonElement>(null);
  const confirmBox = useRef<HTMLDivElement>(null);
  const confirmingNow = merging.confirming !== null;
  useEscapeLayer(confirmBox, () => merging.setConfirming(null), { open: confirmingNow });
  // The confirm step takes focus, so the keyboard lands on Cancel, not on a merge.
  useEffect(() => {
    if (confirmingNow) cancel.current?.focus();
  }, [confirmingNow]);
  const { confirming } = merging;
  let body: ReactNode;
  if (confirming)
    body = (
      <div ref={confirmBox} className="flex min-w-0 flex-col gap-2">
        <p className="m-0 text-muted-foreground">
          Merge {confirming.map((target) => `#${target.number}`).join(", ")} one at a time, each at
          the head shown here. It stops at the first that does not merge.
        </p>
        <div className="flex flex-wrap justify-end gap-2">
          <CompactButton
            size="sm"
            variant="outline"
            className={COARSE_TARGET_CLASS}
            ref={cancel}
            onClick={() => merging.setConfirming(null)}
          >
            Cancel
          </CompactButton>
          <CompactButton
            size="sm"
            variant="default"
            className={COARSE_TARGET_CLASS}
            data-testid="sc-group-merge-confirm"
            onClick={() => void merging.run(confirming)}
          >
            Merge {confirming.length}
          </CompactButton>
        </div>
      </div>
    );
  else if (status.kind === "reading")
    body = (
      <div
        className="flex min-w-0 gap-2"
        aria-busy="true"
        aria-label="Reading these changes"
        data-testid="sc-group-reading"
      >
        <Skeleton className="h-7 flex-1" />
      </div>
    );
  else
    body = (
      <GroupActions
        read={status}
        readFailed={readFailed}
        onRetry={retry}
        ship={ship}
        merging={merging}
      />
    );
  return (
    <div className={FOOTER} data-testid="sc-group-footer">
      {body}
      {ship.sent ? <output className="m-0 block text-muted-foreground">{ship.sent}</output> : null}
      {merging.outcome ? (
        <output className="m-0 block text-muted-foreground" data-testid="sc-group-merge-outcome">
          {merging.outcome}
        </output>
      ) : null}
    </div>
  );
}

/** The grouped card: a count, each Change's card, then Ship all and Merge all for what is left. */
export function ChangeGroup({
  items,
  threadId,
}: {
  items: readonly GroupItem[];
  threadId: string;
}) {
  const root = useRef<HTMLDivElement>(null);
  const visible = useSeen(root);
  const read = useGroupStatus(items, visible);
  return (
    <section
      ref={root}
      data-bb-plugin="source-control"
      data-testid="sc-group"
      aria-label={plural(items.length, "change")}
      className="my-2 flex w-full min-w-0 flex-col"
    >
      <span className="text-xs leading-4 font-medium text-muted-foreground">
        {plural(items.length, "change")}
      </span>
      {items.map((item) =>
        "entry" in item ? (
          <ChangeCard
            key={item.id}
            changeKey={item.entry.key}
            revision={item.entry.revision}
            threadId={threadId}
            grouped
          />
        ) : (
          <div key={item.id} className="my-2">
            {item.note}
          </div>
        ),
      )}
      <GroupFooter threadId={threadId} read={read} />
    </section>
  );
}
