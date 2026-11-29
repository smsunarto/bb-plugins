import { surface } from "@bb-plugins/ui/surface";
import { experimental_Icon as Icon, useBbNavigate } from "@get-bb/plugin-sdk/app";
import type { RefCallback } from "react";
import type { CaptainTaskItem, CrewState } from "../contract/rpc.ts";
import { TAP } from "./banner-tokens.ts";
import { Button, CompactButton } from "./components/ui/button.tsx";
import { Item } from "./components/ui/item.tsx";
import { cn } from "./lib/utils.ts";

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
  label: string;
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

/** Banner priority order: errored and needs-input first, then ready to ship, working, in review, in progress. */
function activeTaskRank(task: CaptainTaskItem): number {
  if (task.crew?.state === "errored") return 0;
  if (task.crew?.state === "needs-input") return 1;
  if (task.ready) return 2;
  if (task.crew?.state === "working") return 3;
  return task.status === "in_review" ? 4 : 5;
}

/** Tasks currently under way (in progress or in review), ordered with errored and needs-input first. */
export function activeWorkTasks(tasks: readonly CaptainTaskItem[] | undefined): CaptainTaskItem[] {
  if (tasks === undefined) return [];
  return tasks
    .filter((task) => task.status === "in_progress" || task.status === "in_review")
    .sort((a, b) => activeTaskRank(a) - activeTaskRank(b) || b.updatedAt - a.updatedAt);
}

/**
 * Concise crew / task state for one active task in the Captain banner,
 * such as "Implement working", "Review running", or "Waiting on ship".
 */
export function formatActiveTaskState(task: CaptainTaskItem): ActiveTaskState {
  const crew = task.crew;
  if (crew !== null) {
    const role = crew.role ?? "Crew";
    switch (crew.state) {
      case "needs-input":
        return { label: `${role} needs input`, tone: "warning" };
      case "errored":
        return { label: `${role} errored`, tone: "destructive" };
      case "working":
        return {
          label: role === "Review" ? "Review running" : `${role} working`,
          tone: "active",
        };
      case "idle":
        return task.ready
          ? { label: "Waiting on ship", tone: "success" }
          : { label: `${role} idle`, tone: "muted" };
    }
  }
  if (task.ready) return { label: "Waiting on ship", tone: "success" };
  if (task.status === "in_review") return { label: "In review", tone: "muted" };
  return { label: "In progress", tone: "muted" };
}

/** Route to a task in the Tasks plugin. */
export function taskUrl(key: string): string {
  return `/plugins/scott-tasks/tasks/task/${encodeURIComponent(key)}`;
}

function bannerCrewIcon(crew: NonNullable<CaptainTaskItem["crew"]>, ready: boolean) {
  const readyIdle = crew.state === "idle" && ready;
  return {
    name: readyIdle ? "GitMerge" : CREW_GLYPH[crew.state].icon,
    showOnMobile: crew.state === "errored" || crew.state === "needs-input" || readyIdle,
  };
}

function BannerTaskRow({
  task,
  divider,
  rowRef,
}: {
  task: CaptainTaskItem;
  divider: boolean;
  rowRef?: RefCallback<HTMLElement>;
}) {
  const navigate = useBbNavigate();
  const crew = task.crew;
  const role = crew?.role ?? "Crew";
  const state = formatActiveTaskState(task);
  const toneClass = ACTIVE_TONE_CLASS[state.tone];
  const tooltip = `${task.key} ${task.title}\n${state.label}`;
  const icon = crew === null ? null : bannerCrewIcon(crew, task.ready);
  return (
    <li ref={rowRef} className={cn("flex min-w-0 items-center", divider && surface.divider)}>
      <a
        href={taskUrl(task.key)}
        title={tooltip}
        className={cn(
          TAP,
          surface.bannerHover,
          "flex min-w-0 flex-1 items-center gap-1.5 px-3 py-1.5 text-xs no-underline outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring max-sm:px-2.5 max-sm:pe-2",
        )}
      >
        <TaskStatusGlyph status={task.status} ready={task.ready} size="sm" />
        <span className="flex min-w-0 flex-1 flex-col-reverse gap-0.5 sm:flex-row sm:items-center sm:gap-1.5">
          <span className="shrink-0 font-mono text-2xs leading-3.5 text-muted-foreground tabular-nums">
            {task.key}
          </span>
          <span className="min-w-0 truncate text-left leading-4 text-foreground [unicode-bidi:plaintext] sm:flex-1">
            {task.title}
          </span>
        </span>
        {crew === null ? (
          <span className={cn("ms-2 shrink-0 text-2xs whitespace-nowrap", toneClass)}>
            {state.label}
          </span>
        ) : null}
      </a>
      {crew === null || icon === null ? null : (
        <CompactButton
          type="button"
          size="xs"
          variant="ghost"
          aria-label={`Open ${task.key}'s ${role} thread, ${state.label}`}
          title={`Open ${task.key}'s ${role} thread · ${state.label}`}
          className={cn(
            TAP,
            surface.bannerHover,
            "me-1.5 shrink-0 gap-1 px-1.5 text-2xs font-normal whitespace-nowrap focus-visible:ring-inset",
            toneClass,
          )}
          onClick={() => navigate.toThread(crew.threadId)}
        >
          <Icon
            name={icon.name}
            aria-hidden
            className={cn("size-3 shrink-0", !icon.showOnMobile && "max-sm:hidden")}
          />
          <span>{state.label}</span>
        </CompactButton>
      )}
    </li>
  );
}

/**
 * One task row shared by Overview and the Captain banner. Both open the task
 * in Tasks and its crew thread from the trailing control; Overview keeps an
 * icon-only thread button while the banner pairs the shared crew glyph with the
 * active state label and stacks the key under the title on phones so long and
 * RTL titles stay readable.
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
    return <BannerTaskRow task={task} divider={divider} rowRef={rowRef} />;
  }
  const crew = task.crew;
  const role = crew?.role ?? "Crew";
  const status = task.ready ? "Ready to ship" : (STATUS_LABEL[task.status] ?? task.status);
  const crewText = crew === null ? null : `${role} ${CREW_LABEL[crew.state]}`;
  const sub = crewText === null ? status : `${status} · ${crewText}`;
  const tooltip = `${task.key} ${task.title}\n${sub}`;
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
      {crew === null ? null : (
        // Button takes no title, so this wrapper gives the button the row's tooltip.
        <span title={tooltip} className="me-1 flex shrink-0">
          <Button
            type="button"
            size="icon"
            variant="ghost"
            aria-label={`Open ${task.key}'s ${role} thread, ${CREW_LABEL[crew.state]}`}
            className={cn(TAP, "size-8", CREW_GLYPH[crew.state].tone)}
            onClick={() => navigate.toThread(crew.threadId)}
          >
            <Icon name={CREW_GLYPH[crew.state].icon} aria-hidden className="size-4" />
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
