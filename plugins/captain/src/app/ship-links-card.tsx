/**
 * The ship ask's links row, flat on the banner under the path line:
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

function SourceControlLinkItem({
  sourceControl,
  isPr,
}: {
  sourceControl: ShipSourceControlLink;
  isPr: boolean;
}) {
  const isChange = sourceControl.kind === "change";
  const heading = isChange ? "Source Control" : isPr ? "GitHub" : "GitHub compare";
  const title = sourceControlLinkTitle(sourceControl, isPr);
  return (
    <UrlLink
      href={sourceControl.href}
      data-testid="ship-source-control-link"
      data-link-kind={sourceControl.kind}
      title={title}
      className={cn(
        TAP,
        surface.bannerHover,
        TEXT_ACTION_PRESS,
        "inline-flex min-w-0 max-w-full items-center gap-1.5 rounded px-1.5 py-1 text-xs text-foreground no-underline focus-visible:outline-1",
      )}
    >
      <Icon
        name={isPr ? "GitPullRequest" : "GitBranch"}
        aria-hidden
        className="size-3.5 shrink-0 text-muted-foreground"
      />
      {isChange || isPr ? (
        <span className="shrink-0 font-medium">{heading}</span>
      ) : (
        // A phone says Compare: the icon and arrow already say it opens GitHub.
        <span className="shrink-0 font-medium">
          <span className="max-sm:hidden">{heading}</span>
          <span className="sm:hidden">Compare</span>
        </span>
      )}
      {/* The range or PR repeats the path line, so a phone drops it to keep both links on one line. */}
      <span className="min-w-0 truncate font-mono text-muted-foreground max-sm:hidden" dir="ltr">
        {sourceControl.label}
      </span>
      <Icon
        name={isChange ? "ChevronRight" : "ExternalLink"}
        aria-hidden
        className="size-3 shrink-0 text-muted-foreground"
      />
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

/**
 * Jump to the Captain's message, or open the task when no message is known.
 * Ship asks label the jump `Jump to review`; banner notes pass their own label
 * and test id. `edge` pulls a link at the row's start or end flush with the
 * text; an `inline` link keeps the row's gap on both sides.
 */
export function ReviewLinkItem({
  review,
  edge,
  label = "Jump to review",
  testId = "ship-jump-to-review",
  title = "Jump to the Captain’s review message",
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
  const edgeClass = cn(EDGE_CLASS[edge], className);
  if (review.kind === "message") {
    return (
      <UrlLink
        href={threadMessageUrl(review.projectId, review.threadId, review.seq)}
        data-testid={testId}
        data-review-kind="message"
        title={title}
        onClick={onClick}
        className={cn(
          TAP,
          surface.bannerHover,
          TEXT_ACTION_PRESS,
          edgeClass,
          "inline-flex shrink-0 items-center gap-1 rounded px-2 py-1 text-xs font-medium text-muted-foreground no-underline hover:text-foreground focus-visible:outline-1 max-sm:py-2",
        )}
      >
        <Icon name="MessageSquare" aria-hidden className="size-3.5 shrink-0" />
        <span>{label}</span>
      </UrlLink>
    );
  }
  return (
    <UrlLink
      href={review.href}
      data-testid={testId}
      data-review-kind="task"
      onClick={onClick}
      title={`Open ${review.taskKey} in Tasks`}
      className={cn(
        TAP,
        surface.bannerHover,
        TEXT_ACTION_PRESS,
        edgeClass,
        "inline-flex shrink-0 items-center gap-1 rounded px-2 py-1 text-xs font-medium text-muted-foreground no-underline hover:text-foreground focus-visible:outline-1 max-sm:py-2",
      )}
    >
      <Icon name="FileText" aria-hidden className="size-3.5 shrink-0" />
      <span>{`Open ${review.taskKey}`}</span>
    </UrlLink>
  );
}

export function ShipLinksCard({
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

  // A row of quiet links on the banner itself, not a box: they wrap as whole
  // links on a narrow phone rather than squeeze side by side.
  return (
    <div
      className="flex min-w-0 flex-wrap items-center gap-x-1 pl-3.5 text-xs"
      data-testid="ship-links-card"
    >
      {sourceControl !== null ? (
        <SourceControlLinkItem sourceControl={sourceControl} isPr={isPr} />
      ) : null}

      {review !== null ? <ReviewLinkItem review={review} edge="inline" /> : null}
    </div>
  );
}
