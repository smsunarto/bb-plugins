import { openTitle, taskLink } from "../contract/task-url.ts";
import { surface } from "@bb-plugins/ui/surface";
import { experimental_Icon as Icon, UrlLink, useBbNavigate } from "@get-bb/plugin-sdk/app";
import type { RefCallback } from "react";
import { type CaptainTaskItem, type CrewState, isWaitingOnShip } from "../contract/rpc.ts";
import {
  isGithubCompareUrl,
  sourceControlLinkTitle,
  type ShipPullRequestLink,
} from "../contract/ship.ts";
import { crewWaitingOn } from "../contract/queue.ts";
import { TAP, TEXT_ACTION_PRESS } from "./banner-tokens.ts";
import { GithubPrLink, githubPrLinkName } from "./ship-links-card.tsx";
import { CrewClock } from "./elapsed.tsx";
import { Button, CompactButton } from "@bb-plugins/ui/button";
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
  idle: "idle",
};

/** The crew button's glyph: a warning for a crew that errored or needs input, else a thread. */
export const CREW_GLYPH: Readonly<Record<CrewState, { icon: string; tone: string }>> = {
  errored: { icon: "AlertTriangle", tone: "text-destructive" },
  "needs-input": { icon: "MessageQuestion", tone: "text-warning-text" },
  working: { icon: "MessageSquare", tone: "text-muted-foreground" },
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

/** Tasks currently under way (in progress or in review), preserved in server rank order. */
export function activeWorkTasks(tasks: readonly CaptainTaskItem[] | undefined): CaptainTaskItem[] {
  if (tasks === undefined) return [];
  return tasks.filter((task) => task.status === "in_progress" || task.status === "in_review");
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

function TaskLink({
  href,
  ...props
}: Omit<React.ComponentProps<typeof UrlLink>, "href"> & { href: string | null }) {
  return href ? <UrlLink {...props} href={href} /> : <span {...props} />;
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

/**
 * The glyph a banner crew button shows in place of its label on an icon-only
 * row, the row's one status mark there. A running review gets its own eye, so
 * "Reviewing" and "Working" still differ once both labels and the leading
 * task glyph are gone.
 */
function bannerCrewIcon(task: CaptainTaskItem, crew: NonNullable<CaptainTaskItem["crew"]>): string {
  if (isWaitingOnShip(task)) return "GitMerge";
  if (taskWaitingOn(task) === "captain") return "Clock";
  if (crew.state === "working" && crew.role === "Review") return "Eye";
  return CREW_GLYPH[crew.state].icon;
}

/** Who the crew waits on, said in a row's tooltip; empty when it waits on no one. */
function waitingLine(task: CaptainTaskItem): string {
  const on = taskWaitingOn(task);
  if (on === "user") return "\nBlocked on you: it waits on a bb question or approval";
  if (on === "captain") return "\nReported; waiting on the Captain's next step";
  return "";
}

/** The row link's end padding: room for its trailing state label, or a tighter edge before a control. */
function rowLinkEndPadding(hasCrew: boolean, hasPr: boolean): string {
  if (hasPr) return "pe-1.5";
  return hasCrew ? "max-sm:pe-2" : "pe-3";
}

const ROW_PR_LINK =
  "inline-flex h-5 shrink-0 items-center justify-center rounded-md px-1.5 font-mono text-2xs whitespace-nowrap text-muted-foreground tabular-nums no-underline outline-none hover:text-foreground focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring";

/**
 * How a banner row gives way as it narrows, by the row's own width (the row is
 * an `@container`), so the title always keeps its first ten characters. Sized
 * for bb's touch type scale (14px titles, 11px keys) and a 14-character key:
 * 1. below 25rem the `+N` PR menu goes (the row still opens the change, which lists every PR);
 * 2. below 22rem the PR link reads `#1234`, not `PR #1234`;
 * 3. below 21rem the state shows only its glyph, its label in the tooltip and
 *    name. A row with a crew drops its leading glyph there, so the crew
 *    button's glyph is the row's one status mark; with a PR link too, it also
 *    drops the gaps beside its 44px controls, so the crew button stays.
 * Above 21rem the crew button shows no glyph: the row's leading glyph is the
 * row's one mark, and the button says the crew state in its label and tone.
 * Every step keeps 44px touch targets and the whole key;
 * oneline-layout.test.tsx measures it in Chromium.
 */
const NARROW = {
  hideOverflow: "@max-[25rem]:hidden",
  overflowGoneEdge: "@max-[25rem]:me-1.5",
  shortPr: "@max-[22rem]:hidden",
  iconOnly: "@max-[21rem]:hidden",
  iconOnlySrOnly: "@max-[21rem]:sr-only",
  /** The crew button's glyph, shown only once the row is icon-only. */
  crewGlyph: "@min-[21rem]:hidden",
  /** A row with a crew, icon-only: the crew button's glyph stands in for the row's own. */
  leadGlyphBesideCrew: "@max-[21rem]:hidden",
  tightEdge: "@max-[21rem]:pe-0",
  tightControl: "@max-[21rem]:me-0",
} as const;

/**
 * A waiting-on-ship row's GitHub PRs, the row's last controls: siblings of
 * the row link, so each is its own focus stop and a click never opens the
 * row's change too, and at the end so they line up whether or not a crew
 * control sits before them. The first PR is a link; any others sit behind a
 * compact `+N` menu of named links. They never shrink; see NARROW for how
 * they give way on a narrow row.
 */
function RowPrLinks({
  first,
  prs,
}: {
  first: ShipPullRequestLink;
  prs: readonly ShipPullRequestLink[];
}) {
  const rest = prs.slice(1);
  return (
    <>
      <GithubPrLink
        pr={first}
        {...rowPrLinkNames(first)}
        data-testid="captain-task-pr-link"
        className={cn(
          TAP,
          surface.bannerHover,
          TEXT_ACTION_PRESS,
          ROW_PR_LINK,
          rest.length === 0 ? "me-1.5" : cn("me-0.5", NARROW.overflowGoneEdge),
        )}
      >
        <Icon name="GitPullRequest" aria-hidden className="me-1 size-3 shrink-0 max-sm:hidden" />
        {/* One flex item, so the space after "PR" survives. */}
        <span>
          <span className={NARROW.shortPr}>{"PR "}</span>#{first.number}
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
function rowPrLinkNames(pr: ShipPullRequestLink) {
  return { "aria-label": `PR #${pr.number} on GitHub`, title: githubPrLinkName(pr.number) };
}

/** `+N` opening every candidate PR as its own named link, a drawer on phones. */
function RowPrOverflow({ prs, more }: { prs: readonly ShipPullRequestLink[]; more: number }) {
  const label = `${more} more ${more === 1 ? "PR" : "PRs"}: ${prs
    .slice(1)
    .map((pr) => `#${pr.number}`)
    .join(", ")}`;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <CompactButton
          type="button"
          size="xs"
          variant="plain"
          aria-label={`+${label}`}
          title={`+${label}`}
          data-testid="captain-task-pr-overflow"
          className={cn(
            TAP,
            surface.bannerHover,
            TEXT_ACTION_PRESS,
            ROW_PR_LINK,
            "me-1.5 font-normal",
            NARROW.hideOverflow,
          )}
        >
          +{more}
        </CompactButton>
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
 * A banner row's crew control: the state's short label and clock in the
 * state's tone, opening the crew thread. On an icon-only row the state's glyph
 * replaces them and the row's leading glyph goes, so the row shows its state
 * once. Its name and tooltip start with the visible label (or, when the row
 * is icon-only, the label the glyph stands for), so voice control finds it;
 * the tooltip, also its description, adds the full wording.
 */
function RowCrewButton({
  task,
  crew,
  crowded,
  onOpen,
}: {
  task: CaptainTaskItem;
  crew: NonNullable<CaptainTaskItem["crew"]>;
  crowded: boolean;
  onOpen: () => void;
}) {
  const role = crew.role ?? "Crew";
  const state = formatActiveTaskState(task);
  const name = `${state.label}: open ${task.key}'s ${role} thread`;
  return (
    <CompactButton
      type="button"
      size="xs"
      variant="ghost"
      aria-label={name}
      title={`${name} · ${state.full}${waitingLine(task).replace("\n", " · ")}`}
      className={cn(
        TAP,
        surface.bannerHover,
        "me-1.5 min-w-0 shrink gap-1 px-1.5 text-2xs font-normal whitespace-nowrap focus-visible:ring-inset",
        ACTIVE_TONE_CLASS[state.tone],
        crowded && NARROW.tightControl,
      )}
      onClick={onOpen}
    >
      <Icon
        name={bannerCrewIcon(task, crew)}
        aria-hidden
        className={cn("size-3 shrink-0", NARROW.crewGlyph)}
      />
      <span className={cn("min-w-0 truncate", NARROW.iconOnly)}>{state.label}</span>
      {isWaitingOnShip(task) ? null : (
        <CrewClock crew={crew} compact className={cn("opacity-75", NARROW.iconOnly)} />
      )}
    </CompactButton>
  );
}

function BannerTaskRow({
  task,
  divider,
  rowRef,
  onOpenCrew,
}: {
  task: CaptainTaskItem;
  divider: boolean;
  rowRef?: RefCallback<HTMLElement>;
  onOpenCrew: (threadId: string) => void;
}) {
  const crew = task.crew;
  const state = formatActiveTaskState(task);
  const toneClass = ACTIVE_TONE_CLASS[state.tone];
  const destination = taskLink(task.key, task.taskUrl);
  const waitingOnShip = isWaitingOnShip(task);
  // A task waiting on ship opens its change, as the ship ask's links card does.
  // One element either way, so a focused row keeps focus when its link arrives.
  const change = waitingOnShip ? (task.sourceControl ?? null) : null;
  const tooltip = `${change === null && task.taskUrl && destination ? openTitle(task.key, destination) + "\n" : ""}${task.key} ${task.title}\n${state.full}${waitingLine(task)}`;
  const opens =
    change === null ? "" : `\n${sourceControlLinkTitle(change, !isGithubCompareUrl(change.href))}`;
  const prs = waitingOnShip ? (task.pullRequests ?? []) : [];
  const firstPr = prs[0] ?? null;
  // A crew button and a PR link: the row that runs out of width first.
  const crowded = crew !== null && firstPr !== null;
  return (
    <li
      ref={rowRef}
      className={cn("@container flex min-w-0 items-center", divider && surface.divider)}
    >
      <TaskLink
        href={change?.href ?? destination}
        title={`${tooltip}${opens}`}
        className={cn(
          TAP,
          surface.bannerHover,
          "max-md:min-h-11 flex min-w-min flex-1 items-center gap-1.5 px-3 py-1.5 text-xs no-underline pointer-coarse:min-w-min outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring max-sm:ps-2.5",
          rowLinkEndPadding(crew !== null, firstPr !== null),
          crowded && NARROW.tightEdge,
        )}
      >
        <span className={cn("flex shrink-0", crew !== null && NARROW.leadGlyphBesideCrew)}>
          <TaskStatusGlyph status={task.status} ready={task.ready} size="sm" />
        </span>
        {/*
          One line: the key stays whole beside the title, and the title takes
          the ellipsis but keeps its first ten characters. Its width is 0 with a
          10ch floor, so the link's min-content (min-w-min, which also replaces
          TAP's 44px touch floor) is glyph, key and those ten characters; the
          controls after it give way as NARROW describes.
        */}
        <span
          data-testid="captain-task-row-line"
          className="flex min-w-0 flex-1 items-baseline gap-1.5 whitespace-nowrap"
        >
          <span
            title={task.key}
            className="max-w-[24ch] shrink-0 truncate font-mono text-2xs text-muted-foreground tabular-nums"
          >
            {task.key}
          </span>
          <span className="w-0 min-w-[10ch] flex-1 truncate text-left leading-4 text-foreground [unicode-bidi:plaintext]">
            {task.title}
          </span>
        </span>
        {crew === null ? (
          // The leading glyph says the state when the row is too narrow for this label.
          <span
            title={state.full}
            className={cn(
              "ms-2 shrink-0 text-2xs whitespace-nowrap",
              toneClass,
              NARROW.iconOnlySrOnly,
            )}
          >
            {state.label}
          </span>
        ) : null}
      </TaskLink>
      {crew === null ? null : (
        <RowCrewButton
          task={task}
          crew={crew}
          crowded={crowded}
          onOpen={() => onOpenCrew(crew.threadId)}
        />
      )}
      {firstPr === null ? null : <RowPrLinks first={firstPr} prs={prs} />}
    </li>
  );
}

/**
 * One task row shared by Overview and the Captain banner. Both open the task
 * in Tasks (in the banner, a task waiting on ship opens its change instead,
 * and links its PR on GitHub beside it)
 * and its crew thread from the trailing control; Overview keeps an
 * icon-only thread button while the banner shows a short state label (the
 * crew glyph only on an icon-only row) on one line: key, title, state, PR. The title truncates
 * first; the full state wording is in the tooltip and accessible name.
 */
export function TaskRow({
  task,
  variant = "overview",
  divider = false,
  rowRef,
}: {
  task: CaptainTaskItem;
  variant?: "overview" | "banner";
  divider?: boolean;
  rowRef?: RefCallback<HTMLElement>;
}) {
  const navigate = useBbNavigate();
  if (variant === "banner") {
    return (
      <BannerTaskRow
        task={task}
        divider={divider}
        rowRef={rowRef}
        onOpenCrew={(threadId) => navigate.toThread(threadId)}
      />
    );
  }
  const crew = task.crew;
  const role = crew?.role ?? "Crew";
  const status = task.ready ? "Ready to ship" : (STATUS_LABEL[task.status] ?? task.status);
  const onCaptain = taskWaitingOn(task) === "captain";
  const crewText =
    crew === null ? null : `${role} ${onCaptain ? "waiting on Captain" : CREW_LABEL[crew.state]}`;
  const sub = crewText === null ? status : `${status} · ${crewText}`;
  const destination = taskLink(task.key, task.taskUrl);
  const tooltip = `${task.taskUrl && destination ? openTitle(task.key, destination) + "\n" : ""}${task.key} ${task.title}\n${sub}${waitingLine(task)}`;
  return (
    <li ref={rowRef} className="flex min-w-0 items-center">
      <Item
        asChild
        size="xs"
        className={cn(
          TAP,
          "max-md:min-h-11 min-w-0 flex-1 flex-nowrap items-center text-start no-underline",
        )}
      >
        <TaskLink href={destination} title={tooltip}>
          <TaskStatusGlyph status={task.status} ready={task.ready} />
          <span className="min-w-0 flex-1 truncate leading-5 text-foreground">
            <span className="text-muted-foreground tabular-nums">{task.key}</span>{" "}
            <span className="[unicode-bidi:plaintext]">{task.title}</span>
          </span>
        </TaskLink>
      </Item>
      {crew === null || isWaitingOnShip(task) ? null : (
        <CrewClock crew={crew} className="shrink-0 ps-1 text-xs leading-5 text-muted-foreground" />
      )}
      {crew === null ? null : (
        // Button takes no title, so this wrapper gives the button the row's tooltip.
        <span title={tooltip} className="me-1 flex shrink-0">
          <Button
            type="button"
            size="icon"
            variant="ghost"
            aria-label={`Open ${task.key}'s ${role} thread, ${onCaptain ? "waiting on Captain" : CREW_LABEL[crew.state]}`}
            className={cn(
              TAP,
              "size-8",
              onCaptain ? "text-timeline-accent" : CREW_GLYPH[crew.state].tone,
            )}
            onClick={() => navigate.toThread(crew.threadId)}
          >
            <Icon
              name={onCaptain ? "Clock" : CREW_GLYPH[crew.state].icon}
              aria-hidden
              className="size-4"
            />
          </Button>
        </span>
      )}
    </li>
  );
}

/**
 * A task's status in Tasks' own glyphs: a dashed ring for backlog, a ring for
 * todo, a quarter for in progress, three quarters for in review. Ready to ship
 * shows the merge mark the ship ask uses.
 */
export function TaskStatusGlyph({
  status,
  ready,
  size = "md",
}: {
  status: string;
  ready: boolean;
  size?: "sm" | "md";
}) {
  const sizeClass = size === "sm" ? "size-3.5" : "size-4";
  const box = cn("flex shrink-0 items-center justify-center", sizeClass);
  if (ready) {
    return (
      <span className={box}>
        <Icon name="GitMerge" aria-hidden className={cn(sizeClass, "text-success")} />
      </span>
    );
  }
  const ring = (dashed: boolean) => (
    <circle
      cx="8"
      cy="8"
      r="6"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      {...(dashed ? { strokeDasharray: "2 2.2" } : {})}
    />
  );
  const tone =
    status === "in_progress"
      ? "text-attention"
      : status === "in_review"
        ? "text-timeline-accent"
        : "text-muted-foreground";
  return (
    <span className={box}>
      <svg viewBox="0 0 16 16" aria-hidden className={cn(sizeClass, tone)}>
        {ring(status === "backlog")}
        {status === "in_progress" ? (
          <path d="M8 8 L8 3.5 A4.5 4.5 0 0 1 12.5 8 Z" fill="currentColor" />
        ) : null}
        {status === "in_review" ? (
          <path d="M8 8 L8 3.5 A4.5 4.5 0 1 1 3.5 8 Z" fill="currentColor" />
        ) : null}
      </svg>
    </span>
  );
}
