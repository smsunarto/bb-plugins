/**
 * The card for `::source-control` with no key: this thread's work as it is
 * now. An agent writes it by hand, with no tool call, so it has no Change or
 * head of its own; the card takes both from the thread's row. A thread whose
 * branch has commits or a pull request shows that Change's card, with publication
 * actions while the branch has work to ship. One with no commits of its own and
 * only uncommitted files shows nothing: there is no Change to review yet.
 */
import {
  experimental_useRpcKeyedQuery as useRpcKeyedQuery,
  experimental_useRpcMutation as useRpcMutation,
} from "@get-bb/plugin-sdk/app";
import { useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import { EmptyState } from "@bb-plugins/ui/empty-state";
import {
  describeProblem,
  tabView,
  type CheckoutChange,
  type ThreadChange,
} from "../core/change.ts";
import {
  shipTarget,
  canCreatePr,
  canShip,
  forgeState,
  hasWork,
  summarize,
  type ChangeSummary,
  type ShipMode,
} from "../core/status.ts";
import type { ChangeKey } from "../core/ids.ts";
import { sourceControlContract } from "../contract/rpc.ts";
import { CardNote, CardSkeleton, ChangeCard, useSeen } from "./chat-card.tsx";
import { cx } from "./format.ts";
import { CompactButton } from "@bb-plugins/ui/button";
import { Skeleton } from "@bb-plugins/ui/skeleton";
import { CARD_ACTION_CLASS, COARSE_TARGET_CLASS, Pending } from "./ui.tsx";
import { AlertDescription } from "@bb-plugins/ui/alert";

/**
 * Create PR or Ship to main: one message asking the thread's agent to open a
 * pull request (`create-pr`) or land on the default branch (`ship-to-main`).
 * `at` is the card's `workAtCheckout` key when it names a checkout or branch
 * other than the thread's own.
 */
export function useShipThread(
  threadId: string,
  row: ThreadChange | undefined,
  refresh: () => void,
  at?: string,
) {
  const ship = useRpcMutation({ contract: sourceControlContract, method: "shipThread" });
  const [pendingMode, setPendingMode] = useState<ShipMode | null>(null);
  const [sent, setSent] = useState<string | null>(null);
  const inFlight = useRef(false);
  const expected = shipTarget(row);
  const send = async (mode: ShipMode) => {
    if (!expected || inFlight.current) return;
    inFlight.current = true;
    setPendingMode(mode);
    setSent(null);
    try {
      const result = await ship.mutate({
        threadId,
        ...(at === undefined ? {} : { at }),
        mode,
        expected,
      });
      if (!result.ok) refresh();
      setSent(
        result.ok
          ? mode === "create-pr"
            ? "Asked the agent to create a PR."
            : "Asked the agent to ship to main."
          : result.message,
      );
    } catch (error) {
      setSent(error instanceof Error ? error.message : "The request failed.");
    } finally {
      inFlight.current = false;
      setPendingMode(null);
    }
  };
  return { send, pending: ship.isPending || pendingMode !== null, pendingMode, sent };
}

/** What a thread's card adds to its Change's: Create PR and Ship to main, while work remains. */
export type ThreadShip = {
  /** Null when nothing is left to ship. */
  button: ReactNode;
  /** What the last Create PR or Ship to main action came to. */
  sent: string | null;
  /** How many buttons that is. */
  count: number;
};

export function ShipActions({
  ship,
  createPr,
}: {
  ship: ReturnType<typeof useShipThread>;
  /** Show Create PR when on GitHub and no pull request exists yet. */
  createPr: boolean;
}) {
  return (
    <>
      {createPr ? (
        <CompactButton
          size="sm"
          variant="default"
          data-testid="sc-card-create-pr"
          disabled={ship.pending}
          onClick={() => void ship.send("create-pr")}
          className={cx(CARD_ACTION_CLASS, "gap-2 whitespace-nowrap")}
        >
          <Pending pending={ship.pendingMode === "create-pr"} icon="GitPullRequest" />
          Create PR
        </CompactButton>
      ) : null}
      <CompactButton
        size="sm"
        variant="default"
        data-testid="sc-card-ship-to-main"
        disabled={ship.pending}
        onClick={() => void ship.send("ship-to-main")}
        className={cx(CARD_ACTION_CLASS, "gap-2 whitespace-nowrap")}
      >
        <Pending pending={ship.pendingMode === "ship-to-main"} icon="Sent" />
        Ship to main
      </CompactButton>
    </>
  );
}

export function Quiet({ children, testId }: { children: string; testId: string }) {
  // EmptyState takes no testid: the wrapper carries it.
  return (
    <div data-testid={testId}>
      <EmptyState messageClassName="m-0" message={children} />
    </div>
  );
}

/** The ship slot for the thread's own Change: Create PR and Ship to main while work remains. */
export function threadShip(
  summary: NonNullable<ReturnType<typeof summarize>>,
  ship: ReturnType<typeof useShipThread>,
): ThreadShip {
  const createPr = canCreatePr(summary);
  return canShip(summary)
    ? {
        button: <ShipActions ship={ship} createPr={createPr} />,
        sent: ship.sent,
        count: createPr ? 2 : 1,
      }
    : { button: null, sent: ship.sent, count: 0 };
}

/**
 * A keyed card (`::source-control{key}`, from the share tool) gets the same
 * actions as the hand-written one when its Change is still this thread's own
 * branch. The thread read is the composer strip's, so it costs no new read.
 */
export function OwnChangeCard({
  changeKey,
  revision,
  threadId,
}: {
  changeKey: ChangeKey;
  revision: string | null;
  threadId: string;
}) {
  const root = useRef<HTMLDivElement>(null);
  const visible = useSeen(root);
  const keys = useMemo(() => [threadId], [threadId]);
  const query = useRpcKeyedQuery({
    contract: sourceControlContract,
    method: "changeForThread",
    keys,
    enabled: visible,
  });
  const row = query.data?.[threadId];
  const ship = useShipThread(threadId, row, () => void query.refetch());
  const summary = summarize(row);
  const own = summary !== null && summary.key === changeKey;
  let thread: ThreadShip | null = null;
  if (own) thread = threadShip(summary, ship);
  // Whether the Change is this thread's own can take as long as the checkout's first read: only its actions wait.
  else if (row && tabView(row).kind === "loading")
    thread = {
      button: <Skeleton className={cx("h-7", CARD_ACTION_CLASS)} />,
      sent: null,
      count: 1,
    };
  return (
    <div ref={root} data-bb-plugin="source-control" className="flex w-full min-w-0">
      <ChangeCard
        changeKey={changeKey}
        revision={revision}
        threadId={threadId}
        thread={thread}
        waiting={!row && !query.error}
      />
    </div>
  );
}

/** The card when the read cannot be drawn as work: why, with Try again, or a placeholder while it loads. */
function UnreadCard({
  threadId,
  at,
  row,
  error,
  errorPrefix,
  retry,
}: {
  threadId: string;
  at?: string | undefined;
  row: CheckoutChange | undefined;
  error: Error | null;
  errorPrefix: string;
  retry: () => Promise<unknown>;
}) {
  const refresh = useRpcMutation({ contract: sourceControlContract, method: "refreshThread" });
  const [retrying, setRetrying] = useState(false);
  const [retryError, setRetryError] = useState<string | null>(null);
  const problem = row?.local.problem;
  if (retrying || !(problem || (error && !row))) return <CardSkeleton />;
  // A read that ran long is not an error: bb reads again on its own.
  const slow = problem?.kind === "host-slow";
  const onRetry = async () => {
    setRetrying(true);
    setRetryError(null);
    try {
      if (problem)
        await refresh.mutate({ threadId, reprobe: true, ...(at === undefined ? {} : { at }) });
      await retry();
    } catch (reason) {
      setRetryError(reason instanceof Error ? reason.message : "The request failed.");
    } finally {
      setRetrying(false);
    }
  };
  return (
    <CardNote testId="sc-card-failed" tone={slow ? "note" : "failed"}>
      <AlertDescription>
        {slow ? "Still reading this checkout. " : null}
        {problem ? describeProblem(problem) : `${errorPrefix} ${error?.message}`}
        {slow ? " bb will read it again." : null}
        {retryError ? ` Couldn't try again. ${retryError}` : null}
      </AlertDescription>
      <div>
        <CompactButton
          size="sm"
          variant="outline"
          className={COARSE_TARGET_CLASS}
          onClick={() => void onRetry()}
        >
          Try again
        </CompactButton>
      </div>
    </CardNote>
  );
}

/** Shared state-shell for ThreadCard and CheckoutCard: ChangeCard, hidden, none, summary, or unread. */
export function WorkCardShell({
  root,
  threadId,
  at,
  row,
  reviewable = true,
  hideWhenUncommittedOnly,
  noneReason,
  renderSummary,
  ship,
  error,
  errorPrefix,
  retry,
  shellClassName,
}: {
  root: RefObject<HTMLDivElement | null>;
  threadId: string;
  /** The card's `workAtCheckout` key, when it names a checkout or branch. */
  at?: string;
  row: ThreadChange | undefined;
  reviewable?: boolean;
  hideWhenUncommittedOnly: (
    summary: ChangeSummary,
    checkout: CheckoutChange | undefined,
  ) => boolean;
  noneReason: (reason: string) => string;
  renderSummary: (summary: ChangeSummary, checkout: CheckoutChange | undefined) => ReactNode;
  ship: ReturnType<typeof useShipThread>;
  error: Error | null;
  errorPrefix: string;
  retry: () => Promise<unknown>;
  shellClassName?: string;
}) {
  const summary = summarize(row);
  if (summary?.key && hasWork(summary) && reviewable) {
    return (
      <div ref={root} data-bb-plugin="source-control" className="flex w-full min-w-0">
        <ChangeCard
          changeKey={summary.key}
          revision={null}
          threadId={threadId}
          thread={threadShip(summary, ship)}
        />
      </div>
    );
  }
  const checkout = row?.state === "checkout" ? row : undefined;
  // Only uncommitted files: no Change to show yet. The root stays to keep the read live.
  if (summary && hideWhenUncommittedOnly(summary, checkout)) {
    return <div ref={root} data-bb-plugin="source-control" data-testid="sc-card-hidden" />;
  }
  // GitHub may still name a pull request for a branch with nothing of its own left here.
  const unread = checkout && forgeState(checkout.key, checkout.forge).state === "unread";
  let body: ReactNode;
  if (row?.state === "none") body = <Quiet testId="sc-card-none">{noneReason(row.reason)}</Quiet>;
  else if (summary && !unread) body = renderSummary(summary, checkout);
  const shell = "@container my-2 flex w-full min-w-0";
  if (body)
    return (
      <div ref={root} data-bb-plugin="source-control" className={cx(shell, shellClassName)}>
        {body}
      </div>
    );
  // Boxed as the ChangeCard above is, or its margins collapse and the messages below move when it loads.
  return (
    <div ref={root} data-bb-plugin="source-control" className="flex w-full min-w-0">
      <div className={shell}>
        {summary ? (
          <CardSkeleton />
        ) : (
          <UnreadCard
            threadId={threadId}
            at={at}
            row={checkout}
            error={error}
            errorPrefix={errorPrefix}
            retry={retry}
          />
        )}
      </div>
    </div>
  );
}

export function ThreadCard({ threadId }: { threadId: string }) {
  const root = useRef<HTMLDivElement>(null);
  const visible = useSeen(root);
  const keys = useMemo(() => [threadId], [threadId]);
  // The composer strip's read of the same thread: one read serves both.
  const query = useRpcKeyedQuery({
    contract: sourceControlContract,
    method: "changeForThread",
    keys,
    enabled: visible,
  });
  const ship = useShipThread(threadId, query.data?.[threadId], () => void query.refetch());
  return (
    <WorkCardShell
      root={root}
      threadId={threadId}
      row={query.data?.[threadId]}
      hideWhenUncommittedOnly={(summary) => summary.uncommitted > 0}
      noneReason={() => "This thread has no checkout to show changes from."}
      renderSummary={() => (
        <Quiet testId="sc-card-clean">
          Nothing left to ship: this thread's checkout is clean and has no commits of its own.
        </Quiet>
      )}
      ship={ship}
      error={query.error ?? null}
      errorPrefix="Couldn't read this thread's changes."
      retry={query.refetch}
    />
  );
}
