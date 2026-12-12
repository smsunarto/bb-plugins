import { Button, CompactButton } from "@bb-plugins/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@bb-plugins/ui/dropdown-menu";
import { Item } from "@bb-plugins/ui/item";
import { surface } from "@bb-plugins/ui/surface";
import { cn } from "@bb-plugins/ui/utils";
import { experimental_Icon as Icon, UrlLink, useBbNavigate } from "@get-bb/plugin-sdk/app";
import type { RefCallback } from "react";
import { crewWaitingOn } from "../contract/queue.ts";
import { type CaptainTaskItem, type CrewState, isWaitingOnShip } from "../contract/rpc.ts";
import {
  isGithubCompareUrl,
  sourceControlLinkTitle,
  type ShipPullRequestLink,
} from "../contract/ship.ts";
import { TAP, TEXT_ACTION_PRESS } from "./banner-tokens.ts";
import { CrewClock } from "./elapsed.tsx";
import { GithubPrLink, githubPrLinkName } from "./ship-links-card.tsx";

export const CREW_LABEL: Readonly<Record<CrewState, string>> = {
  working: "working",
  "needs-input": "needs input",
  errored: "errored",
  idle: "idle",
};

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
export type ActiveTaskState = { label: string; full: string; tone: ActiveTaskTone };

export const ACTIVE_TONE_CLASS: Readonly<Record<ActiveTaskTone, string>> = {
  active: "text-timeline-accent",
  warning: "text-warning-text",
  destructive: "text-destructive",
  success: "text-success-foreground",
  muted: "text-muted-foreground",
};

export function activeWorkTasks(tasks: readonly CaptainTaskItem[] | undefined): CaptainTaskItem[] {
  return tasks === undefined
    ? []
    : tasks.filter((task) => task.status === "in_progress" || task.status === "in_review");
}

export function formatActiveTaskState(task: CaptainTaskItem): ActiveTaskState {
  if (isWaitingOnShip(task)) return { label: "Ready", full: "Waiting on ship", tone: "success" };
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
        return crewWaitingOn(crew) === "captain"
          ? { label: "Needs Captain", full: `${role} waiting on Captain`, tone: "active" }
          : { label: "Idle", full: `${role} idle`, tone: "muted" };
    }
  }
  const label = task.status === "in_review" ? "In review" : "In progress";
  return { label, full: label, tone: "muted" };
}

export function taskUrl(key: string): string {
  return `/plugins/scott-tasks/tasks/task/${encodeURIComponent(key)}`;
}

function taskWaitingOn(task: CaptainTaskItem): "user" | "captain" | null {
  if (task.crew === null) return null;
  const on = crewWaitingOn(task.crew);
  return on === "captain" && isWaitingOnShip(task) ? null : on;
}

function waitingLine(task: CaptainTaskItem): string {
  const on = taskWaitingOn(task);
  if (on === "user") return "\nBlocked on you: it waits on a bb question or approval";
  if (on === "captain") return "\nReported; waiting on the Captain's next step";
  return "";
}

function crewStatusIcon(
  task: CaptainTaskItem,
  crew: NonNullable<CaptainTaskItem["crew"]>,
  banner: boolean,
): string {
  if (banner && isWaitingOnShip(task)) return "GitMerge";
  if (taskWaitingOn(task) === "captain") return "Clock";
  if (banner && crew.state === "working" && crew.role === "Review") return "Eye";
  return CREW_GLYPH[crew.state].icon;
}

const ROW_PR_LINK =
  "inline-flex h-5 shrink-0 items-center justify-center rounded-md px-1.5 font-mono text-2xs whitespace-nowrap text-muted-foreground tabular-nums no-underline outline-none hover:text-foreground focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring";

// Container-width thresholds for banner rows so the key stays whole and the title keeps >= 10ch.
const NARROW = {
  hideOverflow: "@max-[25rem]:hidden",
  overflowGoneEdge: "@max-[25rem]:me-1.5",
  shortPr: "@max-[22rem]:hidden",
  iconOnly: "@max-[21rem]:hidden",
  iconOnlySrOnly: "@max-[21rem]:sr-only",
  crewGlyph: "@min-[21rem]:hidden",
  leadGlyphBesideCrew: "@max-[21rem]:hidden",
  tightEdge: "@max-[21rem]:pe-0",
  tightControl: "@max-[21rem]:me-0",
} as const;

const rowPrLinkNames = (pr: ShipPullRequestLink) => ({
  "aria-label": `PR #${pr.number} on GitHub`,
  title: githubPrLinkName(pr.number),
});

function RowPrLinks({
  first,
  prs,
}: {
  first: ShipPullRequestLink;
  prs: readonly ShipPullRequestLink[];
}) {
  const rest = prs.slice(1);
  const more = rest.length;
  const overflowLabel =
    more === 0
      ? ""
      : `+${more} more ${more === 1 ? "PR" : "PRs"}: ${rest.map((pr) => `#${pr.number}`).join(", ")}`;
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
          more === 0 ? "me-1.5" : cn("me-0.5", NARROW.overflowGoneEdge),
        )}
      >
        <Icon name="GitPullRequest" aria-hidden className="me-1 size-3 shrink-0 max-sm:hidden" />
        <span>
          <span className={NARROW.shortPr}>{"PR "}</span>#{first.number}
        </span>
      </GithubPrLink>
      {more === 0 ? null : (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <CompactButton
              type="button"
              size="xs"
              variant="plain"
              aria-label={overflowLabel}
              title={overflowLabel}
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
                  <Icon
                    name="GitPullRequest"
                    aria-hidden
                    className="size-4 text-muted-foreground"
                  />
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
      )}
    </>
  );
}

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
        name={crewStatusIcon(task, crew, true)}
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
  openCrew,
}: {
  task: CaptainTaskItem;
  divider: boolean;
  rowRef?: RefCallback<HTMLElement>;
  openCrew: (() => void) | undefined;
}) {
  const crew = task.crew;
  const waitingOnShip = isWaitingOnShip(task);
  const state = formatActiveTaskState(task);
  const change = waitingOnShip ? (task.sourceControl ?? null) : null;
  const opens =
    change === null ? "" : `\n${sourceControlLinkTitle(change, !isGithubCompareUrl(change.href))}`;
  const prs = waitingOnShip ? (task.pullRequests ?? []) : [];
  const firstPr = prs[0] ?? null;
  const crowded = crew !== null && firstPr !== null;
  const endPad = firstPr !== null ? "pe-1.5" : crew !== null ? "max-sm:pe-2" : "pe-3";
  return (
    <li
      ref={rowRef}
      className={cn("@container flex min-w-0 items-center", divider && surface.divider)}
    >
      <UrlLink
        href={change?.href ?? taskUrl(task.key)}
        title={`${task.key} ${task.title}\n${state.full}${waitingLine(task)}${opens}`}
        className={cn(
          TAP,
          surface.bannerHover,
          "flex min-w-min flex-1 items-center gap-1.5 px-3 py-1.5 text-xs no-underline pointer-coarse:min-w-min outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring max-sm:ps-2.5",
          endPad,
          crowded && NARROW.tightEdge,
        )}
      >
        <span className={cn("flex shrink-0", crew !== null && NARROW.leadGlyphBesideCrew)}>
          <TaskStatusGlyph status={task.status} ready={task.ready} size="sm" />
        </span>
        <span
          data-testid="captain-task-row-line"
          className="flex min-w-0 flex-1 items-baseline gap-1.5 whitespace-nowrap"
        >
          <span className="shrink-0 font-mono text-2xs text-muted-foreground tabular-nums">
            {task.key}
          </span>
          <span className="w-0 min-w-[10ch] flex-1 truncate text-left leading-4 text-foreground [unicode-bidi:plaintext]">
            {task.title}
          </span>
        </span>
        {crew === null ? (
          <span
            title={state.full}
            className={cn(
              "ms-2 shrink-0 text-2xs whitespace-nowrap",
              ACTIVE_TONE_CLASS[state.tone],
              NARROW.iconOnlySrOnly,
            )}
          >
            {state.label}
          </span>
        ) : null}
      </UrlLink>
      {crew === null ? null : (
        <RowCrewButton task={task} crew={crew} crowded={crowded} onOpen={openCrew!} />
      )}
      {firstPr === null ? null : <RowPrLinks first={firstPr} prs={prs} />}
    </li>
  );
}

function overviewTooltip(task: CaptainTaskItem, crewState: string | null, role: string): string {
  const status = task.ready ? "Ready to ship" : (STATUS_LABEL[task.status] ?? task.status);
  const sub = crewState === null ? status : `${status} · ${role} ${crewState}`;
  return `${task.key} ${task.title}\n${sub}${waitingLine(task)}`;
}

/** One task row shared by Overview and the Captain banner. */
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
  const crew = task.crew;
  const openCrew = crew === null ? undefined : () => navigate.toThread(crew.threadId);
  if (variant === "banner") {
    return <BannerTaskRow task={task} divider={divider} rowRef={rowRef} openCrew={openCrew} />;
  }
  const role = crew?.role ?? "Crew";
  const onCaptain = taskWaitingOn(task) === "captain";
  const crewState =
    crew === null ? null : onCaptain ? "waiting on Captain" : CREW_LABEL[crew.state];
  const tooltip = overviewTooltip(task, crewState, role);
  const crewTone = onCaptain ? "text-timeline-accent" : crew ? CREW_GLYPH[crew.state].tone : "";
  return (
    <li ref={rowRef} className="flex min-w-0 items-center">
      <Item
        asChild
        size="xs"
        className={cn(TAP, "min-w-0 flex-1 flex-nowrap items-center text-start no-underline")}
      >
        <a href={taskUrl(task.key)} title={tooltip}>
          <TaskStatusGlyph status={task.status} ready={task.ready} />
          <span className="min-w-0 flex-1 truncate leading-5 text-foreground">
            <span className="text-muted-foreground tabular-nums">{task.key}</span>{" "}
            <span className="[unicode-bidi:plaintext]">{task.title}</span>
          </span>
        </a>
      </Item>
      {crew === null || isWaitingOnShip(task) ? null : (
        <CrewClock crew={crew} className="shrink-0 ps-1 text-xs leading-5 text-muted-foreground" />
      )}
      {crew === null ? null : (
        <span title={tooltip} className="me-1 flex shrink-0">
          <Button
            type="button"
            size="icon"
            variant="ghost"
            aria-label={`Open ${task.key}'s ${role} thread, ${crewState}`}
            className={cn(TAP, "size-8", crewTone)}
            onClick={openCrew}
          >
            <Icon name={crewStatusIcon(task, crew, false)} aria-hidden className="size-4" />
          </Button>
        </span>
      )}
    </li>
  );
}

const GLYPH_STYLE: Readonly<Record<string, { tone: string; path: string }>> = {
  in_progress: { tone: "text-attention", path: "M8 8 L8 3.5 A4.5 4.5 0 0 1 12.5 8 Z" },
  in_review: { tone: "text-timeline-accent", path: "M8 8 L8 3.5 A4.5 4.5 0 1 1 3.5 8 Z" },
};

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
  const style = GLYPH_STYLE[status];
  return (
    <span className={cn("flex shrink-0 items-center justify-center", sizeClass)}>
      {ready ? (
        <Icon name="GitMerge" aria-hidden className={cn(sizeClass, "text-success")} />
      ) : (
        <svg
          viewBox="0 0 16 16"
          aria-hidden
          className={cn(sizeClass, style?.tone ?? "text-muted-foreground")}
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
          {style === undefined ? null : <path d={style.path} fill="currentColor" />}
        </svg>
      )}
    </span>
  );
}
