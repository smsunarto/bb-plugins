/**
 * The ship ask's two links, a quiet group that trails the banner's answer
 * row and stays while that row swaps for the answer box or Sending…:
 * 1. Source Control / GitHub link:
 *    - PR path: opens bb's Source Control review page via a deterministic `gh:` key
 *      (or GitHub PR URL if no deterministic key exists).
 *    - Direct path: opens GitHub compare pinned at `<targetBranch>...<head>`.
 * 2. Jump-to-review link:
 *    - Scrolls the Captain thread to its persisted presenting message (`#msg=<seq>`),
 *      using the Captain thread's own project id.
 *    - Falls back to opening the task detail page in Tasks when no message is persisted.
 */
import { UrlLink } from "@get-bb/plugin-sdk/app";
import type { ReactNode } from "react";
import { surface } from "@bb-plugins/ui/surface";
import type { AskItem } from "../contract/queue.ts";
import {
  buildReviewLink,
  buildShipLinks,
  sourceControlLinkTitle,
  threadMessageUrl,
  type ShipLinks,
  type ShipPreview,
  type ShipReviewLink,
  type ShipSourceControlLink,
  type ShipSummary,
} from "../contract/ship.ts";
import { TAP, TEXT_ACTION_PRESS } from "./banner-tokens.ts";
import { Icon } from "@bb-plugins/ui/icon";
import { cn } from "@bb-plugins/ui/utils";

/**
 * Derives immediate first-render links from cached `AskItem`/`ShipPreview` data
 * before `shipReview` resolves, and reconciles with `liveLinks` once loaded
 * without letting a stale pre-persist `liveLinks` clobber `item.messageSeq`.
 */
export function resolveDisplayedShipLinks(input: {
  captainId: string;
  item: Pick<AskItem, "messageSeq" | "captainProjectId" | "task">;
  preview: ShipSummary | ShipPreview | null;
  liveLinks: ShipLinks | undefined;
}): ShipLinks {
  if (input.liveLinks === undefined) {
    return buildShipLinks({
      captainId: input.captainId,
      captainProjectId: input.item.captainProjectId,
      messageSeq: input.item.messageSeq,
      taskKey: input.item.task,
      summary: input.preview,
    });
  }
  const review =
    input.item.messageSeq != null && input.liveLinks.review?.kind !== "message"
      ? buildReviewLink({
          captainId: input.captainId,
          captainProjectId: input.item.captainProjectId,
          messageSeq: input.item.messageSeq,
          taskKey: input.item.task,
        })
      : input.liveLinks.review;
  return { sourceControl: input.liveLinks.sourceControl, review };
}

/**
 * A quiet link beside the ship row, the height of the row's Later: muted ink
 * that turns foreground on hover, 44px on touch, and a label that truncates
 * on one line with its whole text in the tooltip.
 */
const ROW_LINK = cn(
  TAP,
  surface.bannerHover,
  TEXT_ACTION_PRESS,
  "inline-flex h-7 max-w-full min-w-0 items-center gap-1.5 rounded px-2 text-xs font-medium text-muted-foreground no-underline hover:text-foreground focus-visible:outline-1",
);

function SourceControlLinkItem({
  sourceControl,
  isPr,
}: {
  sourceControl: ShipSourceControlLink;
  isPr: boolean;
}) {
  const isChange = sourceControl.kind === "change";
  const heading = isChange ? "Source Control" : isPr ? "GitHub" : "GitHub compare";
  // The PR number or range repeats the path line above, so the row names only
  // where the link goes; the tooltip keeps the whole target.
  const title = sourceControlLinkTitle(sourceControl, isPr);
  return (
    <UrlLink
      href={sourceControl.href}
      data-testid="ship-source-control-link"
      data-link-kind={sourceControl.kind}
      title={title}
      className={ROW_LINK}
    >
      <Icon
        name={isPr ? "GitPullRequest" : "GitBranch"}
        aria-hidden
        className="size-3.5 shrink-0"
      />
      {isChange || isPr ? (
        <span className="min-w-0 truncate">{heading}</span>
      ) : (
        // A phone says Compare: the icon and arrow already say it opens GitHub.
        <span className="min-w-0 truncate">
          <span className="max-sm:hidden">{heading}</span>
          <span className="sm:hidden">Compare</span>
        </span>
      )}
      {isChange ? null : <Icon name="ExternalLink" aria-hidden className="size-3 shrink-0" />}
    </UrlLink>
  );
}

/** Where the link sits in its row: first, last after other content, or between controls. */
export type ReviewLinkEdge = "start" | "end" | "inline";

const EDGE_CLASS: Record<ReviewLinkEdge, string | undefined> = {
  start: "-ml-1.5 max-sm:-ml-1",
  end: "ml-auto -mr-1.5 max-sm:-mr-1",
  inline: undefined,
};

/** Where a review link goes, the icon that says so, and its default tooltip. */
function reviewDestination(review: ShipReviewLink): {
  href: string;
  icon: string;
  title: string;
} {
  return review.kind === "message"
    ? {
        href: threadMessageUrl(review.projectId, review.threadId, review.seq),
        icon: "MessageSquare",
        title: "Jump to the Captain’s review message",
      }
    : { href: review.href, icon: "FileText", title: `Open ${review.taskKey} in Tasks` };
}

/**
 * The one anchor both review links render: the destination, its icon, the
 * review kind and the tooltip. A message link may name its own tooltip; a
 * task link always says which task it opens. Callers give the label and look.
 */
function ReviewAnchor({
  review,
  testId,
  title,
  className,
  onClick,
  children,
}: {
  review: ShipReviewLink;
  testId: string;
  title?: string;
  className: string;
  onClick?: () => void;
  children: ReactNode;
}) {
  const destination = reviewDestination(review);
  return (
    <UrlLink
      href={destination.href}
      data-testid={testId}
      data-review-kind={review.kind}
      title={review.kind === "message" ? (title ?? destination.title) : destination.title}
      onClick={onClick}
      className={className}
    >
      <Icon name={destination.icon} aria-hidden className="size-3.5 shrink-0" />
      {children}
    </UrlLink>
  );
}

/**
 * Jump to the Captain's message, or open the task when no message is known,
 * as banner notes show it: notes pass their own label and test id. `edge`
 * pulls a link at the row's start or end flush with the text; an `inline`
 * link keeps the row's gap on both sides.
 */
export function ReviewLinkItem({
  review,
  edge,
  label = "Jump to review",
  testId = "ship-jump-to-review",
  title,
  className,
  onClick,
}: {
  review: ShipReviewLink;
  edge: ReviewLinkEdge;
  label?: string;
  testId?: string;
  title?: string;
  className?: string;
  onClick?: () => void;
}) {
  return (
    <ReviewAnchor
      review={review}
      testId={testId}
      title={title}
      onClick={onClick}
      className={cn(
        TAP,
        surface.bannerHover,
        TEXT_ACTION_PRESS,
        EDGE_CLASS[edge],
        className,
        "inline-flex shrink-0 items-center gap-1 rounded px-2 py-1 text-xs font-medium text-muted-foreground no-underline hover:text-foreground focus-visible:outline-1 max-sm:py-2",
      )}
    >
      <span>{review.kind === "message" ? label : `Open ${review.taskKey}`}</span>
    </ReviewAnchor>
  );
}

/**
 * The ship ask's Source Control and review links as one quiet group, or
 * nothing when neither is known. The banner renders it after the answer row,
 * and keeps it there while that row swaps for the answer box or Sending…, so
 * the review stays one tap away while the user writes why not to ship. Each
 * label truncates rather than wraps; on a phone the review link says Review.
 */
export function ShipLinkGroup({
  captainId,
  item,
  preview,
  liveLinks,
}: {
  captainId: string;
  item: Pick<AskItem, "messageSeq" | "captainProjectId" | "task" | "shipPath">;
  preview: ShipSummary | ShipPreview | null;
  liveLinks: ShipLinks | undefined;
}) {
  const { sourceControl, review } = resolveDisplayedShipLinks({
    captainId,
    item,
    preview,
    liveLinks,
  });
  if (sourceControl === null && review === null) return null;
  const isPr =
    item.shipPath === "pr" ||
    (preview !== null && preview.path !== "direct" && preview.pr !== null);
  return (
    <div
      data-captain-ship-links=""
      className="ml-auto flex max-w-full min-w-0 flex-wrap items-center justify-end gap-1"
    >
      {sourceControl !== null ? (
        <SourceControlLinkItem sourceControl={sourceControl} isPr={isPr} />
      ) : null}
      {review !== null ? (
        <ReviewAnchor review={review} testId="ship-jump-to-review" className={ROW_LINK}>
          <span className="min-w-0 truncate">
            {review.kind === "message" ? (
              <>
                <span className="max-sm:hidden">Jump to review</span>
                <span className="sm:hidden">Review</span>
              </>
            ) : (
              `Open ${review.taskKey}`
            )}
          </span>
        </ReviewAnchor>
      ) : null}
    </div>
  );
}
