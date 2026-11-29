import { useBbNavigate } from "@get-bb/plugin-sdk/app";
import { useState } from "react";
import { surface } from "@bb-plugins/ui/surface";
import { DEFAULT_ICON_GLYPH } from "../contract/icon.ts";
import type { CaptainTaskItem, CrewState } from "../contract/rpc.ts";
import { TAP } from "./banner-tokens.ts";
import { Button, CompactButton } from "./components/ui/button.tsx";
import { Icon } from "./components/ui/icon.tsx";
import { cn } from "./lib/utils.ts";
import {
  formatActiveTaskState,
  TaskStatusGlyph,
  taskUrl,
  type ActiveTaskTone,
} from "./task-status.tsx";

const TONE_CLASS: Readonly<Record<ActiveTaskTone, string>> = {
  active: "text-attention",
  warning: "text-warning-text",
  destructive: "text-destructive",
  success: "text-success",
  muted: "text-muted-foreground",
};

function crewButtonIcon(state: CrewState, ready: boolean): string {
  if (state === "errored") return "AlertTriangle";
  if (state === "needs-input") return "MessageQuestion";
  if (state === "idle" && ready) return "GitMerge";
  return "MessageSquare";
}

/**
 * Replaces the "All clear" row when the Captain has in-progress or in-review
 * tasks and no open asks. Starts expanded so active work is visible at a glance,
 * and folds cleanly when the user wants more transcript room.
 */
export function InProgressBanner({
  id,
  tasks,
  onOpenOverview,
}: {
  id: string;
  tasks: readonly CaptainTaskItem[];
  onOpenOverview: () => void;
}) {
  const [open, setOpen] = useState(true);
  const listId = `${id}-tasks`;
  return (
    <div data-testid="captain-in-progress" className="flex min-w-0 flex-col">
      <div className="flex min-h-8 w-full min-w-0 items-center text-xs text-foreground">
        <button
          type="button"
          aria-expanded={open}
          aria-controls={listId}
          className={cn(
            TAP,
            surface.bannerHover,
            "flex min-h-8 min-w-0 flex-1 items-center gap-1.5 px-3 py-1.5 text-start outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring max-sm:px-2.5",
          )}
          onClick={() => setOpen((current) => !current)}
        >
          <Icon
            name={DEFAULT_ICON_GLYPH}
            aria-hidden
            className="size-3.5 shrink-0 text-foreground"
          />
          <span id={id} className="truncate font-medium text-foreground">
            In progress
          </span>
          <span className="shrink-0 rounded-full bg-muted px-1.5 py-0.5 text-2xs leading-none font-medium text-muted-foreground tabular-nums">
            {tasks.length}
          </span>
          <Icon
            name={open ? "ChevronDown" : "ChevronRight"}
            aria-hidden
            className="size-3.5 shrink-0 text-muted-foreground"
          />
        </button>
        <Button
          type="button"
          size="xs"
          variant="ghost"
          tone="muted"
          className={cn(
            TAP,
            surface.bannerHover,
            "me-1.5 h-5 shrink-0 px-1.5 font-normal focus-visible:ring-inset",
          )}
          onClick={onOpenOverview}
        >
          Overview
        </Button>
      </div>
      {open ? <InProgressTaskList id={listId} tasks={tasks} /> : null}
    </div>
  );
}

/**
 * Compact header button shown while an ask is open so the in-progress task list
 * stays one tap away without adding vertical height above the ask's actions.
 */
export function InProgressToggle({
  count,
  open,
  controlsId,
  onToggle,
}: {
  count: number;
  open: boolean;
  controlsId: string;
  onToggle: () => void;
}) {
  return (
    <CompactButton
      type="button"
      size="xs"
      variant="ghost"
      tone="muted"
      aria-expanded={open}
      aria-controls={controlsId}
      className={cn(
        TAP,
        surface.bannerHover,
        "-mr-1.5 h-5 shrink-0 gap-1 px-1.5 font-normal whitespace-nowrap tabular-nums focus-visible:ring-inset",
      )}
      onClick={onToggle}
    >
      <span>{count} in progress</span>
      <Icon name={open ? "ChevronUp" : "ChevronDown"} aria-hidden className="size-3 shrink-0" />
    </CompactButton>
  );
}

/** Scroll-bounded list of in-progress and in-review tasks; each row opens its task or crew thread. */
export function InProgressTaskList({
  id,
  tasks,
}: {
  id: string;
  tasks: readonly CaptainTaskItem[];
}) {
  const navigate = useBbNavigate();
  return (
    <ul
      id={id}
      data-testid="captain-in-progress-list"
      className={cn(
        surface.divider,
        "m-0 flex max-h-44 list-none flex-col overflow-y-auto overscroll-contain bg-popover p-0 max-sm:max-h-48",
      )}
    >
      {tasks.map((task, index) => {
        const state = formatActiveTaskState(task);
        const toneClass = TONE_CLASS[state.tone];
        const crew = task.crew;
        const role = crew?.role ?? "Crew";
        const tooltip = `${task.key} ${task.title}\n${state.label}`;
        return (
          <li
            key={task.key}
            className={cn("flex min-w-0 items-center", index > 0 && surface.divider)}
          >
            <a
              href={taskUrl(task.key)}
              title={tooltip}
              className={cn(
                TAP,
                surface.bannerHover,
                "flex min-w-0 flex-1 items-center gap-1.5 px-3 py-1.5 text-xs no-underline outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring max-sm:px-2.5",
              )}
            >
              <TaskStatusGlyph status={task.status} ready={task.ready} size="sm" />
              <span className="shrink-0 font-mono text-2xs text-muted-foreground tabular-nums">
                {task.key}
              </span>
              <span className="min-w-0 flex-1 truncate text-foreground [unicode-bidi:plaintext]">
                {task.title}
              </span>
              {crew === null ? (
                <span className={cn("shrink-0 text-2xs whitespace-nowrap", toneClass)}>
                  {state.label}
                </span>
              ) : null}
            </a>
            {crew === null ? null : (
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
                  name={crewButtonIcon(crew.state, task.ready)}
                  aria-hidden
                  className={cn(
                    "size-3 shrink-0",
                    crew.state !== "errored" &&
                      crew.state !== "needs-input" &&
                      !(crew.state === "idle" && task.ready) &&
                      "max-sm:hidden",
                  )}
                />
                <span>{state.label}</span>
              </CompactButton>
            )}
          </li>
        );
      })}
    </ul>
  );
}
