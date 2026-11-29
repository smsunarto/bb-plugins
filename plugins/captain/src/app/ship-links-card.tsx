/**
 * Compact links card inside the ship-ask banner:
 * 1. Source Control link opening bb's version control page (or GitHub fallback
 *    when Source Control is unavailable), for both PR and direct ship paths.
 * 2. Jump-to-review link scrolling the Captain thread to its presenting message
 *    (`#msg=<seq>`), falling back to a dialog showing the crew's `Final:`
 *    report comment and attachments on the task.
 */
import { Markdown, UrlLink, useBbContext } from "@get-bb/plugin-sdk/app";
import { surface } from "@bb-plugins/ui/surface";
import { useState } from "react";
import type { AskItem } from "../contract/queue.ts";
import {
  githubCompareUrl,
  sourceControlReviewUrl,
  threadMessageUrl,
  type ShipLinks,
  type ShipPreview,
  type ShipReviewLink,
  type ShipSourceControlLink,
  type ShipSummary,
} from "../contract/ship.ts";
import { TAP } from "./banner-tokens.ts";
import { Button, CompactButton } from "./components/ui/button.tsx";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "./components/ui/dialog.tsx";
import { Icon } from "./components/ui/icon.tsx";
import { cn } from "./lib/utils.ts";

function shortSha(sha: string): string {
  return sha.slice(0, 7);
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * Derives immediate first-render links from cached `AskItem`/`ShipPreview` data
 * before `shipReview` resolves, then defers to live `links` once available.
 */
export function resolveDisplayedShipLinks(input: {
  captainId: string;
  item: Pick<AskItem, "messageSeq">;
  preview: ShipSummary | ShipPreview | null;
  liveLinks: ShipLinks | undefined;
}): ShipLinks {
  if (input.liveLinks !== undefined) return input.liveLinks;
  const preview = input.preview;
  let sourceControl: ShipSourceControlLink | null = null;
  if (preview !== null) {
    const isPr = preview.path !== "direct" && preview.pr !== null;
    const label = isPr
      ? `PR #${preview.pr!.number}`
      : (preview.crewBranch ?? shortSha(preview.head));
    if (preview.sourceControlKey != null && preview.sourceControlKey !== "") {
      sourceControl = {
        kind: "change",
        key: preview.sourceControlKey,
        href: sourceControlReviewUrl(preview.sourceControlKey),
        label,
      };
    } else if (isPr) {
      sourceControl = { kind: "external", href: preview.pr!.url, label };
    } else if (preview.repo != null && preview.repo !== "") {
      sourceControl = {
        kind: "external",
        href: githubCompareUrl(preview.repo, preview.targetBranch, preview.head),
        label,
      };
    }
  }
  const review: ShipReviewLink | null =
    input.item.messageSeq != null
      ? { kind: "message", threadId: input.captainId, seq: input.item.messageSeq }
      : null;
  return { sourceControl, review };
}

function SourceControlLinkItem({
  sourceControl,
  isPr,
}: {
  sourceControl: ShipSourceControlLink;
  isPr: boolean;
}) {
  const isChange = sourceControl.kind === "change";
  const title = isChange
    ? `Open ${sourceControl.label} in Source Control`
    : `Open ${sourceControl.label} on GitHub`;
  return (
    <UrlLink
      href={sourceControl.href}
      data-testid="ship-source-control-link"
      data-link-kind={sourceControl.kind}
      title={title}
      className={cn(
        TAP,
        surface.bannerHover,
        "-ml-1.5 flex min-w-0 flex-1 items-center gap-1.5 rounded px-1.5 py-1 text-xs text-foreground no-underline transition-colors focus-visible:outline-1 max-sm:-ml-1 max-sm:py-2",
      )}
    >
      <Icon
        name={isPr ? "GitPullRequest" : "GitBranch"}
        aria-hidden
        className="size-3.5 shrink-0 text-muted-foreground"
      />
      <span className="flex min-w-0 items-center gap-1.5 max-sm:flex-1 max-sm:flex-col max-sm:items-start max-sm:gap-0">
        <span className="shrink-0 font-medium max-sm:leading-tight">
          {isChange ? "Source Control" : "GitHub"}
        </span>
        <span className="min-w-0 max-w-full truncate font-mono text-2xs text-muted-foreground max-sm:leading-tight">
          {sourceControl.label}
        </span>
      </span>
      <Icon
        name={isChange ? "ChevronRight" : "ExternalLink"}
        aria-hidden
        className="size-3 shrink-0 text-muted-foreground"
      />
    </UrlLink>
  );
}

function ReviewLinkItem({
  review,
  projectId,
  hasLeading,
  onOpenReport,
}: {
  review: ShipReviewLink;
  projectId: string | null;
  hasLeading: boolean;
  onOpenReport: () => void;
}) {
  const edgeClass = hasLeading ? "ml-auto -mr-1.5 max-sm:-mr-1" : "-ml-1.5 max-sm:-ml-1";
  if (review.kind === "message") {
    return (
      <UrlLink
        href={threadMessageUrl(projectId, review.threadId, review.seq)}
        data-testid="ship-jump-to-review"
        data-review-kind="message"
        title="Jump to the Captain’s review message"
        className={cn(
          TAP,
          surface.bannerHover,
          edgeClass,
          "inline-flex shrink-0 items-center gap-1 rounded px-2 py-1 text-xs font-medium text-muted-foreground no-underline transition-colors hover:text-foreground focus-visible:outline-1 max-sm:py-2",
        )}
      >
        <Icon name="MessageSquare" aria-hidden className="size-3.5 shrink-0" />
        <span>Jump to review</span>
      </UrlLink>
    );
  }
  const attachmentSuffix = review.attachments.length > 0 ? ` (${review.attachments.length})` : "";
  return (
    <CompactButton
      type="button"
      size="xs"
      variant="ghost"
      tone="muted"
      data-testid="ship-jump-to-review"
      data-review-kind="task-report"
      title={`View crew Final report on ${review.taskKey}`}
      className={cn(
        TAP,
        surface.bannerHover,
        edgeClass,
        "h-6 shrink-0 gap-1 px-2 text-xs font-medium hover:text-foreground",
      )}
      onClick={onOpenReport}
    >
      <Icon name="FileText" aria-hidden className="size-3.5!" />
      <span>{`Crew report${attachmentSuffix}`}</span>
    </CompactButton>
  );
}

export function ShipLinksCard({
  captainId,
  item,
  preview,
  liveLinks,
}: {
  captainId: string;
  item: Pick<AskItem, "messageSeq">;
  preview: ShipSummary | ShipPreview | null;
  liveLinks: ShipLinks | undefined;
}) {
  const { projectId } = useBbContext();
  const [reportOpen, setReportOpen] = useState(false);

  const { sourceControl, review } = resolveDisplayedShipLinks({
    captainId,
    item,
    preview,
    liveLinks,
  });

  if (sourceControl === null && review === null) return null;

  const isPr = preview !== null && preview.path !== "direct" && preview.pr !== null;

  return (
    <>
      <div
        className={cn(
          surface.edge,
          "flex min-w-0 items-center gap-2 overflow-hidden rounded-md bg-background px-2.5 py-1 text-xs max-sm:gap-1.5 max-sm:px-2 max-sm:py-0",
        )}
        data-testid="ship-links-card"
      >
        {sourceControl !== null ? (
          <SourceControlLinkItem sourceControl={sourceControl} isPr={isPr} />
        ) : null}

        {review !== null ? (
          <ReviewLinkItem
            review={review}
            projectId={projectId}
            hasLeading={sourceControl !== null}
            onOpenReport={() => setReportOpen(true)}
          />
        ) : null}
      </div>

      {reportOpen && review !== null && review.kind === "task-report" ? (
        <CrewReportDialog report={review} onClose={() => setReportOpen(false)} />
      ) : null}
    </>
  );
}

function CrewReportDialog({
  report,
  onClose,
}: {
  report: Extract<ShipReviewLink, { kind: "task-report" }>;
  onClose: () => void;
}) {
  const images = report.attachments.filter((att) => att.isImage);
  const files = report.attachments.filter((att) => !att.isImage);

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent
        className="flex max-h-[85vh] flex-col gap-0 overflow-hidden p-0 sm:max-w-[min(48rem,calc(100%-3rem))]"
        data-testid="captain-crew-report-dialog"
      >
        <DialogHeader className="shrink-0 gap-1 border-b border-border px-4 py-3 pr-10">
          <DialogTitle className="truncate text-sm font-medium">
            {report.taskKey} · Crew Final report
          </DialogTitle>
          <DialogDescription className="text-xs">Reported by {report.authorName}</DialogDescription>
        </DialogHeader>

        <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto bg-background p-4">
          <Markdown content={report.body} className="text-xs leading-relaxed text-foreground" />

          {images.length > 0 ? (
            <div className="flex flex-col gap-2" data-testid="crew-report-images">
              <span className="text-2xs font-medium text-muted-foreground">
                Screenshots ({images.length})
              </span>
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                {images.map((att) => (
                  <UrlLink
                    key={att.id}
                    href={att.url}
                    className={cn(
                      surface.edge,
                      surface.bannerHover,
                      "flex flex-col overflow-hidden rounded-md bg-popover no-underline transition-colors",
                    )}
                  >
                    <img
                      src={att.url}
                      alt={att.fileName}
                      loading="lazy"
                      className="max-h-56 w-full bg-muted/30 object-contain"
                    />
                    <span className="truncate px-2 py-1 font-mono text-2xs text-muted-foreground">
                      {att.fileName} · {formatBytes(att.sizeBytes)}
                    </span>
                  </UrlLink>
                ))}
              </div>
            </div>
          ) : null}

          {files.length > 0 ? (
            <div className="flex flex-col gap-1" data-testid="crew-report-files">
              <span className="text-2xs font-medium text-muted-foreground">
                Attachments ({files.length})
              </span>
              <ul className="m-0 flex list-none flex-col gap-1 p-0">
                {files.map((att) => (
                  <li key={att.id} className="min-w-0">
                    <UrlLink
                      href={att.url}
                      className={cn(
                        TAP,
                        surface.edge,
                        surface.bannerHover,
                        "flex min-w-0 items-center gap-2 rounded-md bg-popover px-2.5 py-1.5 text-xs text-foreground no-underline transition-colors",
                      )}
                    >
                      <Icon
                        name="File"
                        aria-hidden
                        className="size-3.5 shrink-0 text-muted-foreground"
                      />
                      <span className="min-w-0 flex-1 truncate font-mono">{att.fileName}</span>
                      <span className="shrink-0 font-mono text-2xs text-muted-foreground">
                        {formatBytes(att.sizeBytes)}
                      </span>
                    </UrlLink>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
        </div>

        <DialogFooter className="shrink-0 items-center justify-between border-t border-border px-4 py-2.5 sm:justify-between">
          <UrlLink
            href={report.taskHref}
            className={cn(
              TAP,
              "inline-flex items-center gap-1 text-xs text-muted-foreground underline-offset-2 hover:text-foreground hover:underline",
            )}
          >
            <Icon name="ArrowUpRight" aria-hidden className="size-3.5" />
            <span>Open {report.taskKey}</span>
          </UrlLink>
          <Button type="button" size="sm" variant="ghost" className={TAP} onClick={onClose}>
            Close
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
