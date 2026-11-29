import { experimental_Icon as Icon } from "@get-bb/plugin-sdk/app";
import type { CaptainTaskItem, CrewState } from "../contract/rpc.ts";
import { cn } from "./lib/utils.ts";

/** Human-readable state words for a crew thread, shared by Overview and the Captain banner. */
export const CREW_LABEL: Readonly<Record<CrewState, string>> = {
  working: "working",
  "needs-input": "needs input",
  errored: "errored",
  idle: "idle",
};

export type ActiveTaskTone = "active" | "warning" | "destructive" | "success" | "muted";

export type ActiveTaskState = {
  label: string;
  tone: ActiveTaskTone;
};

/** Tasks currently under way (in progress or in review), kept in server rank order. */
export function activeWorkTasks(tasks: readonly CaptainTaskItem[] | undefined): CaptainTaskItem[] {
  if (tasks === undefined) return [];
  return tasks.filter((task) => task.status === "in_progress" || task.status === "in_review");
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
