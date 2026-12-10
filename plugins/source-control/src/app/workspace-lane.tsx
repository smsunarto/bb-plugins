/**
 * The workspace drawn the way GitButler desktop draws a stack lane: branch
 * cards with a coloured status square, commits strung on a vertical line whose
 * colour and dot shape say where each commit lives, and file rows ending in a
 * change-kind glyph. Ported from `plugins/gitbutler/src/app/workspace-lane.tsx`.
 */
import { experimental_Icon as Icon } from "@get-bb/plugin-sdk/app";
import { memo, useCallback, useMemo, useState, type ReactNode } from "react";
import {
  describeProblem,
  type Branch,
  type BranchStatus,
  type Commit,
  type FileChange,
  type ForgeValue,
  type PatchSource,
  type PullRequest,
  type Stack,
  type VcsAction,
} from "../core/change.ts";
import type { ChangeKey } from "../core/ids.ts";
import { BranchActions, type Dispatch, type Outcome } from "./branch-actions.tsx";
import { MergeButton, repoOfKey, useChangeMerge } from "./merge.tsx";
import { useOpenReview } from "./open-review.ts";
import { PullRequestLink } from "./open-pull-request.tsx";
import {
  CreatePullRequestButton,
  CreatePullRequestStatus,
  useCreatePullRequest,
} from "./publish.tsx";
import {
  FileDiffCard,
  FileRows,
  FileRowsSkeleton,
  PatchesProblem,
  UncommittedDiff,
  usePatches,
} from "./file-cards.tsx";
import { absoluteTime, cx, plural, shortAge } from "./format.ts";
import { Badge, badgeVariants, type BadgeProps } from "@bb-plugins/ui/badge";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@bb-plugins/ui/collapsible";
import { cn } from "@bb-plugins/ui/utils";
import { COARSE_TARGET_CLASS, Hint, MERGED_BADGE, RelativeAge, SectionLabel } from "./ui.tsx";
import { Button } from "@bb-plugins/ui/button";
import { EmptyState } from "@bb-plugins/ui/empty-state";
import { Separator } from "@bb-plugins/ui/separator";

export const CARD =
  "min-w-0 overflow-hidden rounded-lg border border-border-hairline bg-surface-recessed";
// Inside a card: a divider and a muted label, as GitButler heads a sub-list.
const CARD_LABEL =
  "m-0 flex items-center gap-1 border-t border-border-hairline px-3 py-2 text-[11px] leading-4 font-medium text-muted-foreground";

/*
 * GitButler's commit states, in the theme's palette. Text colour, not
 * background, so a solid segment (`bg-current`) and a dashed one (a
 * `currentColor` gradient) read the same class.
 */
export type Tone = "local" | "remote" | "upstream" | "integrated" | "conflicted";

export const TONE: Readonly<Record<Tone, string>> = {
  local: "text-(--tertiary-foreground)",
  remote: "text-(--info)",
  upstream: "text-warning",
  integrated: "text-(--pr-merged)",
  conflicted: "text-destructive",
};

/**
 * One row per push status. Every commit on a branch takes the branch's tone,
 * since the status is the branch's, not each commit's.
 */
export const BRANCH_LOOK: Readonly<
  Record<BranchStatus, { tone: Tone; icon: string; label: string; diamond: boolean }>
> = {
  unpushed: { tone: "local", icon: "GitBranch", label: "Unpushed", diamond: false },
  pushed: { tone: "remote", icon: "GitBranch", label: "Pushed", diamond: true },
  ahead: { tone: "remote", icon: "ArrowUp", label: "Ahead", diamond: false },
  behind: { tone: "remote", icon: "ArrowDown", label: "Behind", diamond: false },
  diverged: { tone: "remote", icon: "ArrowUpDown", label: "Diverged", diamond: false },
  integrated: { tone: "integrated", icon: "GitMerge", label: "Integrated", diamond: false },
  conflicted: { tone: "conflicted", icon: "AlertTriangle", label: "Conflicted", diamond: false },
  empty: { tone: "local", icon: "GitBranch", label: "Empty", diamond: false },
  unknown: { tone: "local", icon: "GitBranch", label: "", diamond: false },
};

type Segment = "solid" | "dashed";

const DASHED = "bg-[linear-gradient(to_bottom,currentColor_50%,transparent_50%)] bg-size-[2px_4px]";

/**
 * The commit graph cell: a 2px line broken by the commit's dot. Its centre is
 * the axis every branch square and connector in the lane sits on, 20px in from
 * the card's inner edge.
 */
export function Rail({
  tone,
  diamond,
  bottom = "solid",
}: {
  tone: Tone;
  diamond: boolean;
  bottom?: Segment;
}) {
  return (
    <span className={cx("flex w-10 shrink-0 flex-col items-center gap-1", TONE[tone])} aria-hidden>
      <span className="w-0.5 flex-1 bg-current" />
      <span
        className={cx(
          "size-2.5 shrink-0 bg-current",
          diamond ? "scale-[0.86] rotate-45 rounded-xs" : "rounded-full",
        )}
      />
      <span className={cx("w-0.5 flex-1", bottom === "dashed" ? DASHED : "bg-current")} />
    </span>
  );
}

/** Where a commit row sits, and so the key that opens it. */
type Where = "local" | "upstream";

export function commitKey(where: Where, commitId: string): string {
  return `${where}:${commitId}`;
}

/** Opens the review beside the thread at this commit's file, for a branch that is a Change. */
function ReviewJump({
  threadId,
  changeKey,
  commitId,
  path,
}: {
  threadId: string;
  changeKey: ChangeKey;
  commitId: string;
  path: string;
}) {
  const openReview = useOpenReview(threadId);
  return (
    <div className="flex justify-end border-t border-border-hairline px-3 py-1">
      <Button
        size="xs"
        variant="ghost"
        tone="muted"
        className={COARSE_TARGET_CLASS}
        data-testid="sc-review-jump"
        onClick={() => openReview({ key: changeKey, tab: "commits", commit: commitId, path })}
      >
        Open in Review
      </Button>
    </div>
  );
}

/** A commit's changed files, under its row, read when the row opens. */
function CommitFiles({
  threadId,
  commitId,
  reviewKey,
}: {
  threadId: string;
  commitId: string;
  /** The branch's Change, when it has one: its open file links to the review page. */
  reviewKey: ChangeKey | null;
}) {
  const source = useMemo<PatchSource>(() => ({ kind: "commit", commitId }), [commitId]);
  const read = usePatches(threadId, source);
  const [expanded, setExpanded] = useState<string | null>(null);
  const toggle = useCallback(
    (path: string) => setExpanded((current) => (current === path ? null : path)),
    [],
  );
  const answer = read.data;
  const files = answer?.ok ? answer.value.files : undefined;
  const changes = useMemo<FileChange[]>(
    () => (files ?? []).map((file) => ({ path: file.path, kind: file.kind })),
    [files],
  );
  if (answer === undefined) {
    if (read.error)
      return <PatchesProblem text={read.error.message} onRetry={() => void read.refetch()} />;
    return <FileRowsSkeleton label="Loading changes…" />;
  }
  if (!answer.ok)
    return (
      <PatchesProblem text={describeProblem(answer.problem)} onRetry={() => void read.refetch()} />
    );
  if (changes.length === 0)
    return (
      <EmptyState
        className="mx-3 my-2"
        messageClassName="m-0"
        message="This commit records no file contents. Merges and empty commits look like this."
      />
    );
  const open = expanded === null ? undefined : files?.find((file) => file.path === expanded);
  return (
    <FileRows
      changes={changes}
      expanded={expanded}
      onToggle={toggle}
      diff={
        open ? (
          <>
            {reviewKey ? (
              <ReviewJump
                threadId={threadId}
                changeKey={reviewKey}
                commitId={commitId}
                path={open.path}
              />
            ) : null}
            <FileDiffCard file={open} />
          </>
        ) : null
      }
    />
  );
}

/** One commit. Memoized on its row object; opening it redraws only it and the one it closes. */
const CommitRow = memo(function CommitRow({
  threadId,
  commit,
  where,
  tone,
  diamond,
  bottom,
  last,
  open,
  onToggle,
  reviewKey,
}: {
  threadId: string;
  reviewKey: ChangeKey | null;
  commit: Commit;
  where: Where;
  tone: Tone;
  diamond: boolean;
  bottom: Segment;
  last: boolean;
  open: boolean;
  onToggle: (key: string) => void;
}) {
  const title = commit.subject;
  const railTone = commit.conflicted ? "conflicted" : tone;
  return (
    <li className="min-w-0">
      <button
        type="button"
        className={cx(
          // The card clips outside the row, so the focus outline is drawn inside it.
          "group relative flex w-full min-w-0 cursor-pointer items-stretch text-start text-[13px] leading-5 max-md:pointer-coarse:min-h-11 hover:bg-surface-raised focus-visible:-outline-offset-2 aria-expanded:bg-surface-raised",
          commit.conflicted && "bg-destructive/10",
        )}
        onClick={() => onToggle(commitKey(where, commit.id))}
        aria-expanded={open}
        title={title || "No commit message"}
      >
        {/* GitButler's marker for the open commit, on the card's edge. */}
        {open ? (
          <span
            className="absolute inset-y-2 left-0 w-[3px] rounded-r-full bg-(--info)"
            aria-hidden
          />
        ) : null}
        <Rail tone={railTone} diamond={diamond} bottom={bottom} />
        {/* The rule stops at the rail, so the graph line never breaks. */}
        <span
          className={cx(
            "flex min-w-0 flex-1 items-center gap-2 py-2 pe-3",
            !last && !open && "border-b border-border-hairline",
          )}
        >
          {commit.conflicted ? (
            <Icon
              name="AlertTriangle"
              className="size-3.5 shrink-0 text-destructive"
              aria-label="Conflicted"
            />
          ) : null}
          <span
            className={cx(
              "min-w-0 flex-1 truncate font-medium text-foreground",
              commit.conflicted && "text-destructive",
              !title && "font-normal text-muted-foreground italic",
            )}
          >
            {title || "No commit message"}
          </span>
          {commit.createdAt ? (
            <time
              dateTime={commit.createdAt}
              title={absoluteTime(commit.createdAt)}
              // Out of the row's name, which would otherwise change every minute.
              aria-hidden
              className="shrink-0 text-[11px] text-muted-foreground tabular-nums"
            >
              <RelativeAge every={30_000} render={(now) => shortAge(commit.createdAt!, now)} />
            </time>
          ) : null}
          <Icon
            name="ChevronDown"
            className="size-3 shrink-0 -rotate-90 text-muted-foreground transition-transform duration-150 group-aria-expanded:rotate-0 motion-reduce:transition-none"
            aria-hidden
          />
        </span>
      </button>
      {open ? (
        <OpenCommit
          threadId={threadId}
          reviewKey={reviewKey}
          commitId={commit.id}
          tone={railTone}
          bottom={bottom}
          last={last}
        />
      ) : null}
    </li>
  );
});

/** Under an open commit row: its files, with the rail running on behind them. */
function OpenCommit({
  threadId,
  reviewKey,
  commitId,
  tone,
  bottom,
  last,
}: {
  threadId: string;
  reviewKey: ChangeKey | null;
  commitId: string;
  tone: Tone;
  bottom: Segment;
  last: boolean;
}) {
  return (
    <>
      <div className="relative px-3 pt-1 pb-3">
        {/* The rail runs on behind the files, so the graph reads unbroken. */}
        <span
          className={cx(
            "absolute inset-y-0 left-[19px] w-0.5",
            TONE[tone],
            bottom === "dashed" ? DASHED : "bg-current",
          )}
          aria-hidden
        />
        <div className="relative min-w-0 overflow-hidden rounded-md border border-border-hairline bg-background">
          <CommitFiles threadId={threadId} commitId={commitId} reviewKey={reviewKey} />
        </div>
      </div>
      {last ? null : <Separator className="ms-10 w-auto" />}
    </>
  );
}

/**
 * GitButler's `ChangedFilesPanel`: a bordered card whose header folds it,
 * with the count. A file row opens its uncommitted diff in place.
 */
function ChangesCard({
  threadId,
  title,
  changes,
  more = 0,
  conflicted = 0,
  defaultOpen,
  attention = false,
  testId,
  footer,
}: {
  threadId: string;
  title: string;
  changes: readonly FileChange[];
  more?: number;
  conflicted?: number;
  defaultOpen: boolean;
  attention?: boolean;
  testId?: string;
  /** Below the files, shown folded or not: the card's own action. */
  footer?: ReactNode;
}) {
  const [userOpen, setUserOpen] = useState<boolean | null>(null);
  const [expanded, setExpanded] = useState<string | null>(null);
  const toggle = useCallback(
    (path: string) => setExpanded((current) => (current === path ? null : path)),
    [],
  );
  const count = changes.length + more;
  const empty = count === 0;
  const open = userOpen ?? defaultOpen;
  return (
    <Collapsible asChild open={open && !empty} onOpenChange={setUserOpen} disabled={empty}>
      <section className={CARD} aria-label={title} data-testid={testId}>
        <header
          className={cx(
            "flex min-h-10 min-w-0 flex-wrap items-center gap-x-2 gap-y-1 px-3 py-2",
            attention && !empty && "bg-warning/12",
          )}
        >
          <CollapsibleTrigger className="flex min-h-6 min-w-0 flex-[1_1_11rem] cursor-pointer max-md:pointer-coarse:min-h-11 items-center gap-2 rounded-sm text-start focus-visible:-outline-offset-2 disabled:cursor-default">
            <Icon
              name="ChevronDown"
              className={cx(
                "size-3 shrink-0 text-muted-foreground transition-transform motion-reduce:transition-none",
                !open && "-rotate-90",
                empty && "invisible",
              )}
              aria-hidden
            />
            <span className="truncate text-[13px] leading-5 font-semibold text-foreground">
              {empty ? `No ${title.toLowerCase()}` : title}
            </span>
            {empty ? null : <Badge variant="count">{count}</Badge>}
          </CollapsibleTrigger>
          {conflicted > 0 ? (
            <span className="shrink-0 text-[11px] leading-4 text-destructive">
              {plural(conflicted, "file")} with conflict markers
            </span>
          ) : null}
        </header>
        <CollapsibleContent className="border-t border-border-hairline">
          <FileRows
            changes={changes}
            more={more}
            expanded={expanded}
            onToggle={toggle}
            diff={expanded ? <UncommittedDiff threadId={threadId} path={expanded} /> : null}
          />
        </CollapsibleContent>
        {footer}
      </section>
    </Collapsible>
  );
}

// Open while it fits at a glance; a busy worktree would bury the stacks.
const OPEN_UP_TO = 8;

/** Uncommitted files no stack holds. */
export const UncommittedCard = memo(function UncommittedCard({
  threadId,
  changes,
  more,
  conflicted,
  commit,
}: {
  threadId: string;
  changes: readonly FileChange[];
  more: number;
  conflicted: number;
  /** Commit, where the reader may write. */
  commit?: ReactNode;
}) {
  const count = changes.length + more;
  return (
    <ChangesCard
      footer={commit}
      threadId={threadId}
      title="Uncommitted changes"
      changes={changes}
      more={more}
      conflicted={conflicted}
      defaultOpen={count > 0 && count <= OPEN_UP_TO}
      attention
      testId="sc-uncommitted"
    />
  );
});

const PR_LOOK = {
  open: { label: "Open", variant: "success" },
  draft: { label: "Draft", variant: "secondary" },
  merged: { label: "Merged", variant: "outline", className: MERGED_BADGE },
  closed: { label: "Closed", variant: "danger" },
} as const satisfies Record<
  string,
  { label: string; variant: NonNullable<BadgeProps["variant"]>; className?: string }
>;

/** The pull request's checks overall, from the forge facet. */
function ChecksChip({ checks }: { checks: NonNullable<ForgeValue>["checks"] }) {
  if (checks.failed > 0) return <Badge variant="danger">{checks.failed} Failing</Badge>;
  if (checks.pending > 0)
    return (
      <Badge variant="warning">
        <span className="size-1.5 rounded-full bg-current" aria-hidden />
        {checks.pending} Running
      </Badge>
    );
  if (checks.passed > 0)
    return (
      <Badge variant="success">
        <Icon name="Check" className="size-3" aria-hidden />
        Passed
      </Badge>
    );
  return null;
}

/** A branch's review: its state and checks from the forge for the thread's own branch. */
function ReviewChips({
  threadId,
  branch,
  forge,
}: {
  threadId: string;
  branch: Branch;
  forge: ForgeValue | undefined;
}) {
  if (forge) {
    const look = PR_LOOK[forge.state === "open" && forge.isDraft ? "draft" : forge.state];
    return (
      <>
        <Hint label={`Open PR #${forge.number}`}>
          {/* The link takes no ref: the tooltip anchors on this span. */}
          <span className="inline-flex shrink-0">
            <PullRequestLink
              threadId={threadId}
              href={forge.url}
              className={cn(
                badgeVariants({ variant: look.variant }),
                "className" in look && look.className,
                "no-underline hover:opacity-90",
              )}
            >
              #{forge.number} {look.label}
            </PullRequestLink>
          </span>
        </Hint>
        {forge.state === "open" ? <ChecksChip checks={forge.checks} /> : null}
      </>
    );
  }
  if (branch.reviewId) return <Badge variant="outline">{branch.reviewId}</Badge>;
  return null;
}

/** A card's header: status square and name, then chips. */
function CardHeader({
  icon,
  tone,
  name,
  trailing,
}: {
  icon: string;
  tone: Tone;
  name: string;
  trailing: ReactNode;
}) {
  return (
    <header className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 px-3 py-2">
      <div className="flex min-w-0 flex-[1_1_8rem] items-center gap-2">
        {/* The square's centre sits on the commit rail's axis below it. */}
        <span
          className={cx(
            "flex size-4 shrink-0 items-center justify-center rounded-sm bg-current",
            TONE[tone],
          )}
          aria-hidden
        >
          <Icon name={icon} className="size-3 text-background" />
        </span>
        <h3
          className="m-0 min-w-0 truncate text-[13px] leading-5 font-semibold text-foreground"
          title={name}
        >
          {name}
        </h3>
      </div>
      <div className="ms-auto flex shrink-0 flex-wrap items-center justify-end gap-1">
        {trailing}
      </div>
    </header>
  );
}

/** Branch actions paired with Create PR so its status row sits below ActionRow without splitting it. */
function BranchActionsWithCreatePr({
  threadId,
  branch,
  head,
  ...props
}: {
  threadId: string;
  branch: Branch;
  head: string;
  targetHead: string | null;
  landable: boolean;
  above: number;
  pushBlocked: boolean;
  behind: number;
  native: boolean;
  outcome: Outcome | undefined;
  running: VcsAction["kind"] | null;
  busy: boolean;
  dispatch: Dispatch;
}) {
  const publish = useCreatePullRequest(threadId, branch.name, head);
  const prAction = useMemo(
    () => <CreatePullRequestButton branch={branch.name} busy={props.busy} state={publish} />,
    [branch.name, props.busy, publish],
  );
  const prStatus = useMemo(() => <CreatePullRequestStatus state={publish} />, [publish]);
  return <BranchActions branch={branch} {...props} prAction={prAction} prStatus={prStatus} />;
}

/** Merge for the thread's own open pull request, by the Change the tab shows. */
const TabMerge = memo(function TabMerge({
  changeKey,
  forge,
}: {
  changeKey: ChangeKey;
  forge: PullRequest;
}) {
  const submit = useChangeMerge();
  const target = useMemo(
    () => ({
      changeKey,
      repo: repoOfKey(changeKey),
      number: forge.number,
      title: forge.title,
      head: forge.headRefOid,
      base: forge.baseRef,
    }),
    [changeKey, forge.number, forge.title, forge.headRefOid, forge.baseRef],
  );
  return <MergeButton submit={submit} className={COARSE_TARGET_CLASS} target={target} />;
});

function BranchCardActions({
  threadId,
  reviewKey,
  branch,
  forge,
  readOnly,
  pushOnly = false,
  ...props
}: {
  threadId: string;
  reviewKey: ChangeKey | null;
  branch: Branch;
  forge: ForgeValue | undefined;
  readOnly: boolean;
  /** Lower branch in a plain-git stack: only Push / Force push are offered. */
  pushOnly?: boolean;
  targetHead: string | null;
  landable: boolean;
  above: number;
  pushBlocked: boolean;
  behind: number;
  native: boolean;
  outcome: Outcome | undefined;
  running: VcsAction["kind"] | null;
  busy: boolean;
  dispatch: Dispatch;
}) {
  const prAction = useMemo(
    () =>
      !pushOnly && reviewKey && forge?.state === "open" && !forge.isDraft ? (
        <TabMerge changeKey={reviewKey} forge={forge} />
      ) : null,
    [pushOnly, reviewKey, forge],
  );
  if (readOnly) return null;
  if (!pushOnly && forge === null && branch.head !== null && branch.commits.length > 0) {
    return (
      <BranchActionsWithCreatePr
        threadId={threadId}
        branch={branch}
        head={branch.head}
        {...props}
      />
    );
  }
  return <BranchActions branch={branch} prAction={prAction} pushOnly={pushOnly} {...props} />;
}

const BranchCard = memo(function BranchCard({
  threadId,
  reviewKey,
  branch,
  forge,
  last,
  landable,
  pushOnly,
  above,
  pushBlocked,
  behind,
  targetHead,
  native,
  outcome,
  running,
  busy,
  dispatch,
  readOnly,
  expanded,
  onToggleCommit,
}: {
  threadId: string;
  /** The branch's Change, for the jump from a commit's file to the review page. */
  reviewKey: ChangeKey | null;
  branch: Branch;
  /** The pull request for this branch, from the thread's forge facet or cached stack forges. */
  forge: ForgeValue | undefined;
  /** The bottom branch of its stack: its last segment runs on to the base. */
  last: boolean;
  /** Whether Land is offered on this branch card. */
  landable: boolean;
  /** Lower branch in a plain-git stack: only Push / Force push are offered. */
  pushOnly: boolean;
  /** Branches stacked above this one, which a delete moves down onto the base. */
  above: number;
  pushBlocked: boolean;
  behind: number;
  targetHead: string | null;
  native: boolean;
  outcome: Outcome | undefined;
  running: VcsAction["kind"] | null;
  busy: boolean;
  dispatch: Dispatch;
  /** No write buttons: the workspace is read as something it is not. */
  readOnly: boolean;
  /** The open commit's key, when it is one of this card's. */
  expanded: string | null;
  onToggleCommit: (key: string) => void;
}) {
  const look = BRANCH_LOOK[branch.status];
  const upstream = branch.upstreamCommits;
  const showStatusBadge = Boolean(look.label) && (!forge || branch.status === "conflicted");
  return (
    <article className={CARD} aria-label={`Branch ${branch.name}`} data-testid="sc-branch">
      <CardHeader
        icon={look.icon}
        tone={look.tone}
        name={branch.name}
        trailing={
          <>
            {showStatusBadge ? (
              <Badge variant={branch.status === "conflicted" ? "destructive" : "outline"}>
                {look.label}
              </Badge>
            ) : null}
            <ReviewChips threadId={threadId} branch={branch} forge={forge} />
          </>
        }
      />
      <BranchCardActions
        threadId={threadId}
        reviewKey={reviewKey}
        branch={branch}
        forge={forge}
        readOnly={readOnly}
        pushOnly={pushOnly}
        targetHead={targetHead}
        landable={landable}
        above={above}
        pushBlocked={pushBlocked}
        behind={behind}
        native={native}
        outcome={outcome}
        running={running}
        busy={busy}
        dispatch={dispatch}
      />
      {/* The label carries the meaning; the amber rail repeats it. */}
      {upstream.length > 0 ? (
        <>
          <p className={cx(CARD_LABEL, "text-warning")}>
            Upstream, not in this branch <Badge variant="count">{upstream.length}</Badge>
          </p>
          <ul className="m-0 list-none p-0">
            {upstream.map((commit, index) => (
              <CommitRow
                key={`upstream-${commit.id}`}
                threadId={threadId}
                reviewKey={reviewKey}
                commit={commit}
                where="upstream"
                tone="upstream"
                diamond={false}
                bottom="solid"
                last={index === upstream.length - 1}
                open={expanded === commitKey("upstream", commit.id)}
                onToggle={onToggleCommit}
              />
            ))}
          </ul>
        </>
      ) : null}
      {branch.commits.length === 0 && upstream.length === 0 ? (
        <p className="m-0 border-t border-border-hairline px-3 py-3 text-xs leading-4 text-muted-foreground">
          No commits yet. Commit on this branch and they appear here.
        </p>
      ) : null}
      {upstream.length > 0 && branch.commits.length > 0 ? (
        <p className={CARD_LABEL}>
          In this branch <Badge variant="count">{branch.commits.length}</Badge>
        </p>
      ) : null}
      {branch.commits.length > 0 ? (
        <ul className="m-0 list-none border-t border-border-hairline p-0">
          {branch.commits.map((commit, index) => {
            const end = index === branch.commits.length - 1;
            return (
              <CommitRow
                key={commit.id}
                threadId={threadId}
                reviewKey={reviewKey}
                commit={commit}
                where="local"
                tone={look.tone}
                diamond={look.diamond}
                bottom={last && end ? "dashed" : "solid"}
                last={end && branch.moreCommits === 0}
                open={expanded === commitKey("local", commit.id)}
                onToggle={onToggleCommit}
              />
            );
          })}
        </ul>
      ) : null}
      {branch.moreCommits > 0 ? (
        <p className="m-0 border-t border-border-hairline ps-10 pe-3 py-2 text-xs leading-4 text-muted-foreground">
          {plural(branch.moreCommits, "older commit")} not shown
        </p>
      ) : null}
    </article>
  );
});

/** GitButler's link between stacked branch cards, on the rail's axis. */
export function Connector({ tone }: { tone: Tone }) {
  return <span className={cx("ms-5 block h-3 w-0.5 bg-current", TONE[tone])} aria-hidden />;
}

function holds(branch: Branch, key: string | null): boolean {
  if (key === null) return false;
  return (
    branch.commits.some((commit) => commitKey("local", commit.id) === key) ||
    branch.upstreamCommits.some((commit) => commitKey("upstream", commit.id) === key)
  );
}

/** Whether any branch in `stack` owns the expanded commit key. */
export function stackHolds(stack: Stack, key: string | null): boolean {
  if (key === null) return false;
  return stack.branches.some((branch) => holds(branch, key));
}

/** One stack: its label, the files assigned to it, and its branches, top first. */
export const StackLane = memo(function StackLane({
  threadId,
  keyOf,
  stack,
  threadBranch,
  checkedOut,
  forge,
  stackForges,
  behind,
  targetHead,
  native,
  outcomes,
  running,
  busy,
  dispatch,
  readOnly,
  expanded,
  onToggleCommit,
}: {
  threadId: string;
  /** Each branch's Change, or null when it has none to review. Stable across renders. */
  keyOf: (branch: Branch) => ChangeKey | null;
  stack: Stack;
  /** The thread's own branch name, whose card shows the pull request. */
  threadBranch: string | null;
  /** The checked-out branch in a plain-git worktree; null in a GitButler workspace. */
  checkedOut?: string | null;
  forge: ForgeValue | undefined;
  /** Cached pull requests for other branches in the stack, from the server store only. */
  stackForges?: Readonly<Record<string, PullRequest>>;
  behind: number;
  targetHead: string | null;
  native: boolean;
  outcomes: ReadonlyMap<string, Outcome>;
  running: ReadonlyMap<string, VcsAction["kind"]>;
  busy: boolean;
  dispatch: Dispatch;
  readOnly: boolean;
  expanded: string | null;
  onToggleCommit: (key: string) => void;
}) {
  const { branches } = stack;
  return (
    <section className="flex min-w-0 flex-col gap-2" aria-label={`Stack ${stack.key}`}>
      <SectionLabel>Stack · {plural(branches.length, "branch", "branches")}</SectionLabel>
      {/* GitButler shows a stack's assigned changes above its branches. */}
      {stack.assigned.length > 0 ? (
        <ChangesCard
          threadId={threadId}
          title="Assigned changes"
          changes={stack.assigned}
          defaultOpen
        />
      ) : null}
      <div className="flex min-w-0 flex-col">
        {branches.map((branch, index) => {
          const last = index === branches.length - 1;
          const isLowerNative = native && checkedOut != null && branch.name !== checkedOut;
          const cardForge = branch.name === threadBranch ? forge : stackForges?.[branch.name];
          // Plain git pushes a single branch ref; GitButler takes the branches below along.
          const pushBlocked = native
            ? branch.commits.some((commit) => commit.conflicted)
            : branches
                .slice(index)
                .some((entry) => entry.commits.some((commit) => commit.conflicted));
          const landable = last && (!native || branches.length === 1);
          return (
            <div key={branch.name} className="contents">
              <BranchCard
                threadId={threadId}
                reviewKey={keyOf(branch)}
                branch={branch}
                forge={cardForge}
                last={last}
                landable={landable}
                pushOnly={isLowerNative}
                above={index}
                pushBlocked={pushBlocked}
                behind={behind}
                targetHead={targetHead}
                native={native}
                outcome={outcomes.get(branch.name)}
                running={running.get(branch.name) ?? null}
                busy={busy}
                dispatch={dispatch}
                readOnly={readOnly}
                expanded={holds(branch, expanded) ? expanded : null}
                onToggleCommit={onToggleCommit}
              />
              {last ? null : <Connector tone={BRANCH_LOOK[branch.status].tone} />}
            </div>
          );
        })}
      </div>
    </section>
  );
});
