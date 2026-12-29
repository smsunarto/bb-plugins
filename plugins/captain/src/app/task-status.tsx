import { isPlainClick } from "@bb-plugins/review-request";
import { TaskUrlLink } from "./task-url-link.tsx";
import { openTitle, taskLink } from "../contract/task-url.ts";
import { surface } from "@bb-plugins/ui/surface";
import { experimental_Icon as Icon, UrlLink, useBbNavigate } from "@get-bb/plugin-sdk/app";
import type { RefCallback } from "react";
import {
  type CaptainTaskItem,
  type CrewState,
  isAtMerge,
  isReviewed,
  isWaitingOnShip,
} from "../contract/rpc.ts";
import {
  isGithubCompareUrl,
  sourceControlLinkTitle,
  type ShipPullRequestLink,
} from "../contract/ship.ts";
import { crewWaitingOn } from "../contract/queue.ts";
import { BANNER_ACTION, BannerButton } from "./banner-dismiss.tsx";
import { FOLDED_ROW, ROW_END, ROW_GRID, RowLine } from "./banner-row.tsx";
import { TAP } from "./banner-tokens.ts";
import { GithubPrLink, githubPrLinkName } from "./ship-links-card.tsx";
import { CrewClock } from "./elapsed.tsx";
import { Continue, isStopped, StoppedGlyph } from "./stopped.tsx";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@bb-plugins/ui/dropdown-menu";
import { cn } from "@bb-plugins/ui/utils";

/** The mark of a crew thread that needs a person; any other gets a plain thread's. */
const CREW_GLYPH: Partial<Record<CrewState, { icon: string; tone: string }>> = {
  errored: { icon: "AlertTriangle", tone: "text-destructive" },
  "needs-input": { icon: "MessageQuestion", tone: "text-warning-text" },
};

const STATUS_LABEL: Readonly<Record<string, string>> = {
  in_review: "In review",
  in_progress: "In progress",
  todo: "Todo",
  backlog: "Backlog",
};

export type ActiveTaskTone = "active" | "warning" | "destructive" | "success" | "muted";

/** The steps a task goes through, one bar each. */
const PHASES = ["Plan", "Build", "Review", "Merge"] as const;

export type ActiveTaskState = {
  /** What the task waits for now, in one or two words, such as "Build" or "Needs Captain". */
  label: string;
  /** The full wording for tooltips and accessible names, such as "Implement waiting on Captain". */
  full: string;
  tone: ActiveTaskTone;
  /** The bar that is lit: whose work the label is about. */
  phase: (typeof PHASES)[number];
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
 * What a task waits for now. The Running tab's word and bars, the Overview's
 * word, and both rows' tooltips and descriptions all come from here, so they
 * agree. A phase's own name shows only while crew works on it.
 */
export function formatActiveTaskState(task: CaptainTaskItem): ActiveTaskState {
  if (isAtMerge(task))
    // "Ready" alone: the row's leading merge glyph and its PR link already say ship.
    return isWaitingOnShip(task)
      ? { label: "Ready", full: "Waiting on ship", tone: "success", phase: "Merge" }
      : {
          label: "Merge",
          full: "You answered Ship, Captain is merging",
          tone: "success",
          phase: "Merge",
        };
  const { crew } = task;
  const findings = task.review === "findings";
  if (crew === null) return findings ? foundSomething("waiting on Captain") : statusAlone(task);
  const role = crew.role ?? "Crew";
  const phase = crewPhase(task, findings || role === "Review");
  switch (crew.state) {
    case "needs-input":
      return { label: "Needs you", full: `${role} needs input`, tone: "warning", phase };
    case "errored":
      return { label: "Errored", full: `${role} errored`, tone: "destructive", phase };
    case "stopped":
      return {
        label: "Stopped",
        full: `${role} stopped until you continue it`,
        tone: "muted",
        phase,
      };
    case "working":
      if (role === "Review") return { label: phase, full: "Review running", tone: "active", phase };
      if (findings) return foundSomething(`${role} working on it`);
      if (task.ready)
        return { label: "Updating", full: `${role} updating the change`, tone: "active", phase };
      return { label: phase, full: `${role} working`, tone: "active", phase };
    case "idle": {
      // It reported since it was last told: the Captain holds the next move.
      const reported = crewWaitingOn(crew) === "captain";
      if (findings) return foundSomething(reported ? "waiting on Captain" : `${role} idle`);
      return reported
        ? { label: "Needs Captain", full: `${role} waiting on Captain`, tone: "active", phase }
        : { label: "Idle", full: `${role} idle`, tone: "muted", phase };
    }
  }
}

/** How far a task with crew is: at its review, past a review that passed, or before one. */
const crewPhase = (task: CaptainTaskItem, atReview: boolean): ActiveTaskState["phase"] => {
  if (atReview) return "Review";
  if (task.ready) return "Merge";
  return task.crew?.role === "Plan" ? "Plan" : "Build";
};

/** With no crew, all there is to say is its status. */
const statusAlone = ({ status }: CaptainTaskItem): ActiveTaskState =>
  status === "in_review"
    ? { label: "In review", full: "In review", tone: "muted", phase: "Review" }
    : { label: "In progress", full: "In progress", tone: "muted", phase: "Build" };

/** A review's findings stand, and who has the next step. */
const foundSomething = (next: string): ActiveTaskState => ({
  label: "Findings",
  full: `Review found something, ${next}`,
  tone: "active",
  phase: "Review",
});

/**
 * A row's one control: it covers the whole row, so what is drawn over it is text, and a control
 * beside it stands in front with `ROW_FRONT`.
 */
const ROW_LINK = cn(
  "no-underline outline-none after:absolute after:inset-0 after:content-['']",
  "focus-visible:after:outline-2 focus-visible:after:-outline-offset-2 focus-visible:after:outline-ring focus-visible:after:outline-solid",
);
const ROW_FRONT = "relative z-1";

/**
 * A row that opens its crew thread beside the Captain. A new tab, and bb's own
 * Ctrl-click, come from the href.
 */
function CrewLink({
  threadId,
  className,
  children,
  ...props
}: Omit<React.ComponentProps<"a">, "href" | "onClick"> & { threadId: string }) {
  const navigate = useBbNavigate();
  return (
    <a
      {...props}
      href={navigate.experimental_threadHref(threadId)}
      className={cn(ROW_LINK, className)}
      onClick={(event) => {
        if (!isPlainClick(event)) return;
        event.preventDefault();
        navigate.toThread(threadId, { split: true });
      }}
    >
      {children}
    </a>
  );
}

/** What a row with crew says of itself on hover, and that it opens a chat. */
const opensThread = (crew: NonNullable<CaptainTaskItem["crew"]>) =>
  `Opens the ${crew.role ?? "crew"} thread`;

/**
 * Who a task's crew waits on. A task at its merge waits on that, not on the Captain,
 * even though its crew reported and sits idle.
 */
function taskWaitingOn(task: CaptainTaskItem): "user" | "captain" | null {
  if (task.crew === null) return null;
  const on = crewWaitingOn(task.crew);
  return on === "captain" && isAtMerge(task) ? null : on;
}

function bannerCrewIcon(task: CaptainTaskItem, crew: NonNullable<CaptainTaskItem["crew"]>): string {
  if (isAtMerge(task)) return "GitMerge";
  if (taskWaitingOn(task) === "captain") return "Clock";
  if (crew.state === "working") return crew.role === "Review" ? "Eye" : "Play";
  return CREW_GLYPH[crew.state]?.icon ?? "MessageSquare";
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
 * compact `+N` menu of named links, which a narrow row leaves out.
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
        className={cn(BANNER_ACTION, ROW_PR_LINK, ROW_FRONT)}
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
          className={cn(ROW_PR_LINK, ROW_FRONT, "ms-0.5 font-normal @max-lg:hidden")}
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

/**
 * Four short bars, the one its state is about lit, and that state in words. The bars before it are
 * dimmer than the quietest lit one, which has their color.
 */
function PhaseTrack({ state }: { state: ActiveTaskState }) {
  const phase = PHASES.indexOf(state.phase);
  const moving = state.tone === "active" || state.tone === "success";
  return (
    <span
      className={cn(
        "flex min-w-0 items-center gap-2.5 text-xs @max-sm:gap-1.5 @2xl:w-full",
        moving ? "text-foreground" : ACTIVE_TONE_CLASS[state.tone],
      )}
    >
      <span aria-hidden className="flex shrink-0 gap-0.75">
        {PHASES.map((name, index) => (
          <span
            key={name}
            className={cn(
              "h-0.75 w-3 rounded-full @max-sm:w-2",
              index === phase
                ? "bg-current"
                : index < phase
                  ? "bg-muted-foreground/50"
                  : "bg-(--surface-selected)",
            )}
          />
        ))}
      </span>
      <span className="min-w-0 truncate">{state.label}</span>
    </span>
  );
}

/** The room "Needs Captain" takes beside the bars. */
const RUNNING_GRID = cn(ROW_GRID, "[--fact:9.75rem] max-md:[--fact:10.75rem]");

/**
 * A task under way in the banner: what it waits for, and how long this stretch has taken. The row
 * opens its crew thread beside the Captain. Without one it is text, but for a task that only waits
 * to ship, which opens its change.
 */
export function RunningRow(props: {
  task: CaptainTaskItem;
  divider: boolean;
  folded: boolean;
  rowRef?: RefCallback<HTMLElement>;
}) {
  const { task, divider, folded, rowRef } = props;
  const { crew } = task;
  const state = formatActiveTaskState(task);
  const change = crew === null && task.ready ? (task.sourceControl ?? null) : null;
  const about = `${task.key} ${task.title}\n${state.full}${waitingLine(task)}`;
  const prs = isReviewed(task) ? (task.pullRequests ?? []) : [];
  const firstPr = prs[0] ?? null;
  const grid = cn(TAP, RUNNING_GRID);
  const line = (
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
      fact={<PhaseTrack state={state} />}
    />
  );
  return (
    <li
      ref={rowRef}
      hidden={folded}
      className={cn(
        "relative isolate flex min-w-0 items-stretch pe-2 @2xl:col-span-full @2xl:grid @2xl:grid-cols-subgrid",
        (crew !== null || change !== null) && surface.bannerHover,
        divider && surface.divider,
        folded && FOLDED_ROW,
      )}
    >
      {crew !== null ? (
        <CrewLink
          threadId={crew.threadId}
          title={`${about}\n${opensThread(crew)}`}
          aria-description={`${state.full}. ${opensThread(crew)}`}
          className={grid}
        >
          {line}
        </CrewLink>
      ) : change !== null ? (
        <UrlLink
          href={change.href}
          title={`${about}\n${sourceControlLinkTitle(change, !isGithubCompareUrl(change.href))}`}
          aria-description={state.full}
          className={cn(ROW_LINK, grid)}
        >
          {line}
        </UrlLink>
      ) : (
        <span title={about} className={grid}>
          {line}
        </span>
      )}
      {/* In a wide pane the widest one sizes them all, so the lanes before it line up. */}
      <span className={ROW_END}>
        {firstPr === null ? null : <RowPrLinks first={firstPr} prs={prs} />}
        {crew === null || isAtMerge(task) ? null : (
          <CrewClock crew={crew} compact className={cn(CLOCK, "px-1.5")} />
        )}
      </span>
    </li>
  );
}

const CLOCK = "text-xs whitespace-nowrap text-muted-foreground tabular-nums";

/** What an Overview row leads with: the state its group is named for, or what sets it apart there. */
function TaskGlyph({ task }: { task: CaptainTaskItem }) {
  const { crew } = task;
  const group = taskGroup(task);
  if (group === "stopped") return <StoppedGlyph className="size-4" />;
  if (crew === null || isAtMerge(task))
    return <TaskStatusGlyph status={task.status} ready={task.ready} />;
  // Idle crew is the Captain's to move, whether or not it has reported.
  const icon = crew.state === "idle" ? "Clock" : bannerCrewIcon(task, crew);
  const moving = crew.state === "working" || taskWaitingOn(task) === "captain";
  const tone = moving
    ? "text-timeline-accent"
    : (CREW_GLYPH[crew.state]?.tone ?? "text-muted-foreground");
  return <Icon name={icon} aria-hidden className={cn("size-4", tone)} />;
}

/** The groups whose heading already says what each of their tasks waits for. */
const NAMED_BY_GROUP: ReadonlySet<TaskGroup> = new Set(["ready", "stopped", "todo", "parked"]);

/**
 * A task in the Overview. Its row opens its crew thread beside the Captain, or without one the
 * task itself.
 */
export function TaskRow({ task }: { task: CaptainTaskItem }) {
  const { crew } = task;
  const state = formatActiveTaskState(task);
  const status = isWaitingOnShip(task)
    ? "Ready to ship"
    : (STATUS_LABEL[task.status] ?? task.status);
  const said = isAtMerge(task)
    ? !isWaitingOnShip(task)
    : crew !== null || task.review === "findings";
  const sub = said ? `${status} · ${state.full}` : status;
  const word = NAMED_BY_GROUP.has(taskGroup(task)) ? null : state.label;
  const destination = taskLink(task.key, task.taskUrl);
  const about = [`${task.key} ${task.title}`, `${sub}${waitingLine(task)}`, task.report]
    .filter(Boolean)
    .join("\n");
  const row = cn(
    TAP,
    "flex min-w-0 flex-1 items-center gap-2 px-2.5 py-2 text-start text-sm no-underline after:rounded-md",
  );
  const line = (
    <>
      <span className="flex shrink-0">
        <TaskGlyph task={task} />
      </span>
      <span className="min-w-0 flex-1 truncate leading-5 text-foreground [unicode-bidi:plaintext]">
        {task.title}
      </span>
      {/* Its place on a phone, or in a narrow panel, goes to the title. */}
      <span className="max-w-[14ch] min-w-0 truncate font-mono text-2xs text-muted-foreground tabular-nums max-md:sr-only @max-md/task:sr-only">
        {task.key}
      </span>
      {word === null ? null : (
        <span className="min-w-22 shrink-0 text-end text-xs whitespace-nowrap text-muted-foreground max-md:min-w-26">
          {word}
        </span>
      )}
    </>
  );
  return (
    <li
      className={cn(
        "@container/task relative isolate flex min-w-0 flex-wrap items-center rounded-md",
        (crew !== null || destination !== null) && "hover:bg-state-hover",
        // A finger-sized Continue fills its row, so keep it off the next one's.
        crew?.state === "stopped" && "max-md:py-0.75 pointer-coarse:py-0.75",
      )}
    >
      {crew !== null ? (
        <CrewLink
          threadId={crew.threadId}
          title={`${about}\n${opensThread(crew)}`}
          aria-description={`${sub}. ${opensThread(crew)}`}
          className={row}
        >
          {line}
        </CrewLink>
      ) : destination !== null ? (
        // TaskUrlLink adds the app shortcut to where the title says it opens.
        <TaskUrlLink
          href={destination}
          title={`${about}\n${openTitle(task.key, destination)}`}
          aria-description={sub}
          className={cn(ROW_LINK, row)}
        >
          {line}
        </TaskUrlLink>
      ) : (
        <span title={about} aria-description={sub} className={row}>
          {line}
        </span>
      )}
      {word === null ? null : (
        // Its lane stays on a row with no clock, so the words line up. A phone's panel has room
        // for the title or for this.
        <span className="@max-sm/task:hidden flex min-w-16 shrink-0 max-md:min-w-18 justify-end pe-2.5">
          {crew === null || isAtMerge(task) ? null : (
            <CrewClock crew={crew} compact className={CLOCK} />
          )}
        </span>
      )}
      {crew?.state === "stopped" ? (
        <Continue
          key={crew.threadId}
          threadId={crew.threadId}
          label={`Continue ${task.key}'s ${crew.role ?? "Crew"} thread`}
          className={cn(ROW_FRONT, "me-2.5")}
        />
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
