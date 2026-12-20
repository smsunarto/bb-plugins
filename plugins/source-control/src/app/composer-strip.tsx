/**
 * The composer strip (board B): the thread's Change in one line above the
 * composer, with Ship it once its branch is pushed without a pull request
 * and Mark ready while it is a draft. A thread context segment,
 * so it mounts only for threads that have a Change.
 */
import {
  experimental_Icon as Icon,
  experimental_useEnvironment as useEnvironment,
  experimental_useRpcKeyedQuery as useRpcKeyedQuery,
  experimental_useRpcMutation as useRpcMutation,
  type ExperimentalThreadContextSegmentInput,
  type ExperimentalThreadContextSegmentProps,
} from "@get-bb/plugin-sdk/app";
import { useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import type { ThreadChange } from "../core/change.ts";
import {
  STATE_WORDS,
  attentionChips,
  changeState,
  type ChipTone,
  primaryAction,
  summarize,
  unpushed,
  type ChangeState,
  type ChangeSummary,
} from "../core/status.ts";
import { sourceControlContract } from "../contract/rpc.ts";
import { usePullRequestLinks } from "./pr-links.ts";
import { cx } from "./format.ts";
import { Tooltip, TooltipTrigger, TooltipContent } from "@bb-plugins/ui/tooltip";
import { KEEP_COMPOSER_FOCUS, Pending, SourceControlTooltips } from "./ui.tsx";
import { forgeResultText, usePullRequestActions } from "./status.tsx";
import { repoOfKey, useMergePhase, type MergePhase } from "./merge.tsx";
import { Button } from "@bb-plugins/ui/button";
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
  const row = query.data?.[threadId];
  // A cached pending row reserves space only until a read fails. Keep usable checkouts on refresh errors.
  return { row, failedWithoutData: query.error !== null && !stripSummary(row) };
}

/** A Change the strip can speak for: a read checkout with a branch of the thread's own. */
function stripSummary(row: ThreadChange | undefined): ChangeSummary | null {
  const summary = summarize(row);
  return summary?.branch ? summary : null;
}

export function useStripVisible(input: ExperimentalThreadContextSegmentInput): boolean {
  // Lend the active pane through this existing visual surface; no routing-only slot.
  usePullRequestLinks(input);
  const { row, failedWithoutData } = useThreadChange(input.threadId, input.environment !== null);
  const { environment } = useEnvironment(input.environment?.id ?? "");
  return input.environment !== null && !failedWithoutData && stripVisible(row, environment);
}

export function stripVisible(
  row: ThreadChange | undefined,
  environment: {
    isGitRepo: boolean;
    branchName: string | null;
    defaultBranch: string | null;
  } | null,
): boolean {
  // The checkout can be known before its keyed Change arrives on a cold switch.
  // Reserve only the row, never a previous thread's status or actions.
  if (!row || row.state === "pending")
    return !!(
      environment?.isGitRepo &&
      environment.branchName &&
      environment.branchName !== environment.defaultBranch
    );
  return stripSummary(row) !== null;
}

type Part = { text: string; tone: string; branch?: boolean };

const LEAD_ICONS: Record<ChangeState["tone"], { name: string; tone: string }> = {
  local: { name: "GitBranch", tone: "text-foreground" },
  pushed: { name: "GitBranch", tone: "text-foreground" },
  draft: { name: "GitPullRequestDraft", tone: "text-muted-foreground" },
  open: { name: "GitPullRequest", tone: "text-success" },
  merged: { name: "GitMerge", tone: "text-(--pr-merged)" },
  closed: { name: "GitPullRequestClosed", tone: "text-destructive-text" },
};

/** "Draft #482", or how far a branch without a pull request got: the chat card's chip, in words. */
export function lead(state: ChangeState): string {
  if (state.number !== null) return `${state.label} #${state.number}`;
  return state.noPullRequest && state.tone === "pushed"
    ? `${state.label}, no pull request`
    : state.label;
}

const DETAIL_TONE: Record<ChipTone, string> = {
  neutral: "text-muted-foreground",
  warning: "text-warning",
  error: "text-destructive-text",
  success: "text-success",
  merged: "text-(--pr-merged)",
};

function stripState(summary: ChangeSummary, phase: MergePhase): ChangeState {
  const state = changeState(summary);
  if (summary.pullRequest?.state !== "open" || phase === "idle") return state;
  return { ...state, tone: "merged", label: phase === "merged" ? "Merged" : "Merging…" };
}

export function stripParts(
  summary: ChangeSummary,
  countUncommitted: boolean,
  merge: MergePhase = "idle",
): Part[] {
  const state = stripState(summary, merge);
  const parts: Part[] = [{ text: lead(state), tone: "font-medium text-foreground" }];
  if (!summary.pullRequest && summary.branch)
    parts.push({ text: summary.branch.name, tone: "text-muted-foreground", branch: true });

  // Terminal and local chips repeat the lead. Readiness already includes passing checks.
  const chips = attentionChips(summary);
  const ready = chips.some((chip) => chip.id === "ready");
  for (const chip of chips) {
    if (chip.id === "local" || chip.id === "merged" || chip.id === "closed") continue;
    if (chip.id === "passed" && ready) continue;
    if (state.tone === "merged" && chip.id !== "findings") continue;
    parts.push({ text: chip.label, tone: DETAIL_TONE[chip.tone] });
  }
  // Pruning a squash-merged branch loses its upstream, but the PR still records the published head.
  const publishedHead = summary.pullRequest?.headRefOid;
  if (
    summary.pullRequest &&
    unpushed(summary.branch) &&
    (!publishedHead || summary.branch?.head !== publishedHead)
  )
    parts.push({ text: STATE_WORDS.unpushed, tone: "text-muted-foreground" });
  if (countUncommitted && summary.uncommitted > 0)
    parts.push({
      text: STATE_WORDS.uncommitted(summary.uncommitted),
      tone: "text-muted-foreground",
    });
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
  "ml-auto flex shrink-0 items-center pr-2 max-md:pointer-coarse:min-h-9",
  // workaround:source-control/strip-action-margin begin
  "sc-strip-actions",
  // workaround:source-control/strip-action-margin end
);

export function StripSummary({
  threadId,
  environment,
  segments,
}: ExperimentalThreadContextSegmentProps) {
  const [detailsOpen, setDetailsOpen] = useState(false);
  const { row, failedWithoutData } = useThreadChange(threadId, environment !== null);
  const summary = stripSummary(row);
  const pr = summary?.pullRequest;
  const merge = useMergePhase(
    summary?.key && pr ? { repo: repoOfKey(summary.key), number: pr.number } : null,
  );
  if (failedWithoutData) return null;
  if (!summary)
    return (
      <span
        data-bb-plugin="source-control"
        data-testid="sc-strip-loading"
        aria-busy="true"
        className="flex min-h-6 min-w-0 flex-1 items-center px-2 pointer-coarse:min-h-11"
      >
        <span className="h-3 w-24 rounded bg-muted" />
      </span>
    );
  const countUncommitted = !segments.some((segment) => segment.key === CHANGED_FILES_SEGMENT);
  const state = stripState(summary, merge);
  const leadIcon = LEAD_ICONS[state.tone];
  const parts = stripParts(summary, countUncommitted, merge);
  const [first, ...rest] = parts;
  const branch = rest[0]?.branch ? rest.shift() : null;
  // Ship it already tells a narrow composer there is no PR. The tooltip keeps the explicit status.
  const canShip = primaryAction(summary)?.kind === "ship";
  const fullLabel = parts.map((part) => part.text).join(" · ");
  // With siblings the GitHub segment shows only its linked status icon.
  const showIcon = !pr || !segments.some((segment) => segment.key === PULL_REQUEST_SEGMENT);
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
            "flex min-h-6 min-w-0 flex-1 items-center gap-2 overflow-hidden group rounded px-2 py-1 text-xs whitespace-nowrap focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring pointer-coarse:min-h-11",
            pr && "transition-colors duration-150 pointer-fine:hover:bg-state-hover",
            segments.length > 1 && "max-w-2/3 @max-[34rem]/promptbox-shell:max-w-1/2",
          )}
        >
          {first && (
            <span
              className={cx(
                "flex min-w-0 shrink-0 items-center gap-1.5",
                branch && rest.length ? "max-w-1/2" : "max-w-full",
                first.tone,
              )}
            >
              {showIcon && (
                <Icon
                  name={leadIcon.name}
                  className={cx("size-3.5 shrink-0", leadIcon.tone)}
                  aria-hidden
                />
              )}
              <span className="min-w-0 truncate">
                {canShip ? (
                  <>
                    {state.label}
                    <span className="@max-[34rem]/promptbox-shell:hidden">
                      {first.text.slice(state.label.length)}
                    </span>
                  </>
                ) : (
                  first.text
                )}
              </span>
            </span>
          )}
          {branch && (
            <span className="min-w-0 truncate">
              <span className={cx(branch.tone, "transition-colors group-hover:text-foreground")}>
                {branch.text}
              </span>
            </span>
          )}
          {rest.length > 0 && (
            <span className={cx("min-w-0 truncate", branch && "shrink-0 max-w-1/2")}>
              {rest.map((part) => (
                <span key={part.text} className={cx("ml-2 first:ml-0", part.tone)}>
                  {part.text}
                </span>
              ))}
            </span>
          )}
        </TooltipTrigger>
        <TooltipContent>
          <span className="min-w-0 break-all">{fullLabel}</span>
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
  const { row } = useThreadChange(threadId, environment !== null);
  const summary = stripSummary(row);
  if (!summary || row?.state !== "checkout") return null;
  const kind = primaryAction(summary)?.kind;
  if (kind === "ship")
    return (
      <SourceControlTooltips>
        <StripShip key={threadId} threadId={threadId} branch={summary.branch?.name ?? null} />
      </SourceControlTooltips>
    );
  // Leave Mark ready to bb's pull request segment when it shows, so the strip has one.
  const bbMarksReady = segments.some((segment) => segment.key === PULL_REQUEST_SEGMENT);
  if (kind === "markReady" && !bbMarksReady)
    return (
      <SourceControlTooltips>
        <StripMarkReady key={threadId} threadId={threadId} summary={summary} />
      </SourceControlTooltips>
    );
  return null;
}

/**
 * The `shipThread` call behind the strip's Ship it. What it came to is a
 * toast with a short title; the branch and the reason go in its description,
 * which wraps, so it reads in full on a phone and still makes sense after the
 * reader has moved to another thread. One id per thread: a retry replaces it.
 */
function useStripShip(threadId: string, branch: string | null) {
  const ship = useRpcMutation({ contract: sourceControlContract, method: "shipThread" });
  const inFlight = useRef(false);
  const send = async () => {
    if (inFlight.current) return;
    inFlight.current = true;
    const id = `sc-strip-ship:${threadId}`;
    const failed = (reason: string) =>
      toast.error("Couldn't ship", { id, description: branch ? `${branch}: ${reason}` : reason });
    try {
      const result = await ship.mutate({ threadId });
      if (result.ok)
        toast.success("Asked the agent to ship it.", { id, description: branch ?? undefined });
      else failed(result.message);
    } catch (error) {
      failed(error instanceof Error ? error.message : "The request failed.");
    } finally {
      inFlight.current = false;
    }
  };
  return { send, pending: ship.isPending };
}

/**
 * Ship it: one message asking the thread's agent to commit and publish its
 * work with the repository's workflow and settle the thread once merged if
 * nothing is left, as the thread card's Ship it does.
 */
function StripShip({ threadId, branch }: { threadId: string; branch: string | null }) {
  const ship = useStripShip(threadId, branch);
  return (
    <span data-bb-plugin="source-control" className={STRIP_ACTIONS}>
      <Button
        type="button"
        size="xs"
        variant="outline"
        data-testid="sc-strip-ship"
        {...KEEP_COMPOSER_FOCUS}
        onClick={() => void ship.send()}
        disabled={ship.pending}
        className={STRIP_BUTTON}
      >
        <Pending pending={ship.pending} icon="Sent" />
        Ship it
      </Button>
    </span>
  );
}

function StripMarkReady({ threadId, summary }: { threadId: string; summary: ChangeSummary }) {
  const draft = usePullRequestActions(threadId, summary.pullRequest ?? null);
  const toggle = draft.toggle;
  if (!toggle) return null;
  // What a press came to is a toast, as Ship it's is, under one id per thread,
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
