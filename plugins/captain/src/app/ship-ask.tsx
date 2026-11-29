/**
 * Ship-ask review surface inside the Needs you banner, plus an in-bb diff
 * dialog backed by BB's host `experimental_Diff` renderer.
 *
 * Shows the ship path (PR or direct), verification verdict/rounds, CI check
 * state, commits, and changed files with +/- counts for the ask's exact
 * recorded head. Any cached snapshot renders immediately; live CI and
 * head-moved status refresh in the background without blocking Ship/Hold.
 */
import {
  experimental_Diff as HostDiff,
  UrlLink,
  experimental_useRpcQuery as useRpcQuery,
} from "@get-bb/plugin-sdk/app";
import { useMemo, useState } from "react";
import { surface } from "@bb-plugins/ui/surface";
import type { AskItem } from "../contract/queue.ts";
import { captainContract } from "../contract/rpc.ts";
import {
  HOLD_ANSWER,
  SHIP_ANSWER,
  type ShipChecks,
  type ShipFile,
  type ShipFilePatch,
  type ShipFileStatus,
  type ShipSummary,
} from "../contract/ship.ts";
import { Alert, AlertDescription } from "./components/ui/alert.tsx";
import { Badge, type BadgeProps } from "./components/ui/badge.tsx";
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

const TAP = "pointer-coarse:min-h-11 pointer-coarse:min-w-11";
const COMMITS_PREVIEW = 4;
const FILES_PREVIEW = 6;
const HORIZONTAL_SCROLL = "overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden";

const FILE_STATUS_META: Readonly<
  Record<ShipFileStatus, { letter: string; label: string; tone: string }>
> = {
  added: { letter: "A", label: "Added", tone: "text-success" },
  modified: { letter: "M", label: "Modified", tone: "text-warning-text" },
  deleted: { letter: "D", label: "Deleted", tone: "text-destructive" },
  renamed: { letter: "R", label: "Renamed", tone: "text-muted-foreground" },
  copied: { letter: "C", label: "Copied", tone: "text-muted-foreground" },
};

type DiffTarget = { kind: "all" } | { kind: "file"; path: string };

export function ShipAskBody({
  captainId,
  item,
  onAnswer,
  disabled,
}: {
  captainId: string;
  item: AskItem;
  /** Optional Ship / Don't ship callbacks exposed inside the diff dialog footer. */
  onAnswer?: (answer: typeof SHIP_ANSWER | typeof HOLD_ANSWER) => void;
  disabled?: boolean;
}) {
  const input = useMemo(() => ({ captainId, askId: item.id }), [captainId, item.id]);
  const review = useRpcQuery({
    contract: captainContract,
    method: "shipReview",
    input,
  });

  const [showAllCommits, setShowAllCommits] = useState(false);
  const [showAllFiles, setShowAllFiles] = useState(false);
  const [diffTarget, setDiffTarget] = useState<DiffTarget | null>(null);

  const summary: ShipSummary | null = review.data?.summary ?? item.ship ?? null;
  const loading = summary === null && review.data === undefined && review.error === null;
  const errorMessage =
    review.error?.message ?? review.data?.unavailableReason ?? summary?.unavailableReason ?? null;

  const head = summary?.head ?? item.head ?? null;
  const verdict = summary?.verdict ?? item.verdict ?? null;

  return (
    <div
      className="col-start-2 flex min-w-0 flex-col gap-2"
      data-testid="captain-ship-ask"
      data-ship-head={head ?? undefined}
    >
      {loading ? (
        <ShipSkeleton head={head} verdict={verdict} />
      ) : summary !== null ? (
        <>
          <ShipHeaderLine summary={summary} />
          <VerificationStrip summary={summary} onRetry={() => void review.refetch()} />
          {summary.headMoved !== null ? (
            <Alert variant="warning" role="none" className="px-2.5 py-1.5 text-xs">
              <Icon name="AlertTriangle" aria-hidden className="size-3.5 shrink-0" />
              <AlertDescription className="text-xs leading-snug">
                {summary.headMoved.source === "pr" ? "PR" : "Branch"} moved to{" "}
                <code className="font-mono">{shortSha(summary.headMoved.currentHead)}</code>
                {summary.files.length > 0
                  ? ` · showing reviewed ${shortSha(summary.head)} only`
                  : ` · reviewed ${shortSha(summary.head)} needs re-review`}
              </AlertDescription>
            </Alert>
          ) : null}
          {summary.note !== null ? (
            <p className="m-0 text-xs leading-snug text-muted-foreground">{summary.note}</p>
          ) : null}
          {summary.commits.length > 0 || summary.files.length > 0 ? (
            <div
              className={cn(
                surface.edge,
                "flex min-w-0 flex-col overflow-hidden rounded-md bg-background",
              )}
            >
              {summary.commits.length > 0 ? (
                <CommitsSection
                  commits={summary.commits}
                  truncated={summary.commitsTruncated}
                  expanded={showAllCommits}
                  onToggle={() => setShowAllCommits((value) => !value)}
                />
              ) : null}
              {summary.files.length > 0 ? (
                <FilesSection
                  files={summary.files}
                  truncated={summary.filesTruncated}
                  totalAdditions={summary.totalAdditions}
                  totalDeletions={summary.totalDeletions}
                  hasCommitsAbove={summary.commits.length > 0}
                  expanded={showAllFiles}
                  diffAvailable={summary.diffAvailable}
                  onToggleExpanded={() => setShowAllFiles((value) => !value)}
                  onOpenAll={() => setDiffTarget({ kind: "all" })}
                  onOpenFile={(path) => setDiffTarget({ kind: "file", path })}
                />
              ) : null}
            </div>
          ) : errorMessage !== null ? (
            <UnavailableRow
              message={errorMessage}
              detail={item.detail}
              onRetry={() => void review.refetch()}
            />
          ) : (
            <p className="m-0 text-xs leading-snug text-muted-foreground">
              No file changes between <code className="font-mono">{summary.targetBranch}</code> and{" "}
              <code className="font-mono">{shortSha(summary.head)}</code>.
            </p>
          )}
          {diffTarget !== null ? (
            <ShipDiffDialog
              captainId={captainId}
              askId={item.id}
              summary={summary}
              target={diffTarget}
              onSelectTarget={setDiffTarget}
              onClose={() => setDiffTarget(null)}
              onAnswer={onAnswer}
              disabled={disabled}
            />
          ) : null}
        </>
      ) : (
        <UnavailableRow
          message={errorMessage ?? "Ship review details unavailable"}
          detail={item.detail}
          onRetry={() => void review.refetch()}
        />
      )}
    </div>
  );
}

function ShipHeaderLine({ summary }: { summary: ShipSummary }) {
  const { path, pr, targetBranch, head } = summary;
  const isDirect = path === "direct";
  const showPr = !isDirect && pr !== null;
  return (
    <div
      className="flex min-w-0 flex-col gap-0.5 text-xs leading-snug"
      data-testid="ship-path-line"
    >
      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
        {showPr ? (
          <span className="inline-flex min-w-0 items-center gap-1.5 font-medium text-foreground">
            <Icon
              name="GitPullRequest"
              aria-hidden
              className="size-3.5 shrink-0 text-muted-foreground"
            />
            <span>
              Ships{" "}
              <UrlLink
                href={pr.url}
                className="font-mono tabular-nums underline-offset-2 hover:underline"
                title={`Open PR #${pr.number}: ${pr.title}`}
              >
                PR #{pr.number}
              </UrlLink>{" "}
              into <code className="font-mono">{targetBranch}</code>
            </span>
          </span>
        ) : isDirect ? (
          <span className="inline-flex min-w-0 items-center gap-1.5 font-medium text-foreground">
            <Icon
              name="GitBranch"
              aria-hidden
              className="size-3.5 shrink-0 text-muted-foreground"
            />
            <span>
              Ships directly to <code className="font-mono">{targetBranch}</code>, no PR
            </span>
          </span>
        ) : (
          <span className="inline-flex min-w-0 items-center gap-1.5 font-medium text-foreground">
            <Icon
              name="GitBranch"
              aria-hidden
              className="size-3.5 shrink-0 text-muted-foreground"
            />
            <span>
              Target <code className="font-mono">{targetBranch}</code>
            </span>
          </span>
        )}
        {showPr && pr.state === "draft" ? (
          <Badge variant="outline" size="sm">
            Draft
          </Badge>
        ) : null}
        <span className="inline-flex shrink-0 items-center gap-1 font-mono text-2xs text-muted-foreground">
          <span aria-hidden>·</span>
          <span title={head} data-testid="ship-head-sha">
            {shortSha(head)}
          </span>
        </span>
      </div>
      {showPr ? (
        <UrlLink
          href={pr.url}
          className="min-w-0 truncate pl-5 text-xs text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
          title={`Open PR #${pr.number}: ${pr.title}`}
        >
          {pr.title}
        </UrlLink>
      ) : null}
    </div>
  );
}

function VerificationStrip({ summary, onRetry }: { summary: ShipSummary; onRetry: () => void }) {
  const verdictBadge = formatVerdict(summary.verdict, summary.reviewRounds);
  const checkBadge = formatChecks(summary.checks);
  return (
    <div
      className="flex min-w-0 flex-wrap items-center gap-1.5"
      data-testid="ship-verification-strip"
    >
      {verdictBadge !== null ? (
        <Badge variant={verdictBadge.variant} size="sm" className="gap-1">
          <Icon name={verdictBadge.icon} aria-hidden className="size-3 shrink-0" />
          <span>{verdictBadge.label}</span>
        </Badge>
      ) : null}
      <Badge
        variant={checkBadge.variant}
        size="sm"
        className="gap-1"
        title={checkBadge.tooltip}
        data-testid="ship-checks-badge"
        data-check-status={summary.checks.status}
      >
        <Icon name={checkBadge.icon} aria-hidden className="size-3 shrink-0" />
        <span>{checkBadge.label}</span>
      </Badge>
      {summary.checks.status === "unavailable" ? (
        <CompactButton
          type="button"
          size="xs"
          variant="ghost"
          tone="muted"
          className={cn(TAP, surface.bannerHover, "h-5 px-1.5 text-2xs")}
          onClick={onRetry}
        >
          Retry
        </CompactButton>
      ) : null}
    </div>
  );
}

function formatVerdict(
  verdict: ShipSummary["verdict"],
  rounds: number | null,
): { variant: BadgeProps["variant"]; icon: string; label: string } | null {
  if (verdict === "passed") {
    const roundText = rounds === null ? null : `${rounds} ${rounds === 1 ? "round" : "rounds"}`;
    return {
      variant: "success",
      icon: "Check",
      label: roundText === null ? "Review passed" : `Review passed · ${roundText}`,
    };
  }
  if (verdict === "skipped") {
    return {
      variant: "warning",
      icon: "AlertTriangle",
      label: "Review skipped",
    };
  }
  return null;
}

function formatChecks(checks: ShipChecks): {
  variant: BadgeProps["variant"];
  icon: string;
  label: string;
  tooltip: string | undefined;
} {
  const details =
    checks.items.length === 0
      ? undefined
      : checks.items.map((item) => `${item.name}: ${item.state}`).join("\n");
  switch (checks.status) {
    case "passed":
      return {
        variant: "success",
        icon: "CircleCheck",
        label:
          checks.total > 0
            ? `${checks.total} ${checks.total === 1 ? "check" : "checks"} passed`
            : "Checks passed",
        tooltip: details,
      };
    case "pending":
      return {
        variant: "warning",
        icon: "Clock",
        label:
          checks.total > 0
            ? `${checks.pending}/${checks.total} ${checks.total === 1 ? "check" : "checks"} pending`
            : "Checks pending",
        tooltip: details,
      };
    case "failed": {
      const failedNames = checks.items
        .filter((item) => item.state === "failed")
        .map((item) => item.name);
      const suffix =
        failedNames.length === 1
          ? ` (${failedNames[0]})`
          : failedNames.length > 1
            ? ` (${failedNames.slice(0, 2).join(", ")}${failedNames.length > 2 ? "…" : ""})`
            : "";
      return {
        variant: "danger",
        icon: "AlertCircle",
        label: `${checks.failed} ${checks.failed === 1 ? "check" : "checks"} failed${suffix}`,
        tooltip: details,
      };
    }
    case "none":
      return {
        variant: "outline",
        icon: "Circle",
        label: "No CI checks",
        tooltip: undefined,
      };
    case "unavailable":
      return {
        variant: "outline",
        icon: "AlertTriangle",
        label: "Checks unavailable",
        tooltip: undefined,
      };
  }
}

function CommitsSection({
  commits,
  truncated,
  expanded,
  onToggle,
}: {
  commits: readonly ShipSummary["commits"][number][];
  truncated: boolean;
  expanded: boolean;
  onToggle: () => void;
}) {
  const shown = expanded ? commits : commits.slice(0, COMMITS_PREVIEW);
  const hiddenCount = commits.length - shown.length;
  return (
    <div className="flex min-w-0 flex-col px-2.5 py-1.5" data-testid="ship-commits">
      <div className="mb-1 flex items-center justify-between gap-2 text-2xs font-medium text-muted-foreground">
        <span>
          {commits.length}
          {truncated ? "+" : ""} {commits.length === 1 ? "commit" : "commits"}
        </span>
        {commits.length > COMMITS_PREVIEW ? (
          <CompactButton
            type="button"
            size="xs"
            variant="ghost"
            tone="muted"
            className={cn(TAP, surface.bannerHover, "h-5 px-1.5 text-2xs font-normal")}
            onClick={onToggle}
          >
            {expanded ? "Show fewer" : `Show all ${commits.length}`}
          </CompactButton>
        ) : null}
      </div>
      <ul className="m-0 flex list-none flex-col gap-0.5 p-0">
        {shown.map((commit) => (
          <li key={commit.sha} className="flex min-w-0 items-baseline gap-2 text-xs leading-snug">
            <span
              className="shrink-0 font-mono text-2xs text-muted-foreground tabular-nums"
              title={commit.sha}
            >
              {shortSha(commit.sha)}
            </span>
            <span className="min-w-0 flex-1 truncate text-foreground" title={commit.subject}>
              {commit.subject}
            </span>
          </li>
        ))}
      </ul>
      {!expanded && hiddenCount > 0 ? null : null}
    </div>
  );
}

function FilesSection({
  files,
  truncated,
  totalAdditions,
  totalDeletions,
  hasCommitsAbove,
  expanded,
  diffAvailable,
  onToggleExpanded,
  onOpenAll,
  onOpenFile,
}: {
  files: readonly ShipFile[];
  truncated: boolean;
  totalAdditions: number;
  totalDeletions: number;
  hasCommitsAbove: boolean;
  expanded: boolean;
  diffAvailable: boolean;
  onToggleExpanded: () => void;
  onOpenAll: () => void;
  onOpenFile: (path: string) => void;
}) {
  const shown = expanded ? files : files.slice(0, FILES_PREVIEW);
  return (
    <div
      className={cn(hasCommitsAbove && surface.divider, "flex min-w-0 flex-col")}
      data-testid="ship-files"
    >
      <div className="flex min-w-0 items-center justify-between gap-2 px-2.5 py-1.5">
        <div className="flex min-w-0 items-center gap-2 text-2xs tabular-nums">
          <span className="font-medium text-muted-foreground">
            {files.length}
            {truncated ? "+" : ""} {files.length === 1 ? "file" : "files"}
          </span>
          <span className="font-mono text-success">+{totalAdditions}</span>
          <span className="font-mono text-destructive">−{totalDeletions}</span>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {files.length > FILES_PREVIEW ? (
            <CompactButton
              type="button"
              size="xs"
              variant="ghost"
              tone="muted"
              className={cn(TAP, surface.bannerHover, "h-5 px-1.5 text-2xs font-normal")}
              onClick={onToggleExpanded}
            >
              {expanded ? "Show fewer" : `Show all ${files.length}`}
            </CompactButton>
          ) : null}
          {diffAvailable ? (
            <CompactButton
              type="button"
              size="xs"
              variant="outline"
              className={cn(TAP, surface.bannerHover, "h-5 gap-1 px-1.5 text-2xs")}
              onClick={onOpenAll}
            >
              <Icon name="FileDiff" aria-hidden className="size-3!" />
              <span>View diff</span>
            </CompactButton>
          ) : null}
        </div>
      </div>
      <ul
        aria-label="Changed files"
        className="m-0 flex max-h-44 list-none flex-col overflow-y-auto p-0"
      >
        {shown.map((file, index) => (
          <li key={file.path} className={cn("min-w-0", index > 0 && surface.divider)}>
            <FileRow
              file={file}
              diffAvailable={diffAvailable}
              onOpen={() => onOpenFile(file.path)}
            />
          </li>
        ))}
      </ul>
    </div>
  );
}

function FileRow({
  file,
  diffAvailable,
  onOpen,
}: {
  file: ShipFile;
  diffAvailable: boolean;
  onOpen: () => void;
}) {
  const status = FILE_STATUS_META[file.status];
  const { dir, name } = splitFilePath(file.path);
  const content = (
    <>
      <span
        className={cn("w-3 shrink-0 text-center font-mono text-2xs font-medium", status.tone)}
        title={status.label}
      >
        <span aria-hidden>{status.letter}</span>
        <span className="sr-only">{status.label}</span>
      </span>
      <span className="flex min-w-0 flex-1 items-baseline font-mono text-xs" title={file.path}>
        {dir !== "" ? (
          <span className="min-w-0 shrink truncate text-muted-foreground">{dir}</span>
        ) : null}
        <span
          className={cn(
            "max-w-full shrink-0 truncate text-foreground",
            file.status === "deleted" && "line-through",
          )}
        >
          {name}
        </span>
      </span>
      {file.binary ? (
        <span className="shrink-0 font-mono text-2xs text-muted-foreground">binary</span>
      ) : (
        <span className="flex shrink-0 items-center gap-1.5 font-mono text-2xs tabular-nums">
          <span className={file.additions === 0 ? "text-muted-foreground" : "text-success"}>
            +{file.additions}
          </span>
          <span className={file.deletions === 0 ? "text-muted-foreground" : "text-destructive"}>
            −{file.deletions}
          </span>
        </span>
      )}
      {diffAvailable ? (
        <Icon name="ChevronRight" aria-hidden className="size-3 shrink-0 text-muted-foreground" />
      ) : null}
    </>
  );

  if (!diffAvailable) {
    return <div className="flex min-w-0 items-center gap-2 px-2.5 py-1 text-xs">{content}</div>;
  }
  return (
    <button
      type="button"
      onClick={onOpen}
      aria-label={`Open diff for ${file.path}`}
      className={cn(
        TAP,
        surface.bannerHover,
        "flex w-full min-w-0 cursor-pointer items-center gap-2 px-2.5 py-1 text-start text-xs transition-colors focus-visible:outline-1",
      )}
    >
      {content}
    </button>
  );
}

function ShipSkeleton({ head, verdict }: { head: string | null; verdict: ShipSummary["verdict"] }) {
  return (
    <div
      className="flex min-w-0 flex-col gap-1.5"
      aria-busy="true"
      aria-label="Loading ship details"
    >
      <div className="flex items-center gap-2">
        <span className="h-4 w-48 animate-pulse rounded bg-muted" />
        {head !== null ? (
          <span className="font-mono text-2xs text-muted-foreground">{shortSha(head)}</span>
        ) : null}
        {verdict !== null ? (
          <Badge variant={verdict === "passed" ? "success" : "warning"} size="sm">
            Review {verdict}
          </Badge>
        ) : null}
      </div>
      <div className={cn(surface.edge, "flex flex-col gap-1.5 rounded-md bg-background p-2.5")}>
        <span className="h-3.5 w-3/4 animate-pulse rounded bg-muted" />
        <span className="h-3.5 w-2/3 animate-pulse rounded bg-muted" />
        <span className="h-3.5 w-1/2 animate-pulse rounded bg-muted" />
      </div>
    </div>
  );
}

function UnavailableRow({
  message,
  detail,
  onRetry,
}: {
  message: string;
  detail: string;
  onRetry: () => void;
}) {
  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      <div className="flex min-w-0 items-center gap-2 text-xs text-muted-foreground">
        <Icon name="AlertTriangle" aria-hidden className="size-3.5 shrink-0 text-warning-text" />
        <span className="min-w-0 flex-1 truncate" title={message}>
          Couldn’t load review diff · {message}
        </span>
        <CompactButton
          type="button"
          size="xs"
          variant="outline"
          className={cn(TAP, surface.bannerHover, "h-5 px-1.5 text-2xs")}
          onClick={onRetry}
        >
          Retry
        </CompactButton>
      </div>
      {detail.trim() !== "" ? (
        <p className="m-0 text-xs leading-snug text-muted-foreground">{detail}</p>
      ) : null}
    </div>
  );
}

function ShipDiffDialog({
  captainId,
  askId,
  summary,
  target,
  onSelectTarget,
  onClose,
  onAnswer,
  disabled,
}: {
  captainId: string;
  askId: string;
  summary: ShipSummary;
  target: DiffTarget;
  onSelectTarget: (next: DiffTarget) => void;
  onClose: () => void;
  onAnswer?: (answer: typeof SHIP_ANSWER | typeof HOLD_ANSWER) => void;
  disabled?: boolean;
}) {
  const path = target.kind === "file" ? target.path : null;
  const input = useMemo(() => ({ captainId, askId, path }), [captainId, askId, path]);
  const diff = useRpcQuery({
    contract: captainContract,
    method: "shipDiff",
    input,
  });

  const showPr = summary.path !== "direct" && summary.pr !== null;
  const heading = showPr
    ? `Ships PR #${summary.pr!.number} into ${summary.targetBranch} · ${summary.pr!.title}`
    : summary.path === "direct"
      ? `Ships directly to ${summary.targetBranch}, no PR`
      : `Target ${summary.targetBranch}`;

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent
        className="flex h-[min(85vh,52rem)] flex-col gap-0 overflow-hidden p-0 sm:max-w-[min(64rem,calc(100%-3rem))]"
        data-testid="captain-ship-diff-dialog"
      >
        <DialogHeader className="shrink-0 gap-1.5 border-b border-border px-4 py-3 pr-10">
          <DialogTitle className="truncate text-sm font-medium">{heading}</DialogTitle>
          <DialogDescription className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
            <span className="font-mono">
              {summary.targetBranch} ← {shortSha(summary.head)}
            </span>
            <span aria-hidden>·</span>
            <span className="tabular-nums">
              {summary.files.length} {summary.files.length === 1 ? "file" : "files"}
            </span>
            <span className="font-mono text-success">+{summary.totalAdditions}</span>
            <span className="font-mono text-destructive">−{summary.totalDeletions}</span>
          </DialogDescription>
          {summary.headMoved !== null ? (
            <Alert variant="warning" role="none" className="mt-1 px-2.5 py-1.5 text-xs">
              <Icon name="AlertTriangle" aria-hidden className="size-3.5 shrink-0" />
              <AlertDescription className="text-xs leading-snug">
                {summary.headMoved.source === "pr" ? "PR" : "Branch"} moved to{" "}
                <code className="font-mono">{shortSha(summary.headMoved.currentHead)}</code> — this
                diff shows only reviewed <code className="font-mono">{shortSha(summary.head)}</code>
                .
              </AlertDescription>
            </Alert>
          ) : null}
        </DialogHeader>

        {/* File switcher bar: All files + each changed file */}
        {summary.files.length > 1 ? (
          <div
            className={cn(
              HORIZONTAL_SCROLL,
              "flex shrink-0 items-center gap-1 border-b border-border bg-muted/30 px-4 py-1.5",
            )}
            role="tablist"
            aria-label="Diff files"
          >
            <CompactButton
              type="button"
              role="tab"
              size="xs"
              variant={target.kind === "all" ? "default" : "ghost"}
              tone={target.kind === "all" ? "default" : "muted"}
              aria-selected={target.kind === "all"}
              className={cn(TAP, "shrink-0")}
              onClick={() => onSelectTarget({ kind: "all" })}
            >
              All files ({summary.files.length})
            </CompactButton>
            {summary.files.map((file) => {
              const active = target.kind === "file" && target.path === file.path;
              const { name } = splitFilePath(file.path);
              return (
                <CompactButton
                  key={file.path}
                  type="button"
                  role="tab"
                  size="xs"
                  variant={active ? "default" : "ghost"}
                  tone={active ? "default" : "muted"}
                  aria-selected={active}
                  title={file.path}
                  className={cn(TAP, "max-w-52 shrink-0 font-mono")}
                  onClick={() => onSelectTarget({ kind: "file", path: file.path })}
                >
                  <span className="truncate">{name}</span>
                </CompactButton>
              );
            })}
          </div>
        ) : null}

        <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto bg-background p-4">
          {diff.error !== null ? (
            <Alert variant="destructive" role="alert">
              <AlertDescription className="flex items-center justify-between gap-2">
                <span>{diff.error.message}</span>
                <Button
                  size="sm"
                  variant="outline"
                  className={TAP}
                  onClick={() => void diff.refetch()}
                >
                  Retry
                </Button>
              </AlertDescription>
            </Alert>
          ) : diff.data === undefined ? (
            <div className="flex flex-col gap-2" aria-busy="true" aria-label="Loading diff">
              <div className="h-6 w-64 animate-pulse rounded bg-muted" />
              <div className="h-48 w-full animate-pulse rounded-md bg-muted" />
            </div>
          ) : diff.data.unavailableReason !== null && diff.data.files.length === 0 ? (
            <Alert variant="destructive" role="alert">
              <AlertDescription>{diff.data.unavailableReason}</AlertDescription>
            </Alert>
          ) : (
            <>
              {diff.data.truncated ? (
                <Alert role="none" className="px-3 py-2 text-xs">
                  <AlertDescription className="text-xs">
                    Large diff: some files were skipped from the combined view. Pick a file tab
                    above to load its patch.
                  </AlertDescription>
                </Alert>
              ) : null}
              {diff.data.files.map((file) => (
                <DiffFileCard
                  key={file.path}
                  file={file}
                  onOpenSingle={() => onSelectTarget({ kind: "file", path: file.path })}
                />
              ))}
            </>
          )}
        </div>

        <DialogFooter className="shrink-0 items-center justify-between border-t border-border px-4 py-2.5 sm:justify-between">
          <div className="flex items-center gap-2">
            {showPr && summary.pr !== null ? (
              <UrlLink
                href={summary.pr.url}
                className="inline-flex items-center gap-1 text-xs text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
              >
                <Icon name="ExternalLink" aria-hidden className="size-3.5" />
                <span>Open PR #{summary.pr.number}</span>
              </UrlLink>
            ) : null}
          </div>
          <div className="flex items-center gap-2">
            {onAnswer && !disabled ? (
              <>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className={TAP}
                  onClick={() => {
                    onAnswer(HOLD_ANSWER);
                    onClose();
                  }}
                >
                  Don’t ship
                </Button>
                <Button
                  type="button"
                  size="sm"
                  className={TAP}
                  onClick={() => {
                    onAnswer(SHIP_ANSWER);
                    onClose();
                  }}
                >
                  <Icon
                    name="GitMerge"
                    aria-hidden
                    data-icon="inline-start"
                    className="size-3.5!"
                  />
                  {SHIP_ANSWER}
                </Button>
              </>
            ) : null}
            <Button type="button" size="sm" variant="ghost" className={TAP} onClick={onClose}>
              Close
            </Button>
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function DiffFileCard({ file, onOpenSingle }: { file: ShipFilePatch; onOpenSingle: () => void }) {
  const status = FILE_STATUS_META[file.status];
  return (
    <section
      className={cn(surface.edge, "flex min-w-0 flex-col overflow-hidden rounded-md bg-popover")}
      aria-label={`Diff of ${file.path}`}
    >
      <header className="flex min-w-0 items-center justify-between gap-2 border-b border-border bg-muted/40 px-3 py-1.5 text-xs">
        <div className="flex min-w-0 items-center gap-2 font-mono">
          <span className={cn("font-medium", status.tone)} title={status.label}>
            {status.letter}
          </span>
          <span className="min-w-0 truncate text-foreground" title={file.path}>
            {file.previousPath !== null ? `${file.previousPath} → ${file.path}` : file.path}
          </span>
        </div>
        <div className="flex shrink-0 items-center gap-2 font-mono text-2xs tabular-nums">
          {file.binary ? (
            <span className="text-muted-foreground">binary</span>
          ) : (
            <>
              <span className="text-success">+{file.additions}</span>
              <span className="text-destructive">−{file.deletions}</span>
            </>
          )}
        </div>
      </header>
      {file.binary ? (
        <p className="m-0 px-3 py-2 text-xs text-muted-foreground">
          Binary file: no text diff available.
        </p>
      ) : file.patch !== null && file.patch.trim() !== "" ? (
        <div className="min-w-0 overflow-x-auto bg-background text-xs">
          <HostDiff patch={file.patch} path={file.path} view="unified" overflow="scroll" />
        </div>
      ) : file.unavailableReason !== null ? (
        <div className="flex items-center justify-between gap-2 px-3 py-2 text-xs text-muted-foreground">
          <span>{file.unavailableReason}</span>
          {file.truncated ? (
            <CompactButton
              type="button"
              size="xs"
              variant="outline"
              className={TAP}
              onClick={onOpenSingle}
            >
              Load file diff
            </CompactButton>
          ) : null}
        </div>
      ) : (
        <p className="m-0 px-3 py-2 text-xs text-muted-foreground">
          No line changes (mode or rename only).
        </p>
      )}
    </section>
  );
}

function shortSha(sha: string): string {
  return sha.slice(0, 7);
}

function splitFilePath(path: string): { dir: string; name: string } {
  const index = path.lastIndexOf("/");
  if (index <= 0) return { dir: "", name: path };
  return { dir: path.slice(0, index + 1), name: path.slice(index + 1) };
}
