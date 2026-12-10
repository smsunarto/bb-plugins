/**
 * The thread's Source Control tab (board B): this thread's Change with the
 * target's new commits and Pull, the uncommitted files, and each stack's
 * branch cards. Painted from the last snapshot at once, then from the keyed
 * read. Loading reserves the ready layout; offline keeps the last read with
 * what is wrong; a failed first read says what broke.
 */
import {
  experimental_Icon as Icon,
  experimental_useRpcKeyedQuery as useRpcKeyedQuery,
  experimental_useRpcMutation as useRpcMutation,
  experimental_useTabVisible as useTabVisible,
  useBbNavigate,
} from "@get-bb/plugin-sdk/app";
import { memo, useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import {
  describeProblem,
  forgeIsBehind,
  readAgo,
  tabView,
  changeKeyForBranch,
  uncommittedCount,
  type Branch,
  type CheckoutChange,
  type Facet,
  type ForgeValue,
  type Problem,
  type TabView,
  type ThreadChange,
  type WorkspaceValue,
} from "../core/change.ts";
import { sourceControlContract } from "../contract/rpc.ts";
import {
  PullButton,
  PullStatus,
  UNCOMMITTED,
  WORKSPACE,
  useVcsActions,
} from "./branch-actions.tsx";
import { FindingsCard } from "./findings-card.tsx";
import { OpenReviewButton } from "./open-review-button.tsx";
import { HostGate, NO_CHECKOUT, offlineReason } from "./host-gate.ts";
import { cx, plural, shortRef } from "./format.ts";
import { readSnapshot, writeSnapshot } from "./snapshot.ts";
import { BotIcon } from "./page/ask-panel.tsx";
import { Alert, AlertDescription } from "@bb-plugins/ui/alert";
import { Badge } from "@bb-plugins/ui/badge";
import { Button, CompactButton } from "@bb-plugins/ui/button";
import { Card, CardContent } from "@bb-plugins/ui/card";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@bb-plugins/ui/dialog";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
} from "@bb-plugins/ui/empty";
import { EmptyState } from "@bb-plugins/ui/empty-state";
import { FieldError } from "@bb-plugins/ui/field";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@bb-plugins/ui/dropdown-menu";
import { Skeleton } from "@bb-plugins/ui/skeleton";
import {
  COARSE_ICON_TARGET_CLASS,
  COARSE_TARGET_CLASS,
  HEADER_ACTION_CLASS,
  INLINE_HIT_CLASS,
  OpenOnGitHub,
  Pending,
  RelativeAge,
  SourceControlTooltips,
} from "./ui.tsx";
import { CommitControl } from "./commit.tsx";
import { BaseCard } from "./base-card.tsx";
import { HistoryCard } from "./history.tsx";
import { OtherMachinesCard } from "./other-machines.tsx";
import { CARD, StackLane, UncommittedCard, stackHolds } from "./workspace-lane.tsx";
import { attentionChips, summarize } from "../core/status.ts";
import { Chips, usePullRequestActions } from "./status.tsx";
import { SurfaceActive, useSurfaceActive } from "./surface-active.ts";

export function ChangesTab({ threadId }: { threadId: string }) {
  const visible = useTabVisible();
  const keys = useMemo(() => [threadId], [threadId]);
  const query = useRpcKeyedQuery({
    contract: sourceControlContract,
    method: "changeForThread",
    keys,
    enabled: visible,
  });
  const live = query.data?.[threadId];
  const snapshot = useMemo(() => readSnapshot(threadId), [threadId]);
  useEffect(() => {
    if (live) writeSnapshot(threadId, live);
  }, [threadId, live]);
  // A row from the read wins; a pending one is no better than the snapshot.
  const row = live && live.state !== "pending" ? live : (snapshot ?? live);
  // Keyed by thread: writes, questions, and open commits belong to one
  // thread, so a late answer for A never lands in B's cards.
  const fromRead = live !== undefined && live.state !== "pending";
  const readError = row === undefined && query.error ? query.error.message : null;
  const { refetch } = query;
  const onRefetch = useCallback(() => void refetch(), [refetch]);
  // A hidden tab stays mounted on its snapshot; only an active one ticks and polls.
  const active = useSurfaceActive(visible);
  return (
    <SourceControlTooltips>
      <SurfaceActive.Provider value={active}>
        <ChangesView
          key={threadId}
          threadId={threadId}
          row={row}
          live={fromRead}
          readError={readError}
          refetching={query.isFetching}
          onRefetch={onRefetch}
        />
      </SurfaceActive.Provider>
    </SourceControlTooltips>
  );
}

type Vcs = ReturnType<typeof useVcsActions>;

/**
 * The read state: the local facet's own age, never "now" for an old read.
 * A live, healthy read shows none: the server publishes only changes, so the
 * age of an unchanged read is the age of its last change.
 */
function readStateNode(view: TabView, reading: boolean, live: boolean): ReactNode {
  if (view.kind === "loading" || reading) return "Reading…";
  if (view.kind !== "ready" || (live && !view.stale)) return null;
  const { readAt } = view;
  return <RelativeAge every={30_000} render={(now) => readAgo(readAt, now)} />;
}

/** The one host gate (plan §3): every host-bound control and write reads it. */
function hostGateOf(
  checkout: Extract<ThreadChange, { state: "checkout" }> | null,
  view: ReturnType<typeof tabView>,
): string | null {
  if (!checkout) return NO_CHECKOUT;
  if (view.kind === "ready" && view.stale?.kind === "host-offline")
    return offlineReason(checkout.placement.hostName);
  return null;
}

function ActionErrorBanner({ error, onDismiss }: { error: string | null; onDismiss: () => void }) {
  if (!error) return null;
  return (
    <div className="shrink-0 border-b border-border-hairline px-3 @md:px-4 py-2">
      <Alert variant="destructive" className="flex min-w-0 items-start gap-2">
        <AlertDescription className="min-w-0 flex-1">{error}</AlertDescription>
        <CompactButton
          variant="ghost"
          size="icon-xs"
          tone="muted"
          className={COARSE_ICON_TARGET_CLASS}
          aria-label="Dismiss"
          onClick={onDismiss}
        >
          <Icon name="X" className="size-3" aria-hidden />
        </CompactButton>
      </Alert>
    </div>
  );
}

function ReadFailedBody({
  message,
  refetching,
  onRefetch,
}: {
  message: string;
  refetching: boolean;
  onRefetch: () => void;
}) {
  return (
    <Empty size="sm" data-testid="sc-failed" role="alert">
      <EmptyHeader>
        <EmptyTitle className="flex items-center gap-2">
          <span className="size-2 shrink-0 rounded-full bg-destructive" aria-hidden />
          Couldn't read this checkout
        </EmptyTitle>
        <EmptyDescription>{message}</EmptyDescription>
      </EmptyHeader>
      <EmptyContent className="flex-row flex-wrap justify-center">
        <CompactButton
          size="sm"
          variant="outline"
          className={COARSE_TARGET_CLASS}
          onClick={onRefetch}
          disabled={refetching}
        >
          {refetching ? "Trying…" : "Try again"}
        </CompactButton>
      </EmptyContent>
    </Empty>
  );
}

function ChangesBody({
  threadId,
  view,
  checkout,
  vcs,
  readState,
  readError,
  refetching,
  onRefetch,
  onRetry,
  retrying,
  onReadAs,
  switching,
}: {
  threadId: string;
  view: TabView;
  checkout: CheckoutChange | null;
  vcs: Vcs;
  readState: ReactNode;
  readError: string | null;
  refetching: boolean;
  onRefetch: () => void;
  onRetry: () => void;
  retrying: boolean;
  onReadAs: (mode: "auto" | "git") => void;
  switching: boolean;
}) {
  if (view.kind === "loading") {
    return readError ? (
      <ReadFailedBody message={readError} refetching={refetching} onRefetch={onRefetch} />
    ) : (
      <LoadingBody />
    );
  }
  if (view.kind === "none") {
    return (
      <EmptyState
        className="mx-3 my-8 max-md:mx-4 @md:mx-4"
        messageClassName="m-0"
        message={view.reason}
      />
    );
  }
  if (view.kind === "failed") {
    return (
      <FailedBody
        threadId={threadId}
        problem={view.problem}
        onRetry={onRetry}
        retrying={retrying}
        onReadAsGit={() => onReadAs("git")}
        switching={switching}
      />
    );
  }
  if (!checkout) return null;
  return (
    <>
      {view.stale ? (
        <StaleBanner
          problem={view.stale}
          onRetry={onRetry}
          retrying={retrying}
          onReadAsGit={() => onReadAs("git")}
          switching={switching}
        />
      ) : null}
      {checkout.readAsGit ? (
        <ReadAsGitNote onRestore={() => onReadAs("auto")} switching={switching} />
      ) : null}
      <ReadyBody threadId={threadId} row={checkout} view={view} vcs={vcs} readState={readState} />
    </>
  );
}

const ChangesView = memo(function ChangesView({
  threadId,
  row,
  live,
  readError,
  refetching,
  onRefetch,
}: {
  threadId: string;
  row: ThreadChange | undefined;
  /** From the server's read now, not the last snapshot. */
  live: boolean;
  readError: string | null;
  refetching: boolean;
  onRefetch: () => void;
}) {
  const refresh = useRpcMutation({ contract: sourceControlContract, method: "refreshThread" });
  const readAs = useRpcMutation({ contract: sourceControlContract, method: "setReadAs" });
  const [actionError, setActionError] = useState<string | null>(null);
  const onRetry = () => {
    setActionError(null);
    void refresh.mutate({ threadId, reprobe: true }).catch((error: unknown) => {
      setActionError(error instanceof Error ? error.message : "Couldn't refresh this checkout.");
    });
  };
  const onReadAs = (mode: "auto" | "git") => {
    setActionError(null);
    void readAs.mutate({ threadId, readAs: mode }).catch((error: unknown) => {
      setActionError(error instanceof Error ? error.message : "Couldn't change checkout reader.");
    });
  };
  const view = tabView(row);
  const checkout = row?.state === "checkout" ? row : null;
  const gate = hostGateOf(checkout, view);
  const vcs = useVcsActions(threadId, gate);
  const workspace = view.kind === "ready" ? view.workspace : null;
  const readState = readStateNode(view, refresh.isPending, live);

  return (
    <HostGate value={gate}>
      <div
        data-bb-plugin="source-control"
        data-testid="sc-changes"
        className="@container flex h-full min-h-0 min-w-0 flex-col text-foreground"
      >
        {workspace ? (
          <PullStatus
            outcome={vcs.outcomes.get(WORKSPACE)}
            targetHead={workspace.target?.head ?? null}
            native={workspace.provider === "git"}
            running={vcs.running.has(WORKSPACE)}
            busy={vcs.busy}
            dispatch={vcs.dispatch}
          />
        ) : null}
        <ActionErrorBanner error={actionError} onDismiss={() => setActionError(null)} />
        <div className="min-h-0 flex-1 overflow-x-hidden overflow-y-auto overscroll-contain [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
          <ChangesBody
            threadId={threadId}
            view={view}
            checkout={checkout}
            vcs={vcs}
            readState={readState}
            readError={readError}
            refetching={refetching}
            onRefetch={onRefetch}
            onRetry={onRetry}
            retrying={refresh.isPending}
            onReadAs={onReadAs}
            switching={readAs.isPending}
          />
        </div>
      </div>
    </HostGate>
  );
});

/** This thread, the uncommitted files, and every stack. */
function ReadyBody({
  threadId,
  row,
  view,
  vcs,
  readState,
}: {
  threadId: string;
  row: CheckoutChange;
  view: Extract<TabView, { kind: "ready" }>;
  vcs: Vcs;
  readState: ReactNode;
}) {
  const [expanded, setExpanded] = useState<string | null>(null);
  const toggleCommit = useCallback(
    (key: string) => setExpanded((current) => (current === key ? null : key)),
    [],
  );
  const { workspace } = view;
  const native = workspace.provider === "git";
  const hostId = row.placement.hostId;
  // The thread's own branch is the row's Change; the others are keyed as the nav keys them.
  const keyOf = useCallback(
    (branch: Branch) =>
      branch.name === row.branch ? row.key : changeKeyForBranch(hostId, workspace, branch),
    [row.branch, row.key, hostId, workspace],
  );
  const branches = useMemo(() => commitBranches(workspace), [workspace]);
  const uncommittedOutcome = vcs.outcomes.get(UNCOMMITTED);
  const commitControl = useMemo(
    () =>
      row.readAsGit ? null : (
        <CommitControl
          changes={workspace.uncommitted}
          more={workspace.moreUncommitted}
          branches={branches}
          preferred={row.branch}
          targetHead={workspace.target?.head ?? null}
          outcome={uncommittedOutcome}
          running={vcs.running}
          busy={vcs.busy}
          dispatch={vcs.dispatch}
        />
      ),
    [
      row.readAsGit,
      row.branch,
      workspace.uncommitted,
      workspace.moreUncommitted,
      workspace.target?.head,
      branches,
      uncommittedOutcome,
      vcs.running,
      vcs.busy,
      vcs.dispatch,
    ],
  );
  const baseTarget = useMemo(
    () => (workspace.target?.base ? { ...workspace.target, base: workspace.target.base } : null),
    [workspace.target],
  );
  return (
    <>
      <div className="flex min-w-0 flex-col gap-4 p-3 pb-[max(1rem,var(--bb-panel-bottom-inset,env(safe-area-inset-bottom,0px)))] max-md:p-4 max-md:pb-[max(1rem,var(--bb-panel-bottom-inset,env(safe-area-inset-bottom,0px)))] @md:px-4 @md:pt-4">
        <ThisThread
          threadId={threadId}
          row={row}
          branchName={row.branch}
          branch={view.branch}
          workspace={workspace}
          forge={row.forge}
          vcs={vcs}
          readState={readState}
          offline={view.stale?.kind === "host-offline"}
        />
        <UncommittedCard
          threadId={threadId}
          changes={workspace.uncommitted}
          more={workspace.moreUncommitted}
          conflicted={workspace.conflicted.length}
          commit={commitControl}
        />
        {workspace.stacks.map((stack) => (
          <StackLane
            key={stack.key}
            threadId={threadId}
            keyOf={keyOf}
            stack={stack}
            threadBranch={row.branch}
            checkedOut={workspace.checkedOut}
            forge={row.forge.read?.value}
            stackForges={row.stackForges}
            behind={workspace.target?.behind ?? 0}
            targetHead={workspace.target?.head ?? null}
            native={native}
            outcomes={vcs.outcomes}
            running={vcs.running}
            busy={vcs.busy}
            dispatch={vcs.dispatch}
            readOnly={row.readAsGit}
            expanded={stackHolds(stack, expanded) ? expanded : null}
            onToggleCommit={toggleCommit}
          />
        ))}
        {workspace.stacks.length === 0 ? (
          <EmptyState
            messageClassName="m-0"
            message={
              native
                ? "This checkout has a detached HEAD, so there is no branch to show."
                : "No branches are applied in this GitButler workspace."
            }
          />
        ) : null}
        {baseTarget ? <BaseCard threadId={threadId} target={baseTarget} className={CARD} /> : null}
        {workspace.github ? (
          <OtherMachinesCard
            threadId={threadId}
            hostId={row.placement.hostId}
            repo={`${workspace.github.repo.owner}/${workspace.github.repo.name}`}
            changeKey={row.key}
            className={CARD}
          />
        ) : null}
        {native ? null : <HistoryCard threadId={threadId} path={workspace.path} className={CARD} />}
      </div>
    </>
  );
}

/** Where a commit may go: any applied branch in GitButler, the checked-out one in plain git. */
function commitBranches(workspace: WorkspaceValue): Branch[] {
  const all = workspace.stacks.flatMap((stack) => stack.branches);
  return workspace.provider === "git"
    ? all.filter((branch) => branch.name === workspace.checkedOut)
    : all;
}

function LoadingBody() {
  return (
    <div
      data-testid="sc-loading"
      aria-busy="true"
      aria-label="Reading this checkout"
      className="flex flex-col gap-4 p-3 max-md:p-4 @md:p-4"
    >
      <div className="flex flex-col gap-2">
        <div className="flex items-center gap-2">
          <Skeleton className="h-6 w-16 rounded-full" />
          <Skeleton className="h-5 w-58 max-w-full" />
          <span
            className="ms-auto shrink-0 text-xs leading-5 text-muted-foreground"
            data-testid="sc-read-state"
          >
            Reading…
          </span>
        </div>
        <Skeleton className="h-3 w-50 max-w-full" />
      </div>
      <Skeleton className="h-10 w-full rounded-lg" />
      <Card size="xs">
        <CardContent className="flex flex-col gap-3">
          <Skeleton className="h-3 w-30" />
          <div className="flex items-center gap-2">
            <Skeleton className="size-4" />
            <Skeleton className="h-3 w-52 max-w-full" />
          </div>
          <div className="flex items-center gap-2">
            <Skeleton className="size-4" />
            <Skeleton className="h-3 w-42 max-w-full" />
          </div>
        </CardContent>
      </Card>
    </div>
  );
}

function StaleBanner({
  problem,
  onRetry,
  retrying,
  onReadAsGit,
  switching,
}: {
  problem: Problem;
  onRetry(): void;
  retrying: boolean;
  onReadAsGit(): void;
  switching: boolean;
}) {
  const noBut = problem.kind === "tool-missing" && problem.tool === "but";
  return (
    <output
      data-testid="sc-stale"
      className="flex flex-wrap items-center gap-x-2 gap-y-1 border-b border-border-hairline bg-surface-recessed px-3 max-md:px-4 @md:px-4 py-2"
    >
      <span className="size-1.5 shrink-0 rounded-full bg-warning" aria-hidden />
      <span className="min-w-0 grow basis-40 text-xs leading-4 text-muted-foreground">
        {describeProblem(problem)} This is what bb last read.
      </span>
      <CompactButton
        size="sm"
        variant="ghost"
        className={COARSE_TARGET_CLASS}
        onClick={onRetry}
        disabled={retrying}
      >
        {retrying ? "Trying…" : "Try again"}
      </CompactButton>
      {noBut ? (
        <CompactButton
          size="sm"
          variant="ghost"
          className={COARSE_TARGET_CLASS}
          onClick={onReadAsGit}
          disabled={switching}
        >
          Read as plain git
        </CompactButton>
      ) : null}
    </output>
  );
}

function ReadAsGitNote({ onRestore, switching }: { onRestore(): void; switching: boolean }) {
  return (
    <div
      data-testid="sc-read-as-git"
      className="flex flex-wrap items-center gap-x-2 gap-y-1 border-b border-border-hairline px-3 max-md:px-4 @md:px-4 py-2"
    >
      <span className="min-w-0 grow basis-40 text-xs leading-4 text-muted-foreground">
        This GitButler workspace is read as plain git.
      </span>
      <CompactButton
        size="sm"
        variant="ghost"
        className={COARSE_TARGET_CLASS}
        onClick={onRestore}
        disabled={switching}
      >
        Read as GitButler
      </CompactButton>
    </div>
  );
}

/** "Ask agent to fix" (board C): a thread on the checkout's host to install the missing tool. */
function AskToFix({ threadId }: { threadId: string }) {
  const navigate = useBbNavigate();
  const mutation = useRpcMutation({ contract: sourceControlContract, method: "askToFix" });
  const [error, setError] = useState<string | null>(null);
  const onClick = async () => {
    setError(null);
    try {
      const result = await mutation.mutate({ threadId });
      if (result.ok) navigate.toThread(result.threadId);
      else setError(result.message);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Couldn't start the agent.");
    }
  };
  return (
    <>
      <CompactButton
        size="sm"
        variant="default"
        data-testid="sc-ask-to-fix"
        className={cx(
          "bg-(--primary) text-primary-foreground enabled:hover:bg-(--primary) enabled:hover:opacity-90",
          COARSE_TARGET_CLASS,
        )}
        onClick={() => void onClick()}
        disabled={mutation.isPending}
      >
        {mutation.isPending ? <Pending pending /> : <BotIcon size={13} />}
        Ask agent to fix
      </CompactButton>
      {error ? <FieldError className="basis-full">{error}</FieldError> : null}
    </>
  );
}

function FailedBody({
  threadId,
  problem,
  onRetry,
  retrying,
  onReadAsGit,
  switching,
}: {
  threadId: string;
  problem: Problem;
  onRetry(): void;
  retrying: boolean;
  onReadAsGit(): void;
  switching: boolean;
}) {
  const detail = "detail" in problem ? problem.detail : null;
  const noBut = problem.kind === "tool-missing" && problem.tool === "but";
  // A first read that ran long is not an error: the host is connected and bb reads again.
  const slow = problem.kind === "host-slow";
  return (
    <Empty
      size="sm"
      data-testid="sc-failed"
      data-slow={slow || undefined}
      role={slow ? "status" : "alert"}
    >
      <EmptyHeader>
        <EmptyTitle className="flex items-center gap-2">
          <span
            className={cx("size-2 shrink-0 rounded-full", slow ? "bg-warning" : "bg-destructive")}
            aria-hidden
          />
          {slow ? "Still reading this checkout" : "Couldn't read this checkout"}
        </EmptyTitle>
        <EmptyDescription>
          {describeProblem(problem)}
          {slow ? " bb will read it again." : null}
        </EmptyDescription>
        {detail ? (
          <EmptyDescription className="font-mono break-words">{detail}</EmptyDescription>
        ) : null}
      </EmptyHeader>
      <EmptyContent className="flex-row flex-wrap justify-center">
        {problem.kind === "tool-missing" ? <AskToFix threadId={threadId} /> : null}
        <CompactButton
          size="sm"
          variant="outline"
          className={COARSE_TARGET_CLASS}
          onClick={onRetry}
          disabled={retrying}
        >
          {retrying ? "Trying…" : "Try again"}
        </CompactButton>
        {noBut ? (
          <CompactButton
            size="sm"
            variant="outline"
            className={COARSE_TARGET_CLASS}
            onClick={onReadAsGit}
            disabled={switching}
          >
            Read as plain git
          </CompactButton>
        ) : null}
      </EmptyContent>
    </Empty>
  );
}

const PR_LABEL = { open: "Open", closed: "Closed", merged: "Merged" } as const;

/** The pull request's state; "No GitHub" names the forge, never the push state, which the branch pill shows. */
function chipLabel(forge: ForgeValue | undefined, onGitHub: boolean): string {
  if (!onGitHub) return "No GitHub";
  if (forge === undefined) return "Unknown";
  if (forge === null) return "No PR";
  return forge.isDraft && forge.state === "open" ? "Draft" : PR_LABEL[forge.state];
}

/** The pull request chip's pill shape, as a Badge and as the menu's Button. */
const CHIP = "h-6 gap-1 rounded-full px-2 [&_svg]:size-3";

type PullRequestActions = ReturnType<typeof usePullRequestActions>;

/**
 * The pull request's state; for an open one, a menu with Mark ready for
 * review or Convert to draft, and Close (which confirms before closing).
 */
function PullRequestChip({
  forge,
  onGitHub,
  draft,
}: {
  forge: ForgeValue | undefined;
  onGitHub: boolean;
  draft: PullRequestActions;
}) {
  const [confirmClose, setConfirmClose] = useState(false);
  const label = chipLabel(forge, onGitHub);
  if (!draft.toggle || !forge)
    return (
      <Badge variant="secondary" data-testid="sc-pr-chip" className={CHIP}>
        {label}
      </Badge>
    );
  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            variant="secondary"
            size="sm"
            data-testid="sc-pr-chip"
            className={cx(CHIP, "relative shrink-0 whitespace-nowrap", INLINE_HIT_CLASS)}
          >
            {label}
            <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden className="shrink-0">
              <path
                d="M3 4.5L6 7.5L9 4.5"
                fill="none"
                stroke="var(--tertiary-foreground)"
                strokeWidth="1.5"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent>
          <DropdownMenuItem
            data-testid="sc-draft-toggle"
            disabled={draft.pending}
            onSelect={() => draft.toggle?.()}
          >
            {forge.isDraft ? "Mark ready for review" : "Convert to draft"}
          </DropdownMenuItem>
          <DropdownMenuItem
            variant="destructive"
            data-testid="sc-close-pr"
            disabled={draft.pending}
            onSelect={() => setConfirmClose(true)}
          >
            Close pull request
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      <Dialog
        open={confirmClose}
        onOpenChange={(next) => {
          if (!next) setConfirmClose(false);
        }}
      >
        <DialogContent hideCloseButton data-testid="sc-close-pr-dialog">
          <DialogHeader>
            <DialogTitle>Close pull request</DialogTitle>
            <DialogDescription>
              Close #{forge.number}: {forge.title}? Its branch stays on GitHub, and you can reopen
              it later.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <CompactButton
              size="sm"
              variant="outline"
              className={COARSE_TARGET_CLASS}
              onClick={() => setConfirmClose(false)}
            >
              Cancel
            </CompactButton>
            <CompactButton
              size="sm"
              variant="destructive"
              className={COARSE_TARGET_CLASS}
              data-testid="sc-close-pr-confirm"
              disabled={draft.pending}
              onClick={() => {
                setConfirmClose(false);
                draft.close?.();
              }}
            >
              Close pull request
            </CompactButton>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}

/**
 * What the rest of the tab cannot say: a GitHub read error, a pull request
 * still loading or behind the local head, or a pushed branch ahead/behind its
 * remote. Null when the chips and branch card already say it all.
 */
function headerNote(
  forge: Facet<ForgeValue>,
  onGitHub: boolean,
  branch: Branch | null,
): string | null {
  const pr = forge.read?.value;
  const notes: string[] = [];
  if (forge.problem) notes.push(describeProblem(forge.problem));
  else if (pr === undefined && onGitHub) notes.push("Reading the pull request…");
  else if (pr && branch && forgeIsBehind(branch, pr)) notes.push("GitHub has an older head.");
  if (branch?.remote && (branch.ahead > 0 || branch.behind > 0))
    notes.push(
      [
        branch.ahead > 0 ? `${branch.ahead} to push` : null,
        branch.behind > 0 ? `${branch.behind} to pull` : null,
      ]
        .filter(Boolean)
        .join(" · "),
    );
  return notes.length > 0 ? notes.join(" ") : null;
}

/** Under the title: the branch (when the title is the pull request's), counts, size, and read state. */
function LocalLine({
  name,
  pr,
  branch,
  uncommitted,
  readState,
}: {
  name: string | null;
  pr: ForgeValue | undefined;
  branch: Branch | null;
  uncommitted: number;
  readState: ReactNode;
}) {
  return (
    <span
      className="flex min-w-0 flex-wrap items-center gap-x-2 text-xs leading-4"
      data-testid="sc-local-line"
    >
      {/* With no pull request the title is the branch: the line does not repeat it. */}
      {!name ? (
        <>
          <span className="text-muted-foreground">This thread has no branch of its own here</span>
          <span className="whitespace-nowrap text-muted-foreground">
            {headerCounts(pr, branch)}
          </span>
        </>
      ) : pr ? (
        <span className="flex min-w-0 items-center gap-x-1.5">
          <span className="min-w-0 truncate font-mono text-muted-foreground" title={name}>
            {name}
          </span>
          <span className="shrink-0 whitespace-nowrap text-muted-foreground">
            · {headerCounts(pr, branch)}
          </span>
        </span>
      ) : (
        <span className="whitespace-nowrap text-muted-foreground">{headerCounts(pr, branch)}</span>
      )}
      {pr ? (
        <>
          <span className="font-mono text-success-foreground">+{pr.additions}</span>
          <span className="font-mono text-destructive-text">−{pr.deletions}</span>
        </>
      ) : null}
      {!pr && uncommitted > 0 ? (
        <span className="whitespace-nowrap text-muted-foreground">{uncommitted} uncommitted</span>
      ) : null}
      {readState ? (
        <span className="shrink-0 text-muted-foreground" data-testid="sc-read-state">
          {readState}
        </span>
      ) : null}
    </span>
  );
}

function headerCounts(pr: ForgeValue | undefined, branch: Branch | null): string {
  const commits = pr ? pr.commits : branch ? branch.commits.length + branch.moreCommits : 0;
  return [pr ? `#${pr.number}` : null, plural(commits, "commit")].filter(Boolean).join(" · ");
}

/** Target behind count and Pull action, placed beside the thread's branch. */
function TargetPull({
  target,
  readOnly,
  vcs,
}: {
  target: WorkspaceValue["target"];
  readOnly: boolean;
  vcs: Vcs;
}) {
  if (!target) return null;
  return (
    <>
      {target.behind > 0 ? (
        <span className="min-w-0 truncate text-xs leading-5 text-warning" data-testid="sc-behind">
          {shortRef(target.ref)} has {plural(target.behind, "new commit")}
        </span>
      ) : null}
      {readOnly ? null : (
        <PullButton
          behind={target.behind}
          targetHead={target.head}
          running={vcs.running.has(WORKSPACE)}
          busy={vcs.busy}
          dispatch={vcs.dispatch}
        />
      )}
    </>
  );
}

/**
 * The header's trailing actions: Open review while the thread's Change has
 * commits of its own or a pull request, Open on GitHub, and Pull. Nothing,
 * not an empty container, when none applies.
 */
function HeaderActions({
  threadId,
  row,
  branch,
  pr,
  target,
  vcs,
}: {
  threadId: string;
  row: CheckoutChange;
  branch: Branch | null;
  pr: ForgeValue | undefined;
  target: WorkspaceValue["target"];
  vcs: Vcs;
}) {
  const reviewKey = pr || (branch?.commits.length ?? 0) > 0 ? row.key : null;
  const pulls = target !== null && (!row.readAsGit || target.behind > 0);
  if (!pr && !reviewKey && !pulls) return null;
  return (
    <div className="ms-auto flex min-w-0 flex-wrap items-center justify-end gap-x-2 gap-y-1">
      {reviewKey ? (
        <OpenReviewButton
          threadId={threadId}
          changeKey={reviewKey}
          className={HEADER_ACTION_CLASS}
        />
      ) : null}
      {pr ? (
        <OpenOnGitHub
          href={pr.url}
          label={`Open #${pr.number} on GitHub`}
          className={COARSE_ICON_TARGET_CLASS}
        />
      ) : null}
      <TargetPull target={target} readOnly={row.readAsGit} vcs={vcs} />
    </div>
  );
}

/** The thread's own Change, as board B heads it: state, title, and Pull, then branch, number, commits and size. */
function ThisThread({
  threadId,
  row,
  branchName,
  branch,
  workspace,
  forge,
  vcs,
  readState,
  offline,
}: {
  threadId: string;
  row: CheckoutChange;
  branchName: string | null;
  branch: Branch | null;
  workspace: WorkspaceValue;
  forge: Facet<ForgeValue>;
  vcs: Vcs;
  readState: ReactNode;
  offline: boolean;
}) {
  const pr = forge.read?.value;
  const name = branch?.name ?? branchName;
  const chips = useMemo(() => {
    const summary = summarize(row);
    // The pull request chip and branch card already show unpushed/local state here.
    return summary ? attentionChips(summary).filter((chip) => chip.id !== "local") : [];
  }, [row]);
  // The repository's own default branch is a local Change: GitHub has no pull request to read for it.
  const onGitHub = workspace.github !== null && row.key?.startsWith("gh:") === true;
  const draft = usePullRequestActions(threadId, pr ?? null);
  const note = headerNote(forge, onGitHub, branch);
  const uncommitted = uncommittedCount(workspace);
  const visible = useTabVisible();
  return (
    <section
      data-testid="sc-ready"
      className="flex min-w-0 flex-col gap-2"
      aria-label="This thread"
    >
      <div className="flex min-w-0 flex-col gap-1">
        <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
          <div className="flex min-w-0 flex-[1_1_10rem] items-center gap-2">
            <PullRequestChip forge={pr} onGitHub={onGitHub} draft={draft} />
            <span
              // One line, ending in an ellipsis; the title attribute holds the full name.
              className="min-w-0 flex-1 truncate text-[16px] leading-6 font-semibold text-foreground"
              data-testid="sc-title"
              title={pr ? pr.title : (name ?? undefined)}
            >
              {pr ? pr.title : name ? <span translate="no">{name}</span> : "No branch"}
            </span>
          </div>
          <HeaderActions
            threadId={threadId}
            row={row}
            branch={branch}
            pr={pr}
            target={workspace.target}
            vcs={vcs}
          />
        </div>
        <LocalLine
          name={name}
          pr={pr}
          branch={branch}
          uncommitted={uncommitted}
          readState={readState}
        />
      </div>
      {draft.message ? (
        <output
          role="alert"
          data-testid="sc-pr-action-message"
          className="text-xs leading-4 text-warning"
        >
          {draft.message}
        </output>
      ) : null}
      <Chips chips={chips} />
      {note ? (
        <span
          className="text-xs leading-4 break-words text-muted-foreground"
          data-testid="sc-forge-line"
        >
          {note}
        </span>
      ) : null}
      {offline ? (
        <span className="text-xs leading-4 text-muted-foreground">
          Push, pull, and land need the host. Pull request state still comes from GitHub.
        </span>
      ) : null}
      {row.key ? (
        <FindingsCard
          key={row.key}
          changeKey={row.key}
          threadId={threadId}
          head={branch?.head ?? null}
          visible={visible}
        />
      ) : null}
    </section>
  );
}
