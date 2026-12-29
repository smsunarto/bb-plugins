/**
 * The card for `::source-control{path branch}`: work an agent names by where
 * it is, in a checkout or on a branch other than the one bb placed its thread
 * on. The server reads that path on the thread's own host. A Change bb can
 * open (a listed checkout has it, or it has a pull request) is that Change's
 * card; a branch only this checkout knows shows as a branch to review and ship.
 */
import { experimental_useRpcKeyedQuery as useRpcKeyedQuery } from "@get-bb/plugin-sdk/app";
import { useMemo, useRef, type ReactNode } from "react";
import { describeProblem, type Placement } from "../core/change.ts";
import { checkoutWorkKey, pathChangeKey } from "../core/checkout-work.ts";
import { canCreatePr, canShip, changeState, hasWork, type ChangeSummary } from "../core/status.ts";
import { sourceControlContract } from "../contract/rpc.ts";
import { useConnectionLost } from "./surface-active.ts";
import { BranchGlyph, CARD, statusChip, useSeen } from "./chat-card.tsx";
import { useShownFailure } from "./page/hooks.ts";
import { plural } from "./format.ts";
import { OpenReviewButton } from "./open-review-button.tsx";
import { Quiet, ShipActions, useShipThread, WorkCardShell } from "./thread-card.tsx";
import { StateBadge } from "./page/rail.tsx";

/** The last segment of a checkout's path. */
const leaf = (path: string) => path.replace(/\/+$/, "").split("/").at(-1) || path;

/**
 * A branch with commits that no listed checkout or pull request has: what it
 * is, where, Open review, and Ship to main. The review reads this checkout, which
 * the server remembers once the card has read it.
 */
function BranchCard({
  threadId,
  summary,
  placement,
  where,
  ship,
}: {
  threadId: string;
  summary: ChangeSummary;
  placement: Placement;
  where: string;
  ship: ReturnType<typeof useShipThread>;
}) {
  const branch = summary.branch!;
  const chip = statusChip(changeState(summary));
  const commits = branch.commits.length + branch.moreCommits;
  // Keyed by where the branch is checked out, so its review reads this checkout with no card on screen.
  const reviewKey = pathChangeKey({
    hostId: placement.hostId,
    path: placement.path,
    branch: branch.name,
  });
  return (
    <div className={CARD} data-testid="sc-card-branch">
      <div className="flex min-w-0 items-start gap-2 p-3">
        <BranchGlyph />
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
            <StateBadge state={chip.state} label={chip.label} className="h-4 leading-3" />
            <span className="min-w-0 truncate font-mono text-[11px] leading-4 text-(--tertiary-foreground)">
              {branch.name}
            </span>
            <span className="shrink-0 text-[11px] leading-4 text-(--tertiary-foreground)">
              {plural(commits, "commit")}
            </span>
          </div>
          <span
            className="min-w-0 truncate text-[13px] leading-5 font-semibold text-foreground"
            title={branch.commits[0]?.subject ?? branch.name}
          >
            {branch.commits[0]?.subject ?? branch.name}
          </span>
          {/* The host and the checkout's folder, which tell checkouts apart; the full path on hover. */}
          <span
            className="min-w-0 truncate text-xs leading-4 text-muted-foreground"
            title={where}
            translate="no"
          >
            {placement.hostName} · <span className="font-mono">{leaf(placement.path)}</span>
          </span>
        </div>
      </div>
      <div className="flex min-w-0 flex-wrap gap-2 px-3 pb-3">
        <OpenReviewButton threadId={threadId} changeKey={reviewKey} />
        {canShip(summary) ? <ShipActions ship={ship} createPr={canCreatePr(summary)} /> : null}
      </div>
      {ship.sent ? (
        <output className="px-3 pb-3 text-xs leading-4 text-muted-foreground">{ship.sent}</output>
      ) : null}
    </div>
  );
}

/** Work only this checkout knows: its branch, else nothing to ship. */
function LocalWork({
  threadId,
  summary,
  placement,
  where,
  ship,
  stale,
}: {
  threadId: string;
  summary: ChangeSummary;
  placement: Placement;
  where: string;
  ship: ReturnType<typeof useShipThread>;
  /** Why the read drawn here could not be renewed, when it could not. */
  stale: string | null;
}) {
  let body: ReactNode;
  if (summary.branch && hasWork(summary)) {
    body = (
      <BranchCard
        threadId={threadId}
        summary={summary}
        placement={placement}
        where={where}
        ship={ship}
      />
    );
  } else {
    body = (
      <Quiet testId="sc-card-clean">
        {`Nothing left to ship: ${where} is clean and this branch has no commits of its own.`}
      </Quiet>
    );
  }
  return (
    <>
      {body}
      {stale ? (
        <span className="text-xs leading-4 text-muted-foreground" data-testid="sc-card-stale">
          {stale} This is what bb last read.
        </span>
      ) : null}
    </>
  );
}

export function CheckoutCard({
  threadId,
  path,
  branch,
}: {
  threadId: string;
  path: string | null;
  branch: string | null;
}) {
  const root = useRef<HTMLDivElement>(null);
  const visible = useSeen(root);
  const key = useMemo(() => checkoutWorkKey({ threadId, path, branch }), [threadId, path, branch]);
  const keys = useMemo(() => [key], [key]);
  const query = useRpcKeyedQuery({
    contract: sourceControlContract,
    method: "workAtCheckout",
    keys,
    enabled: visible,
  });
  const ship = useShipThread(threadId, query.data?.[key]?.row, () => void query.refetch(), key);
  const work = query.data?.[key];
  const lost = useConnectionLost();
  const error = useShownFailure(query, key, visible);
  return (
    <WorkCardShell
      root={root}
      threadId={threadId}
      at={key}
      row={work?.row}
      reviewable={work?.reviewable ?? false}
      hideWhenUncommittedOnly={(summary, checkout) =>
        checkout !== undefined && !(summary.branch && hasWork(summary)) && summary.uncommitted > 0
      }
      noneReason={(reason) => reason}
      renderSummary={(summary, checkout) => {
        if (!checkout) return null;
        const problem = checkout.local.problem ?? null;
        return (
          <LocalWork
            threadId={threadId}
            summary={summary}
            placement={checkout.placement}
            where={`${checkout.placement.hostName}:${checkout.placement.path}`}
            ship={ship}
            stale={lost ? "Reconnecting to bb…" : problem ? describeProblem(problem) : null}
          />
        );
      }}
      ship={ship}
      error={error}
      errorPrefix="Couldn't read this checkout."
      retry={query.refetch}
      shellClassName="flex-col gap-1"
    />
  );
}
