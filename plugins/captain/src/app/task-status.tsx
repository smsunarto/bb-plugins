import { TaskUrlLink } from "./task-url-link.tsx";
import { openTitle, taskLink } from "../contract/task-url.ts";
import { surface } from "@bb-plugins/ui/surface";
import { experimental_Icon as Icon, useBbNavigate } from "@get-bb/plugin-sdk/app";
import type { RefCallback } from "react";
import { type CaptainTaskItem, type CrewState, isWaitingOnShip } from "../contract/rpc.ts";
import {
  isGithubCompareUrl,
  sourceControlLinkTitle,
  type ShipPullRequestLink,
} from "../contract/ship.ts";
import { crewWaitingOn } from "../contract/queue.ts";
import { BANNER_ACTION, BANNER_CONTROL, BannerButton, TapButton } from "./banner-dismiss.tsx";
import { ROW_END, ROW_GRID, RowLine } from "./banner-row.tsx";
import { FOCUS_OUTLINE, TAP } from "./banner-tokens.ts";
import { GithubPrLink, githubPrLinkName } from "./ship-links-card.tsx";
import { CrewClock } from "./elapsed.tsx";
import { ContinueButton, ContinueError, StoppedGlyph, useContinue } from "./stopped.tsx";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@bb-plugins/ui/dropdown-menu";
import { Item } from "@bb-plugins/ui/item";
import { cn } from "@bb-plugins/ui/utils";

/** Human-readable state words for a crew thread, used by TaskRow. */
export const CREW_LABEL: Readonly<Record<CrewState, string>> = {
  working: "working",
  "needs-input": "needs input",
  errored: "errored",
  stopped: "stopped",
  idle: "idle",
};

/** The crew button's glyph: a warning for a crew that errored or needs input, else a thread. */
export const CREW_GLYPH: Readonly<Record<CrewState, { icon: string; tone: string }>> = {
  errored: { icon: "AlertTriangle", tone: "text-destructive" },
  "needs-input": { icon: "MessageQuestion", tone: "text-warning-text" },
  working: { icon: "MessageSquare", tone: "text-muted-foreground" },
  stopped: { icon: "Square", tone: "text-muted-foreground" },
  idle: { icon: "MessageSquare", tone: "text-muted-foreground" },
};

const STATUS_LABEL: Readonly<Record<string, string>> = {
  in_review: "In review",
  in_progress: "In progress",
  todo: "Todo",
  backlog: "Backlog",
};

export type ActiveTaskTone = "active" | "warning" | "destructive" | "success" | "muted";

export type ActiveTaskState = {
  /** The row's short status, about 12 characters, such as "Ready" or "Needs Captain". */
  label: string;
  /** The full wording for tooltips and accessible names, such as "Implement waiting on Captain". */
  full: string;
  tone: ActiveTaskTone;
};

/** Distinct semantic text tones in bb Monokai: working uses timeline accent, needs input uses warning. */
export const ACTIVE_TONE_CLASS: Readonly<Record<ActiveTaskTone, string>> = {
  active: "text-timeline-accent",
  warning: "text-warning-text",
  destructive: "text-destructive",
  success: "text-success-foreground",
  muted: "text-muted-foreground",
};

/** Tasks under way (in progress or in review) in server rank order, the ones the user stopped last. */
export function activeWorkTasks(tasks: readonly CaptainTaskItem[] | undefined): CaptainTaskItem[] {
  if (tasks === undefined) return [];
  return tasks
    .filter((task) => task.status === "in_progress" || task.status === "in_review")
    .sort((a, b) => Number(isStopped(a)) - Number(isStopped(b)));
}

/** Whether the user stopped the thread that speaks for a task: it is no longer running. */
export const isStopped = (task: CaptainTaskItem): boolean => task.crew?.state === "stopped";

/** Who acts next on a task that is not in Needs you, in the order Overview lists them. */
export const TASK_GROUPS = [
  ["working", "Working"],
  ["captain", "With the Captain"],
  ["ready", "Ready to ship"],
  ["stopped", "Stopped"],
  ["todo", "Not started"],
  ["parked", "Parked follow-ups"],
] as const;
export type TaskGroup = (typeof TASK_GROUPS)[number][0];

export function taskGroup(task: CaptainTaskItem): TaskGroup {
  const crew = task.crew?.state;
  if (crew === "working" || crew === "needs-input") return "working";
  if (crew === "stopped") return "stopped";
  if (isWaitingOnShip(task)) return "ready";
  // Crew that reported, went idle or errored, or work under way with no thread on it.
  if (crew !== undefined || task.status === "in_progress" || task.status === "in_review")
    return "captain";
  return task.parked ? "parked" : "todo";
}

/**
 * One active task's state in the Captain banner: a short label that fits a
 * one-line row ("Ready", "Needs Captain") and the full wording, naming
 * the crew's role, for its tooltip and accessible name.
 */
export function formatActiveTaskState(task: CaptainTaskItem): ActiveTaskState {
  if (isWaitingOnShip(task))
    // "Ready" alone: the row's leading merge glyph and its PR link already say ship.
    return { label: "Ready", full: "Waiting on ship", tone: "success" };
  const crew = task.crew;
  if (crew !== null) {
    const role = crew.role ?? "Crew";
    switch (crew.state) {
      case "needs-input":
        return { label: "Needs you", full: `${role} needs input`, tone: "warning" };
      case "errored":
        return { label: "Errored", full: `${role} errored`, tone: "destructive" };
      case "stopped":
        return { label: "Stopped", full: `${role} stopped until you continue it`, tone: "muted" };
      case "working":
        return role === "Review"
          ? { label: "Reviewing", full: "Review running", tone: "active" }
          : { label: "Working", full: `${role} working`, tone: "active" };
      case "idle":
        // It reported since it was last told: the Captain holds the next move.
        return crewWaitingOn(crew) === "captain"
          ? { label: "Needs Captain", full: `${role} waiting on Captain`, tone: "active" }
          : { label: "Idle", full: `${role} idle`, tone: "muted" };
    }
  }
  if (task.status === "in_review") return { label: "In review", full: "In review", tone: "muted" };
  return { label: "In progress", full: "In progress", tone: "muted" };
}

function taskOpenTitle(task: CaptainTaskItem, destination: string | null) {
  return task.taskUrl && destination ? openTitle(task.key, destination) : null;
}

function TaskLink({
  href,
  ...props
}: Omit<React.ComponentProps<typeof TaskUrlLink>, "href"> & { href: string | null }) {
  return href ? <TaskUrlLink {...props} href={href} /> : <span {...props} />;
}

/**
 * Who a task's crew waits on. A ready task waits on ship, not on the Captain,
 * even though its crew reported and sits idle.
 */
function taskWaitingOn(task: CaptainTaskItem): "user" | "captain" | null {
  if (task.crew === null) return null;
  const on = crewWaitingOn(task.crew);
  return on === "captain" && isWaitingOnShip(task) ? null : on;
}

function bannerCrewIcon(task: CaptainTaskItem, crew: NonNullable<CaptainTaskItem["crew"]>): string {
  if (isWaitingOnShip(task)) return "GitMerge";
  if (taskWaitingOn(task) === "captain") return "Clock";
  if (crew.state === "working") return crew.role === "Review" ? "Eye" : "Play";
  return CREW_GLYPH[crew.state].icon;
}

/** Who the crew waits on, said in a row's tooltip; empty when it waits on no one. */
function waitingLine(task: CaptainTaskItem): string {
  const on = taskWaitingOn(task);
  if (on === "user") return "\nBlocked on you: it waits on a bb question or approval";
  if (on === "captain") return "\nReported; waiting on the Captain's next step";
  return "";
}

const ROW_PR_LINK =
  "inline-flex h-5 shrink-0 items-center justify-center rounded-md px-1.5 font-mono text-2xs whitespace-nowrap text-muted-foreground tabular-nums no-underline outline-none hover:text-foreground focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring";

/**
 * A waiting-on-ship row's GitHub PRs, the row's last controls: siblings of
 * the row link, so each is its own focus stop and a click never opens the
 * row's change too, and at the end so they line up whether or not a crew
 * control sits before them. The first PR is a link; any others sit behind a
 * compact `+N` menu of named links, which a narrow row leaves out: the row
 * itself opens the change, which lists every PR.
 */
function RowPrLinks(props: { first: ShipPullRequestLink; prs: readonly ShipPullRequestLink[] }) {
  const { first, prs } = props;
  const rest = prs.slice(1);
  return (
    <>
      <GithubPrLink
        pr={first}
        {...rowPrLinkNames(first)}
        data-testid="captain-task-pr-link"
        className={cn(BANNER_ACTION, ROW_PR_LINK, "not-last:me-0.5")}
      >
        <Icon name="GitPullRequest" aria-hidden className="me-1 size-3 shrink-0 max-sm:hidden" />
        {/* One flex item, so the space after "PR" survives. */}
        <span>
          <span className="@max-lg:hidden">{"PR "}</span>#{first.number}
        </span>
      </GithubPrLink>
      {rest.length === 0 ? null : <RowPrOverflow prs={prs} more={rest.length} />}
    </>
  );
}

/**
 * A row PR link's name starts with its visible label, `PR #1234`, so voice
 * control finds it; the tooltip keeps the shared "Open PR #1234 on GitHub".
 */
const rowPrLinkNames = (pr: ShipPullRequestLink) => ({
  "aria-label": `PR #${pr.number} on GitHub`,
  title: githubPrLinkName(pr.number),
});

/** `+N` opening every candidate PR as its own named link, a drawer on phones. */
function RowPrOverflow({ prs, more }: { prs: readonly ShipPullRequestLink[]; more: number }) {
  const label = `+${more} more ${more === 1 ? "PR" : "PRs"}: ${prs
    .slice(1)
    .map((pr) => `#${pr.number}`)
    .join(", ")}`;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <BannerButton
          action
          variant="plain"
          aria-label={label}
          title={label}
          data-testid="captain-task-pr-overflow"
          className={cn(ROW_PR_LINK, "font-normal @max-lg:hidden")}
        >
          +{more}
        </BannerButton>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" mobileTitle="Pull requests" className="min-w-40">
        {prs.map((pr) => (
          <DropdownMenuItem key={pr.url} asChild className="pointer-coarse:min-h-11">
            <GithubPrLink
              pr={pr}
              {...rowPrLinkNames(pr)}
              className="font-mono tabular-nums no-underline"
            >
              <Icon name="GitPullRequest" aria-hidden className="size-4 text-muted-foreground" />
              PR #{pr.number}
              <Icon
                name="ExternalLink"
                aria-hidden
                className="ms-auto size-3.5 text-muted-foreground"
              />
            </GithubPrLink>
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

const PHASES = ["Plan", "Build", "Review", "Merge"] as const;

/** How far along a task is: planned, built, reviewed, or waiting to merge. */
export function taskPhase(task: CaptainTaskItem): number {
  if (isWaitingOnShip(task)) return 3;
  if (task.crew?.role === "Review" || task.status === "in_review") return 2;
  return task.crew?.role === "Plan" ? 0 : 1;
}

/** Four short bars, and the phase in words; or, in its color, what stopped it. */
function PhaseTrack({ task, state }: { task: CaptainTaskItem; state: ActiveTaskState }) {
  const phase = taskPhase(task);
  const stopped = isStopped(task) || state.tone === "destructive" || state.tone === "warning";
  const ink = stopped ? ACTIVE_TONE_CLASS[state.tone] : "text-foreground";
  return (
    <span className={cn("flex min-w-0 items-center gap-2.5 text-xs @lg:w-full", ink)}>
      <span aria-hidden className="flex shrink-0 gap-0.75">
        {PHASES.map((name, index) => (
          <span
            key={name}
            className={cn(
              "h-0.75 w-3 rounded-full",
              index === phase
                ? "bg-current"
                : index < phase
                  ? "bg-muted-foreground"
                  : "bg-(--surface-selected)",
            )}
          />
        ))}
      </span>
      <span className="min-w-0 truncate">{stopped ? state.label : PHASES[phase]}</span>
    </span>
  );
}

/**
 * A task under way in the banner: how far along it is, and how long this stretch has taken. The
 * row opens the task, or the change of one that only waits to ship; the clock opens its crew
 * thread.
 */
export function RunningRow(props: {
  task: CaptainTaskItem;
  divider: boolean;
  rowRef?: RefCallback<HTMLElement>;
}) {
  const { task, divider, rowRef } = props;
  const navigate = useBbNavigate();
  const { crew } = task;
  const state = formatActiveTaskState(task);
  const destination = taskLink(task.key, task.taskUrl);
  const waitingOnShip = isWaitingOnShip(task);
  // One element either way, so a focused row keeps focus when its link arrives.
  const change = waitingOnShip ? (task.sourceControl ?? null) : null;
  const opens =
    change === null ? "" : `\n${sourceControlLinkTitle(change, !isGithubCompareUrl(change.href))}`;
  const taskTitle = change === null ? taskOpenTitle(task, destination) : null;
  const tooltip =
    taskTitle ?? `${task.key} ${task.title}\n${state.full}${waitingLine(task)}${opens}`;
  const prs = waitingOnShip ? (task.pullRequests ?? []) : [];
  const firstPr = prs[0] ?? null;
  const thread = `${state.label}: open ${task.key}'s ${crew?.role ?? "Crew"} thread`;
  return (
    <li
      ref={rowRef}
      className={cn(
        "flex min-w-0 items-stretch pe-2 @lg:col-span-full @lg:grid @lg:grid-cols-subgrid",
        divider && surface.divider,
      )}
    >
      <TaskLink
        href={change?.href ?? destination}
        title={tooltip}
        aria-description={state.full}
        className={cn(BANNER_CONTROL, FOCUS_OUTLINE, ROW_GRID, "no-underline")}
      >
        <RowLine
          icon={
            crew === null ? (
              <TaskStatusGlyph status={task.status} ready={task.ready} size="sm" />
            ) : crew.state === "stopped" ? (
              <StoppedGlyph className="size-3.5" />
            ) : (
              <Icon
                name={bannerCrewIcon(task, crew)}
                aria-hidden
                className={cn("size-3.5", ACTIVE_TONE_CLASS[state.tone])}
              />
            )
          }
          title={task.title}
          taskKey={task.key}
          fact={<PhaseTrack task={task} state={state} />}
        />
      </TaskLink>
      {/* In a wide pane the widest one sizes them all, so the lanes before it line up. */}
      <span className={cn(ROW_END, "ms-2.5")}>
        {firstPr === null ? null : <RowPrLinks first={firstPr} prs={prs} />}
        {crew === null ? null : (
          <BannerButton
            action
            tone="muted"
            aria-label={thread}
            title={`${thread} · ${state.full}${waitingLine(task).replace("\n", " · ")}`}
            className="px-1.5 font-normal whitespace-nowrap tabular-nums"
            onClick={() => navigate.toThread(crew.threadId, { split: true })}
          >
            {waitingOnShip ? null : <CrewClock crew={crew} compact />}
            {/* The clock can be absent, even for a working crew without a start time. */}
            <Icon name="ArrowUpRight" aria-hidden className="hidden size-3.5 only:block" />
          </BannerButton>
        )}
      </span>
    </li>
  );
}

/** What an Overview row leads with: the state its group is named for, or what sets it apart there. */
function TaskGlyph({ task }: { task: CaptainTaskItem }) {
  const { crew } = task;
  const group = taskGroup(task);
  if (group === "stopped") return <StoppedGlyph className="size-4" />;
  if (crew === null || group === "ready")
    return <TaskStatusGlyph status={task.status} ready={task.ready} />;
  // Idle crew is the Captain's to move, whether or not it has reported.
  const icon = crew.state === "idle" ? "Clock" : bannerCrewIcon(task, crew);
  const moving = crew.state === "working" || taskWaitingOn(task) === "captain";
  const tone = moving ? "text-timeline-accent" : CREW_GLYPH[crew.state].tone;
  return <Icon name={icon} aria-hidden className={cn("size-4", tone)} />;
}

/**
 * A task in the Overview: it opens the task in Tasks, and its crew thread, beside the Captain,
 * from the end of the row.
 */
export function TaskRow({ task }: { task: CaptainTaskItem }) {
  const navigate = useBbNavigate();
  const { crew } = task;
  const role = crew?.role ?? "Crew";
  const status = task.ready ? "Ready to ship" : (STATUS_LABEL[task.status] ?? task.status);
  const onCaptain = taskWaitingOn(task) === "captain";
  const crewStatus = onCaptain ? "waiting on Captain" : crew ? CREW_LABEL[crew.state] : "";
  const sub = crew === null ? status : `${status} · ${role} ${crewStatus}`;
  const destination = taskLink(task.key, task.taskUrl);
  const tooltip = [`${task.key} ${task.title}`, `${sub}${waitingLine(task)}`, task.report]
    .filter(Boolean)
    .join("\n");
  const going = useContinue(crew?.threadId ?? "");
  return (
    <li
      className={cn(
        "group/task @container/task flex min-w-0 flex-wrap items-center",
        // A finger-sized Continue fills its row, so keep it off the next one's.
        crew?.state === "stopped" && "max-md:py-0.75 pointer-coarse:py-0.75",
      )}
    >
      <Item
        asChild
        size="xs"
        className={cn(
          TAP,
          "max-md:min-h-11 min-w-0 flex-1 flex-nowrap items-center text-start no-underline",
        )}
      >
        {/* The link's own title names where it opens, and TaskUrlLink adds the app shortcut to it. */}
        <TaskLink
          href={destination}
          title={taskOpenTitle(task, destination) ?? tooltip}
          aria-description={sub}
        >
          <span className="flex shrink-0" title={sub}>
            <TaskGlyph task={task} />
          </span>
          <span
            title={tooltip}
            className="min-w-0 flex-1 truncate leading-5 text-foreground [unicode-bidi:plaintext]"
          >
            {task.title}
          </span>
          {/* Its place on a phone, or in the narrowest panel, goes to the title. */}
          <span className="shrink-0 font-mono text-2xs text-muted-foreground tabular-nums max-md:sr-only @max-2xs/task:sr-only">
            {task.key}
          </span>
        </TaskLink>
      </Item>
      {crew === null ? null : (
        // Button takes no title, so this wrapper gives the button the row's tooltip.
        <span title={tooltip} className="flex shrink-0">
          <TapButton
            aria-label={`Open ${task.key}'s ${role} thread, ${crewStatus}`}
            className="h-7 min-w-7 px-1.5 text-xs font-normal text-muted-foreground tabular-nums"
            onClick={() => navigate.toThread(crew.threadId, { split: true })}
          >
            {isWaitingOnShip(task) ? null : <CrewClock crew={crew} compact />}
            {/* With no clock to press, an arrow, which a pointer brings out of a quiet list. */}
            <Icon
              name="ArrowUpRight"
              aria-hidden
              className="hidden size-4 only:block pointer-fine:opacity-0 pointer-fine:group-focus-within/task:opacity-100 pointer-fine:group-hover/task:opacity-100"
            />
          </TapButton>
        </span>
      )}
      {crew?.state === "stopped" ? (
        <>
          <ContinueButton {...going} label={`Continue ${task.key}'s ${role} thread`} />
          <ContinueError error={going.error} />
        </>
      ) : null}
    </li>
  );
}

const GLYPH_ARCS: Record<string, { tone: string; path?: string }> = {
  in_progress: { tone: "text-attention", path: "M8 8 L8 3.5 A4.5 4.5 0 0 1 12.5 8 Z" },
  in_review: { tone: "text-timeline-accent", path: "M8 8 L8 3.5 A4.5 4.5 0 1 1 3.5 8 Z" },
};

/**
 * A task's status in Tasks' own glyphs: a dashed ring for backlog, a ring for
 * todo, a quarter for in progress, three quarters for in review. Ready to ship
 * shows the merge mark the ship ask uses.
 */
export function TaskStatusGlyph(props: { status: string; ready: boolean; size?: "sm" | "md" }) {
  const { status, ready, size = "md" } = props;
  const sizeClass = size === "sm" ? "size-3.5" : "size-4";
  const box = cn("flex shrink-0 items-center justify-center", sizeClass);
  if (ready) {
    return (
      <span className={box}>
        <Icon name="GitMerge" aria-hidden className={cn(sizeClass, "text-success")} />
      </span>
    );
  }
  const arc = GLYPH_ARCS[status];
  return (
    <span className={box}>
      <svg
        viewBox="0 0 16 16"
        aria-hidden
        className={cn(sizeClass, arc?.tone ?? "text-muted-foreground")}
      >
        <circle
          cx="8"
          cy="8"
          r="6"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.5"
          strokeDasharray={status === "backlog" ? "2 2.2" : undefined}
        />
        {arc?.path ? <path d={arc.path} fill="currentColor" /> : null}
      </svg>
    </span>
  );
}
