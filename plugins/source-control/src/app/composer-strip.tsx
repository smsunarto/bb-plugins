/**
 * The composer strip (board B): the thread's Change in one line above the
 * composer, with Ship it once its branch is pushed without a pull request
 * and Mark ready while it is a draft. A thread context segment,
 * so it mounts only for threads that have a Change.
 */
import {
  experimental_Icon as Icon,
  experimental_useRpcKeyedQuery as useRpcKeyedQuery,
  experimental_useRpcMutation as useRpcMutation,
  type ExperimentalThreadContextSegmentInput,
  type ExperimentalThreadContextSegmentProps,
} from "@get-bb/plugin-sdk/app";
import { useEffect, useMemo, useRef } from "react";
import { toast } from "sonner";
import type { ThreadChange } from "../core/change.ts";
import {
  STATE_WORDS,
  attentionChips,
  changeState,
  conflictsWithBase,
  primaryAction,
  summarize,
  type ChangeState,
  type ChangeSummary,
} from "../core/status.ts";
import { sourceControlContract } from "../contract/rpc.ts";
import { usePullRequestLinks } from "./pr-links.ts";
import { cx } from "./format.ts";
import { KEEP_COMPOSER_FOCUS, Pending, SourceControlTooltips } from "./ui.tsx";
import { usePullRequestActions } from "./status.tsx";
import { repoOfKey, useMergePhase, type MergePhase } from "./merge.tsx";
import { Button } from "@bb-plugins/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@bb-plugins/ui/popover";
import { Tooltip, TooltipContent, TooltipTrigger } from "@bb-plugins/ui/tooltip";
// workaround:source-control/strip-action-margin begin
import "./composer-strip.css";
// workaround:source-control/strip-action-margin end

/** bb's own changed-files segment, which already counts uncommitted files. */
const CHANGED_FILES_SEGMENT = "bb--git/changed-files";
/** bb's GitHub PR Status segment, which has its own Mark ready (and Merge) while it shows. */
const PULL_REQUEST_SEGMENT = "bb--github-pr-status/pull-request";

/** The thread's Change from the same keyed read the tab uses, so both share one read. */
function useThreadChange(threadId: string, enabled: boolean): ThreadChange | undefined {
  const keys = useMemo(() => [threadId], [threadId]);
  const query = useRpcKeyedQuery({
    contract: sourceControlContract,
    method: "changeForThread",
    keys,
    enabled,
  });
  return query.data?.[threadId];
}

/** A Change the strip can speak for: a read checkout with a branch of the thread's own. */
function stripSummary(row: ThreadChange | undefined): ChangeSummary | null {
  const summary = summarize(row);
  return summary?.branch ? summary : null;
}

export function useStripVisible(input: ExperimentalThreadContextSegmentInput): boolean {
  // Lend the active pane through this existing visual surface; no routing-only slot.
  usePullRequestLinks(input);
  return stripSummary(useThreadChange(input.threadId, input.environment !== null)) !== null;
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

const checks = (count: number, verb: string) =>
  `${count} ${count === 1 ? "check" : "checks"} ${verb}`;

/**
 * "Draft #482 · 4 findings · 2 checks running · 3 uncommitted", as board B
 * words it, or "Pushed, no pull request · scott/branch" before a pull request;
 * a conflict with the base comes before any check, as in the chips.
 */
export function stripParts(
  summary: ChangeSummary,
  countUncommitted: boolean,
  merge: MergePhase = "idle",
): Part[] {
  const pr = summary.pullRequest;
  const counts = pr?.state === "open" ? pr.checks : null;
  const parts: Part[] = [{ text: lead(changeState(summary)), tone: "font-medium text-foreground" }];
  // A merge started from any surface, until the pull request's read catches up.
  if (pr?.state === "open" && merge !== "idle")
    parts.push(
      merge === "merging"
        ? { text: "Merging…", tone: "text-warning" }
        : { text: "Merged", tone: "text-success" },
    );
  // Without a pull request number, the branch is what names the Change.
  if (!pr && summary.branch)
    parts.push({ text: summary.branch.name, tone: "text-muted-foreground", branch: true });
  if (summary.findings > 0)
    parts.push({ text: STATE_WORDS.findings(summary.findings), tone: "text-muted-foreground" });
  if (pr && conflictsWithBase(pr))
    parts.push({ text: `Conflicts with ${pr.baseRef}`, tone: "text-destructive-text" });
  if (counts && counts.failed > 0)
    parts.push({ text: checks(counts.failed, "failed"), tone: "text-destructive-text" });
  if (counts && counts.pending > 0)
    parts.push({ text: checks(counts.pending, "running"), tone: "text-warning" });
  if (countUncommitted && summary.uncommitted > 0)
    parts.push({
      text: `${summary.uncommitted} uncommitted`,
      tone: "text-(--tertiary-foreground)",
    });
  return parts;
}

/*
 * Below 34rem, where bb compacts the composer (its `promptbox-shell`
 * container), the strip stacks: the lead on one line and the rest under it,
 * so a branch name reads in full instead of truncating beside the lead.
 */
const STACKED =
  "@max-[34rem]/promptbox-shell:flex-col @max-[34rem]/promptbox-shell:items-start @max-[34rem]/promptbox-shell:gap-0 @max-[34rem]/promptbox-shell:py-1";
/** Under a finger on a phone, the lead reads at the composer's size. */
const LEAD_TOUCH = "max-md:pointer-coarse:text-[13px] max-md:pointer-coarse:leading-[18px]";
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
/**
 * The summary is one button: hover or keyboard focus shows its whole text as
 * a tooltip, and a tap, click or Enter opens it in full (a sheet on a phone),
 * so a truncated branch reads without hover. No fill on press; under a finger
 * an invisible ::after makes the hit box as tall as the row.
 */
const SUMMARY_BUTTON =
  "relative cursor-pointer rounded-sm border-0 bg-transparent text-start font-[inherit] text-muted-foreground focus-visible:ring-1 focus-visible:ring-ring focus-visible:outline-none max-md:pointer-coarse:after:absolute max-md:pointer-coarse:after:inset-x-0 max-md:pointer-coarse:after:-inset-y-2.5";

export function StripSummary({
  threadId,
  environment,
  segments,
}: ExperimentalThreadContextSegmentProps) {
  const summary = stripSummary(useThreadChange(threadId, environment !== null));
  const pr = summary?.pullRequest;
  const merge = useMergePhase(
    summary?.key && pr ? { repo: repoOfKey(summary.key), number: pr.number } : null,
  );
  if (!summary) return null;
  const countUncommitted = !segments.some((segment) => segment.key === CHANGED_FILES_SEGMENT);
  const chips = attentionChips(summary).map((chip) => chip.label);
  const state = changeState(summary);
  const leadIcon = LEAD_ICONS[state.tone];
  const parts = stripParts(summary, countUncommitted, merge);
  const [first, ...rest] = parts;
  const hasBranch = rest.some((part) => part.branch);
  const hasSiblings = segments.length > 1;
  const whole = parts.map((part) => part.text).join(" · ");
  return (
    <SourceControlTooltips>
      <Popover>
        <Tooltip>
          <TooltipTrigger asChild>
            <PopoverTrigger asChild>
              <button
                type="button"
                data-bb-plugin="source-control"
                data-testid="sc-strip"
                aria-label={whole}
                className={cx(
                  "flex min-h-6 min-w-0 items-center gap-1.5 px-2 py-1 text-xs leading-4 whitespace-nowrap",
                  SUMMARY_BUTTON,
                  hasSiblings && "max-w-2/3 @max-[34rem]/promptbox-shell:max-w-1/2",
                  STACKED,
                )}
              >
                {first && (
                  <span
                    className={cx(
                      "flex max-w-full min-w-0 shrink-0 items-center gap-1.5",
                      first.tone,
                      LEAD_TOUCH,
                    )}
                  >
                    <Icon
                      name={leadIcon.name}
                      className={cx("size-3.5 shrink-0", leadIcon.tone)}
                      aria-hidden
                    />
                    <span className="min-w-0 truncate">{first.text}</span>
                  </span>
                )}
                {rest.length > 0 && (
                  <span className="flex max-w-full min-w-0 items-center gap-1.5 overflow-hidden @max-[34rem]/promptbox-shell:self-stretch">
                    {rest.map((part) => (
                      <span
                        key={part.text}
                        // Beside a branch, a count keeps its width and the branch truncates.
                        className={cx(
                          part.tone,
                          part.branch
                            ? "min-w-0 truncate"
                            : hasBranch
                              ? "shrink-0"
                              : "min-w-0 truncate",
                        )}
                      >
                        {part.text}
                      </span>
                    ))}
                  </span>
                )}
              </button>
            </PopoverTrigger>
          </TooltipTrigger>
          <TooltipContent>{[whole, ...chips].join(" · ")}</TooltipContent>
        </Tooltip>
        <PopoverContent
          mobileTitle="Source Control"
          align="start"
          data-testid="sc-strip-details"
          className="flex w-auto max-w-[min(32rem,calc(100vw-2rem))] flex-col gap-1 text-xs"
        >
          {parts.map((part) => (
            <span
              key={part.text}
              className={cx(
                part.branch ? "font-mono break-all text-foreground select-text" : part.tone,
              )}
            >
              {part.text}
            </span>
          ))}
          {chips.length > 0 ? (
            <span className="text-muted-foreground">{chips.join(" · ")}</span>
          ) : null}
        </PopoverContent>
      </Popover>
    </SourceControlTooltips>
  );
}

export function StripAction({
  threadId,
  environment,
  segments,
}: ExperimentalThreadContextSegmentProps) {
  const row = useThreadChange(threadId, environment !== null);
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
 * toast naming the branch, so it reads in full on a phone and still makes
 * sense after the reader has moved to another thread.
 */
function useStripShip(threadId: string, branch: string | null) {
  const ship = useRpcMutation({ contract: sourceControlContract, method: "shipThread" });
  const inFlight = useRef(false);
  const send = async () => {
    if (inFlight.current) return;
    inFlight.current = true;
    const id = `sc-strip-ship:${threadId}`;
    const failed = branch ? `Couldn't ship ${branch}` : "Couldn't ship it";
    try {
      const result = await ship.mutate({ threadId });
      if (result.ok)
        toast.success("Asked the agent to ship it.", { id, description: branch ?? undefined });
      else toast.error(failed, { id, description: result.message });
    } catch (error) {
      const description = error instanceof Error ? error.message : "The request failed.";
      toast.error(failed, { id, description });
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
  const number = summary.pullRequest?.number ?? null;
  // A refusal is a toast, as Ship it's is; the hook clears it before each press.
  useEffect(() => {
    if (!draft.message) return;
    toast.error(number === null ? "Couldn't mark it ready" : `Couldn't mark #${number} ready`, {
      id: `sc-strip-ready:${threadId}`,
      description: draft.message,
    });
  }, [draft.message, number, threadId]);
  if (!draft.toggle) return null;
  return (
    <span data-bb-plugin="source-control" className={STRIP_ACTIONS}>
      <Button
        type="button"
        size="xs"
        variant="outline"
        data-testid="sc-strip-mark-ready"
        {...KEEP_COMPOSER_FOCUS}
        onClick={draft.toggle}
        disabled={draft.pending}
        className={STRIP_BUTTON}
      >
        <Pending pending={draft.pending} />
        Mark ready
      </Button>
    </span>
  );
}
