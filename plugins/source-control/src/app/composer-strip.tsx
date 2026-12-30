/**
 * The composer strip (board B): the thread's Change in one line above the
 * composer, with Create PR and Ship to main once its branch is pushed without a pull request
 * and Mark ready while it is a draft. A thread context segment,
 * so it mounts only for threads that have a Change.
 */
import {
  experimental_Icon as Icon,
  UrlLink,
  experimental_useEnvironment as useEnvironment,
  experimental_useRpcKeyedQuery as useRpcKeyedQuery,
  experimental_useRpcMutation as useRpcMutation,
  experimental_useSidebarThreads as useSidebarThreads,
  type ExperimentalEnvironment,
  type ExperimentalThreadContextSegmentInput,
  type ExperimentalThreadContextSegmentProps,
  type PluginSidebarThread,
} from "@get-bb/plugin-sdk/app";
import { useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { describeProblem, isInternalBranch, tabView, type ThreadChange } from "../core/change.ts";
import {
  STATE_WORDS,
  changeState,
  conflictsWithBase,
  forgeState,
  readyToMerge,
  primaryAction,
  shipTarget,
  type ShipTarget,
  summarize,
  unpushed,
  type ChangeState,
  type ChangeSummary,
  type ShipMode,
} from "../core/status.ts";
import { isSharedCheckout } from "../core/shared-checkout.ts";
import { sourceControlContract } from "../contract/rpc.ts";
import { usePullRequestLinks, useStripLink } from "./pr-links.ts";
import { useShownFailure } from "./page/hooks.ts";
import { cx } from "./format.ts";
import { Tooltip, TooltipTrigger, TooltipContent } from "@bb-plugins/ui/tooltip";
import { KEEP_COMPOSER_FOCUS, Pending, RetryButton, SourceControlTooltips } from "./ui.tsx";
import { forgeResultText, usePullRequestActions } from "./status.tsx";
import { repoOfKey, useMergePhase, type MergePhase } from "./merge.tsx";
import { Button } from "@bb-plugins/ui/button";
import { Skeleton } from "@bb-plugins/ui/skeleton";
// workaround:source-control/strip-action-margin begin
import "./composer-strip.css";
// workaround:source-control/strip-action-margin end

/** bb's own changed-files segment, which already counts uncommitted files. */
const CHANGED_FILES_SEGMENT = "bb--git/changed-files";
/** bb's GitHub PR Status segment, which has its own Mark ready (and Merge) while it shows. */
const PULL_REQUEST_SEGMENT = "bb--github-pr-status/pull-request";

/** The thread's Change from the same keyed read the tab uses, so both share one read. */
function useThreadChange(threadId: string, enabled: boolean) {
  const keys = useMemo(() => [threadId], [threadId]);
  const query = useRpcKeyedQuery({
    contract: sourceControlContract,
    method: "changeForThread",
    keys,
    enabled,
  });
  return { query, row: query.data?.[threadId] };
}

/** A Change the strip can speak for: a read checkout with a branch of the thread's own. */
function stripSummary(row: ThreadChange | undefined, hostHasPR = false): ChangeSummary | null {
  const summary = summarize(row);
  if (!summary?.branch) return null;
  // The host can learn of a PR before the forge read catches up. Don't claim
  // there is no PR or offer actions that require a confirmed absence.
  return hostHasPR && summary.pullRequest === null
    ? { ...summary, pullRequest: undefined }
    : summary;
}

/**
 * The branch out in the environment's checkout. As the server places a thread,
 * only a ready environment with a path has one. A shared checkout may hold
 * none of the thread's work, so its branch is no reason to hold the row.
 */
const branchOfEnvironment = (environment: ExperimentalEnvironment): string | null =>
  environment.status === "ready" &&
  environment.path !== null &&
  environment.isGitRepo &&
  !isSharedCheckout(environment)
    ? environment.branchName || null
    : null;

/** The same from the sidebar's copy, which names a provider only for a checkout bb made. */
const branchOfListed = (listed: NonNullable<PluginSidebarThread["environment"]>): string | null =>
  listed.path !== null &&
  !isSharedCheckout({
    managed: listed.providerId !== null,
    environmentProviderId: listed.providerId,
  })
    ? listed.branchName || null
    : null;

/**
 * The branch bb already knows a ready checkout has out, or null; read only
 * while `needed`. The environment read is gone after a few minutes away from a
 * thread and takes a round trip to return, so until then the sidebar's copy
 * answers in the frame the thread opens. Once loaded, the environment wins.
 */
function useKnownBranch(
  { threadId, environment: ref }: ExperimentalThreadContextSegmentInput,
  needed: boolean,
): string | null {
  const id = needed && ref ? ref.id : "";
  const { status, environment } = useEnvironment(id);
  const unread = id !== "" && (status === "loading" || status === "error");
  // Off once the environment is in, which stops the list being read and built.
  // It does not stop re-renders: once this has been on, the caller still
  // re-renders on every sidebar update.
  const { threads } = useSidebarThreads({ experimental_enabled: unread });
  if (environment) return environment.id === id ? branchOfEnvironment(environment) : null;
  if (!unread) return null;
  const listed = threads.find((thread) => thread.id === threadId)?.environment;
  return listed?.id === id ? branchOfListed(listed) : null;
}

export function useStripVisible(input: ExperimentalThreadContextSegmentInput): boolean {
  // Lend the active pane through this existing visual surface; no routing-only slot.
  usePullRequestLinks(input);
  const open = input.environment !== null;
  const { row } = useThreadChange(input.threadId, open);
  const knownBranch = useKnownBranch(input, open && isUnread(row));
  return open && stripVisible(row, knownBranch);
}

/**
 * Whether the row speaks for a checkout nobody has read: it is being read, or the read failed.
 * Not on a machine that is offline: every thread there would carry an error Retry cannot clear.
 */
function isUnread(row: ThreadChange | undefined): boolean {
  const view = tabView(row);
  return (
    view.kind === "loading" || (view.kind === "failed" && view.problem.kind !== "host-offline")
  );
}

/**
 * bb drops the whole card, and moves the composer, when no segment is visible.
 * So a thread's first answer has to be its last: until the thread has its own
 * answer, any branch its checkout is known to have out holds the row, the
 * default branch included, since the strip speaks for that one too. The row is
 * held empty, never with a previous thread's status or actions, and says so
 * when the read fails.
 */
export function stripVisible(row: ThreadChange | undefined, knownBranch: string | null): boolean {
  return isUnread(row)
    ? knownBranch !== null && !isInternalBranch(knownBranch)
    : stripSummary(row) !== null;
}

type Step = {
  label: string;
  icon: string;
  tone: string;
};

const done = (label: string): Step => ({ label, icon: "Check", tone: "text-success" });
const waiting = (label: string): Step => ({ label, icon: "Circle", tone: "text-muted-foreground" });
const blocked = (label: string): Step => ({
  label,
  icon: "CircleX",
  tone: "text-destructive-text",
});
const pending = (label: string): Step => ({ label, icon: "Clock", tone: "text-warning" });

function hasUnpublishedHead({ branch, pullRequest }: ChangeSummary) {
  // An upstream can disappear after squash merge even when nothing new was committed.
  return unpushed(branch) && (!pullRequest?.headRefOid || branch?.head !== pullRequest.headRefOid);
}

type Evidence = ReturnType<typeof stripEvidence>;

function requestStep(
  pr: ChangeSummary["pullRequest"],
  { state, unpublished, baseConflict }: Evidence,
) {
  let request = waiting("PR");
  if (pr) {
    const id = "#" + pr.number;
    if (state.tone === "closed") request = blocked("Closed " + id);
    else if (baseConflict) request = blocked(id + " conflicts");
    else if (state.tone === "draft")
      request = { label: "Draft " + id, icon: "GitPullRequestDraft", tone: "text-warning" };
    else request = done(id);
  } else if (!unpublished && pr === null) {
    request = { label: "No PR", icon: "GitPullRequest", tone: "text-warning" };
  }

  return request;
}

function mergeStep({ state, review, ready }: Evidence) {
  let landing = waiting("Merge");
  if (state.tone === "merged")
    landing = { label: state.label, icon: "GitMerge", tone: "text-(--pr-merged)" };
  else if (review === "changes-requested") landing = blocked("Changes requested");
  else if (review === "review-required") landing = pending("Review required");
  else if (ready) landing = { label: "Ready", icon: "CircleCheck", tone: "text-success" };

  return landing;
}

// Terminal PRs stop generating attention chips, but their checks and the
// checkout's conflicts remain evidence for both the icons and their detail.
function stripEvidence(summary: ChangeSummary, merge: MergePhase) {
  const state = stripState(summary, merge);
  const pr = summary.pullRequest;
  const counts = pr?.checks;
  const unpublished = pr ? hasUnpublishedHead(summary) : state.tone === "local";
  const open = pr?.state === "open" && state.tone !== "merged";
  return {
    state,
    unpublished,
    baseConflict: open && conflictsWithBase(pr) ? STATE_WORDS.conflictsWith(pr.baseRef) : null,
    review: open ? pr.reviewDecision : null,
    ready: open && readyToMerge(pr) && !unpublished && !summary.conflicted,
    conflict: summary.conflicted ? STATE_WORDS.conflicted : null,
    failed: counts?.failed ? STATE_WORDS.checksFailed(counts.failed) : null,
    running: counts?.pending ? STATE_WORDS.checksRunning(counts.pending) : null,
    passed: counts?.passed ?? 0,
  };
}

/** Each step reports its own evidence. Only the choice of compact label is sequential. */
export function stripTrack(
  summary: ChangeSummary,
  countUncommitted: boolean,
  merge: MergePhase = "idle",
  evidence = stripEvidence(summary, merge),
) {
  const { pullRequest: pr } = summary;
  const { state, unpublished } = evidence;
  const localOnly = !pr && !summary.onGitHub;
  const dirty = countUncommitted && summary.uncommitted > 0;
  let local = done("Local");
  if (unpublished) local = { label: STATE_WORDS.unpushed, icon: "GitBranch", tone: "text-warning" };
  else if (dirty) local = pending(STATE_WORDS.uncommitted(summary.uncommitted));
  else if (localOnly) local = done(STATE_WORDS.pushed);
  if (evidence.conflict) local = blocked("Local conflicts");
  if (localOnly) return { steps: [local], current: local };

  const request = requestStep(pr, evidence);
  const landing = mergeStep(evidence);
  let checks = waiting("Checks");
  if (evidence.failed) checks = blocked(evidence.failed);
  else if (evidence.running) checks = pending(evidence.running);
  else if (evidence.passed) checks = done("Checks");

  function focusStep() {
    if (state.tone === "merged") return landing;
    if (state.tone === "closed") return request;
    if (evidence.conflict) return local;
    if (evidence.baseConflict) return request;
    if (evidence.failed) return checks;
    if (evidence.review === "changes-requested") return landing;
    if (unpublished || dirty) return local;
    if (!pr || pr.isDraft) return request;
    if (evidence.running) return checks;
    return landing;
  }
  return { steps: [local, request, checks, landing], current: focusStep() };
}

/** "Draft #482", or how far a branch without a pull request got: the chat card's chip, in words. */
export function lead(state: ChangeState): string {
  if (state.number !== null) return `${state.label} #${state.number}`;
  return state.noPullRequest && state.tone === "pushed"
    ? `${state.label}, no pull request`
    : state.label;
}

function stripState(summary: ChangeSummary, phase: MergePhase): ChangeState {
  const state = changeState(summary);
  if (summary.pullRequest?.state !== "open" || phase === "idle") return state;
  return { ...state, tone: "merged", label: phase === "merged" ? "Merged" : "Merging…" };
}

export function stripParts(
  summary: ChangeSummary,
  countUncommitted: boolean,
  merge: MergePhase = "idle",
  evidence = stripEvidence(summary, merge),
) {
  const parts = [lead(evidence.state)];
  if (!summary.pullRequest && summary.branch) parts.push(summary.branch.name);
  if (summary.findings) parts.push(STATE_WORDS.findings(summary.findings));
  if (evidence.conflict) parts.push(evidence.conflict);
  if (evidence.baseConflict) parts.push(evidence.baseConflict);
  if (evidence.failed) parts.push(evidence.failed);
  if (evidence.running) parts.push(evidence.running);
  if (evidence.review === "changes-requested") parts.push("Changes requested");
  if (evidence.ready) parts.push("Ready to merge");
  if (summary.pullRequest && evidence.unpublished) parts.push(STATE_WORDS.unpushed);
  if (countUncommitted && summary.uncommitted > 0)
    parts.push(STATE_WORDS.uncommitted(summary.uncommitted));
  return parts;
}

/**
 * A strip button at the height of bb's own strip actions (its pull request
 * segment's Merge and Mark ready) on every pointer: one xs line, 2px block
 * padding and a 1px edge on each side, as bb draws them, so both follow bb's
 * touch type scale together, whether the theme draws the edge as a border or
 * as an inset ring. Under a finger the 44px hit box is an invisible ::after,
 * so it moves nothing.
 */
const STRIP_BUTTON =
  "relative h-[calc(1lh+0.375rem)] shrink-0 rounded max-md:pointer-coarse:min-w-11 max-md:pointer-coarse:after:absolute max-md:pointer-coarse:after:inset-x-0 max-md:pointer-coarse:after:-inset-y-2.5";
/**
 * The strip's actions: right-aligned, with the end inset bb gives its own
 * strip actions. `sc-strip-actions` lets one sit beside bb's pull request
 * action instead of splitting the row's free space with it (composer-strip.css).
 * What a press came to is a toast, never text in this cluster, so the gap
 * beside bb's action never changes.
 */
const STRIP_ACTIONS = cx(
  // Under a finger the row grows to 44px so bb's card, which clips, keeps the hit boxes whole.
  "ml-auto flex shrink-0 items-center gap-1.5 pr-2 max-md:pointer-coarse:min-h-9",
  // workaround:source-control/strip-action-margin begin
  "sc-strip-actions",
  // workaround:source-control/strip-action-margin end
);

function stripDetails(
  summary: ChangeSummary,
  countUncommitted: boolean,
  merge: MergePhase,
  evidence = stripEvidence(summary, merge),
  unread = false,
) {
  const parts = stripParts(summary, countUncommitted, merge, evidence);
  const pr = summary.pullRequest;
  if (pr) {
    if (summary.branch) parts.push("Local branch " + summary.branch.name);
    if (evidence.review === "review-required") parts.push("Review required");
    if (pr.reviewDecision === "approved") parts.push("Approved");
    if (evidence.passed)
      parts.push(evidence.passed + (evidence.passed === 1 ? " check passed" : " checks passed"));
    else if (!evidence.failed && !evidence.running) parts.push("No checks reported");
  } else if (summary.onGitHub) {
    if (pr === undefined) parts.push(unread ? "Reading the pull request" : "PR status unknown");
    else if (evidence.state.tone !== "pushed") parts.push("No pull request");
  }
  return parts.join(" · ");
}

/**
 * The row while nothing is known: a placeholder during the thread's first read and its own Retry,
 * else why there is no answer. bb reports every thread's reads as one, so an error is this
 * thread's only while it has no row, which every read then asks for, or after a read of its own.
 * The server answers from stored rows, a broken checkout included, so a read fails for all or none.
 */
function StripUnread({
  threadId,
  query,
  row,
}: { threadId: string } & ReturnType<typeof useThreadChange>) {
  const { refetch } = query;
  const failure = useShownFailure(query, row ? null : threadId, !query.isFetching);
  const refresh = useRpcMutation({ contract: sourceControlContract, method: "refreshThread" });
  const [own, setOwn] = useState<"asking" | "waiting" | "failed" | null>(null);
  // Null once the strip is gone, which ends its interest in a read still running.
  const strip = useRef<HTMLSpanElement>(null);
  // `refetch` returns at once when a read that asks for this thread already runs, so its own read
  // ends with bb's. A failure then holds until bb answers again, which asks for this thread too.
  if (own === "failed" || (own === "waiting" && !query.isFetching)) {
    const next = query.error ? "failed" : null;
    if (own !== next) setOwn(next);
  }
  const view = tabView(row);
  const problem = view.kind === "failed" ? view.problem : null;
  const read = async () => {
    setOwn("asking");
    // Only a new read of the checkout can clear its problem; whatever that came to, the row says.
    if (problem) await refresh.mutate({ threadId, reprobe: true }).catch(() => {});
    await refetch();
    if (strip.current) setOwn("waiting");
  };
  // The server had no answer yet and some read failed since: a read of its own says if bb is there.
  const unsure = Boolean(row && !problem && !own && query.error);
  useEffect(() => {
    if (!unsure) return;
    let live = true;
    void refetch().then(() => live && setOwn("waiting"));
    return () => void (live = false);
  }, [unsure, refetch]);
  let reason = problem && describeProblem(problem);
  // A problem read earlier is old news once bb itself can't be reached.
  if (failure || own === "failed") reason = "Couldn't read this branch.";
  if (own === "asking" || own === "waiting") reason = null;
  return (
    <span
      ref={strip}
      {...KEEP_COMPOSER_FOCUS}
      data-bb-plugin="source-control"
      data-testid={reason ? "sc-strip-failed" : "sc-strip-loading"}
      aria-busy={!reason}
      className="flex min-h-6 min-w-0 flex-1 items-center gap-1.5 px-2 text-xs pointer-coarse:min-h-11"
    >
      {reason ? (
        <>
          <Icon name="CircleX" className="size-3.5 shrink-0 text-destructive-text" />
          <output className="min-w-0 flex-1 truncate" title={reason}>
            {reason}
          </output>
          <RetryButton pending={false} onClick={() => void read()} />
        </>
      ) : (
        /* Most reads land sooner, and a bar that flashes between two threads' steps reads as a jump. */
        <Skeleton className="h-3 w-24 transition-[visibility] delay-400 duration-0 starting:invisible" />
      )}
    </span>
  );
}

export function StripSummary({
  threadId,
  environment,
  segments,
}: ExperimentalThreadContextSegmentProps) {
  const [detailsOpen, setDetailsOpen] = useState(false);
  const { query, row } = useThreadChange(threadId, environment !== null);
  const hostHasPR = segments.some((segment) => segment.key === PULL_REQUEST_SEGMENT);
  const summary = stripSummary(row, hostHasPR);
  const pr = summary?.pullRequest;
  const merge = useMergePhase(
    summary?.key && pr ? { repo: repoOfKey(summary.key), number: pr.number } : null,
  );
  if (!summary) return <StripUnread key={threadId} threadId={threadId} query={query} row={row} />;
  const countUncommitted = !segments.some((segment) => segment.key === CHANGED_FILES_SEGMENT);
  const evidence = stripEvidence(summary, merge);
  const { steps, current: focus } = stripTrack(summary, countUncommitted, merge, evidence);
  // GitHub has not answered: only the first step, this checkout's own, is known.
  const unread = row?.state === "checkout" && forgeState(row.key, row.forge).state === "unread";
  const current = unread ? steps[0] : focus;
  const fullLabel = stripDetails(summary, countUncommitted, merge, evidence, unread);
  return (
    <SourceControlTooltips>
      <Tooltip open={detailsOpen} onOpenChange={setDetailsOpen}>
        <TooltipTrigger
          type="button"
          aria-label={fullLabel}
          onClick={(event) => {
            // Radix ignores touch hover and normally dismisses on click.
            event.preventDefault();
            setDetailsOpen(true);
          }}
          data-bb-plugin="source-control"
          data-testid="sc-strip"
          className={cx(
            "@container/track flex min-h-6 min-w-0 flex-1 items-center overflow-hidden rounded px-2 py-1 text-xs whitespace-nowrap duration-150 focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring pointer-coarse:min-h-11",
            pr
              ? "transition-colors pointer-fine:hover:bg-state-hover"
              : "transition-[filter] pointer-fine:hover:brightness-110",
          )}
        >
          {/* Beside both actions on a phone, keep the current step readable. */}
          {steps.map((step, index) => (
            <span
              key={step.label}
              aria-hidden="true"
              className={cx(
                "flex items-center",
                index > 0 && "grow",
                step === current
                  ? "min-w-0 font-medium"
                  : "min-w-0 @max-[28rem]/track:shrink-0 @max-[10rem]/track:hidden",
              )}
            >
              {index > 0 && (
                <span className="mx-1 h-px w-2 grow shrink-0 bg-border text-muted-foreground @max-[10rem]/track:hidden @min-[28rem]/track:mx-2 @min-[28rem]/track:w-5" />
              )}
              {unread && index > 0 ? (
                <Skeleton className="h-3.5 w-14 @max-[28rem]/track:w-3.5" />
              ) : (
                <>
                  <Icon name={step.icon} className={cx("size-3.5 shrink-0", step.tone)} />
                  <span
                    className={cx(
                      "ml-1.5 truncate",
                      step.icon === "Check" || step.icon === "GitBranch"
                        ? "text-foreground"
                        : step.tone,
                      step !== current && "@max-[28rem]/track:hidden",
                    )}
                  >
                    {step.label}
                  </span>
                </>
              )}
            </span>
          ))}
        </TooltipTrigger>
        <TooltipContent>
          <span className="min-w-0 wrap-anywhere">{fullLabel}</span>
        </TooltipContent>
      </Tooltip>
    </SourceControlTooltips>
  );
}

export function StripAction({
  threadId,
  environment,
  segments,
}: ExperimentalThreadContextSegmentProps) {
  const { query, row } = useThreadChange(threadId, environment !== null);
  const hostHasPR = segments.some((segment) => segment.key === PULL_REQUEST_SEGMENT);
  const summary = stripSummary(row, hostHasPR);
  useStripLink(summary?.pullRequest?.url);
  if (!summary || row?.state !== "checkout") return null;
  const kind = primaryAction(summary)?.kind;
  const expected = shipTarget(row);
  if (kind === "ship" && expected)
    return (
      <SourceControlTooltips>
        <StripShip
          key={threadId}
          threadId={threadId}
          expected={expected}
          refresh={() => void query.refetch()}
        />
      </SourceControlTooltips>
    );
  // Leave Mark ready to bb's pull request segment when it shows, so the strip has one.
  if (kind === "markReady" && !hostHasPR)
    return (
      <SourceControlTooltips>
        <StripMarkReady key={threadId} threadId={threadId} summary={summary} />
      </SourceControlTooltips>
    );
  if (summary.pullRequest)
    return (
      <span data-bb-plugin="source-control" className={STRIP_ACTIONS}>
        <Button asChild variant="ghost" size="xs" className={STRIP_BUTTON}>
          <UrlLink
            data-sc-strip-pr=""
            href={summary.pullRequest.url}
            aria-label={`Open #${summary.pullRequest.number} on GitHub`}
          >
            View PR
          </UrlLink>
        </Button>
      </span>
    );
  return null;
}

/**
 * The `shipThread` call behind the strip's Create PR and Ship to main buttons.
 * What it came to is a toast with a short title; the branch and the reason go
 * in its description, which wraps, so it reads in full on a phone and still
 * makes sense after the reader has moved to another thread. One id per thread:
 * a retry replaces it.
 */
function useStripShip(threadId: string, expected: ShipTarget, refresh: () => void) {
  const { branch } = expected;
  const ship = useRpcMutation({ contract: sourceControlContract, method: "shipThread" });
  const [pendingMode, setPendingMode] = useState<ShipMode | null>(null);
  const inFlight = useRef(false);
  const send = async (mode: ShipMode) => {
    if (inFlight.current) return;
    inFlight.current = true;
    setPendingMode(mode);
    const id = `sc-strip-ship:${threadId}`;
    const errorTitle = mode === "create-pr" ? "Couldn't create PR" : "Couldn't ship to main";
    const successTitle =
      mode === "create-pr" ? "Asked the agent to create a PR." : "Asked the agent to ship to main.";
    const failed = (reason: string) =>
      toast.error(errorTitle, { id, description: branch ? `${branch}: ${reason}` : reason });
    try {
      const result = await ship.mutate({ threadId, mode, expected });
      if (result.ok) toast.success(successTitle, { id, description: branch ?? undefined });
      else {
        failed(result.message);
        refresh();
      }
    } catch (error) {
      failed(error instanceof Error ? error.message : "The request failed.");
    } finally {
      inFlight.current = false;
      setPendingMode(null);
    }
  };
  return { send, pending: ship.isPending || pendingMode !== null, pendingMode };
}

/**
 * Create PR and Ship to main: one message asking the thread's agent to open a
 * pull request or land on the default branch, as the thread card's buttons do.
 */
function StripShip({
  threadId,
  expected,
  refresh,
}: {
  threadId: string;
  expected: ShipTarget;
  refresh: () => void;
}) {
  const ship = useStripShip(threadId, expected, refresh);
  return (
    <span data-bb-plugin="source-control" className={STRIP_ACTIONS}>
      <Button
        type="button"
        size="xs"
        variant="outline"
        data-testid="sc-strip-create-pr"
        {...KEEP_COMPOSER_FOCUS}
        onClick={() => void ship.send("create-pr")}
        disabled={ship.pending}
        className={cx(STRIP_BUTTON, "whitespace-nowrap")}
      >
        <Pending pending={ship.pendingMode === "create-pr"} icon="GitPullRequest" />
        Create PR
      </Button>
      <Button
        type="button"
        size="xs"
        variant="outline"
        data-testid="sc-strip-ship-to-main"
        {...KEEP_COMPOSER_FOCUS}
        onClick={() => void ship.send("ship-to-main")}
        disabled={ship.pending}
        className={cx(STRIP_BUTTON, "whitespace-nowrap")}
      >
        <Pending pending={ship.pendingMode === "ship-to-main"} icon="Sent" />
        Ship to main
      </Button>
    </span>
  );
}

function StripMarkReady({ threadId, summary }: { threadId: string; summary: ChangeSummary }) {
  const draft = usePullRequestActions(threadId, summary.pullRequest ?? null);
  const toggle = draft.toggle;
  if (!toggle) return null;
  // Feedback appears in a toast, under one id per thread,
  // so a successful retry replaces an earlier failure. It is sent when the
  // press settles, with the thread and number the press began with: GitHub's
  // ready state can reach the strip first and unmount this button.
  const press = async () => {
    const id = `sc-strip-ready:${threadId}`;
    const number = summary.pullRequest?.number;
    const pr = number === undefined ? null : `#${number}`;
    const result = await toggle();
    if (!result) return;
    const reason = forgeResultText(result);
    if (reason === null) toast.success("Marked ready", { id, description: pr ?? undefined });
    else toast.error("Couldn't mark ready", { id, description: pr ? `${pr}: ${reason}` : reason });
  };
  return (
    <span data-bb-plugin="source-control" className={STRIP_ACTIONS}>
      <Button
        type="button"
        size="xs"
        variant="outline"
        data-testid="sc-strip-mark-ready"
        {...KEEP_COMPOSER_FOCUS}
        onClick={() => void press()}
        disabled={draft.pending}
        className={STRIP_BUTTON}
      >
        <Pending pending={draft.pending} />
        Mark ready
      </Button>
    </span>
  );
}
