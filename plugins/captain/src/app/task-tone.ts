/**
 * What the colour of a task or a crew thread means, decided here for every surface that shows one:
 * the Overview's rows, the banner's Running tab, and the thread header's crew menu.
 *
 * Amber waits for the user, red went wrong, green is ready to ship. All else goes its normal way
 * and has no colour: crew at work is as bright as text, and what waits is muted.
 */
import type { HeaderBarTone } from "@bb-plugins/header-bar";
import { type CaptainTaskItem, type CrewState, isAtMerge } from "../contract/rpc.ts";

export type TaskTone = "active" | "warning" | "destructive" | "success" | "muted";

export const TASK_TONE_CLASS: Readonly<Record<TaskTone, string>> = {
  active: "text-foreground",
  warning: "text-warning-text",
  destructive: "text-destructive-text",
  success: "text-success-foreground",
  muted: "text-muted-foreground",
};

export const CREW_TONE: Readonly<Record<CrewState, TaskTone>> = {
  working: "active",
  "needs-input": "warning",
  errored: "destructive",
  stopped: "muted",
  idle: "muted",
};

/** The same tone by its name in the shared header bar. */
export const headerTone = (tone: TaskTone): HeaderBarTone => (tone === "active" ? "default" : tone);

/** With no crew on it a task waits, whatever its status or its last review says. */
export function taskTone(task: Pick<CaptainTaskItem, "ready" | "crew" | "review">): TaskTone {
  if (isAtMerge(task)) return "success";
  return task.crew === null ? "muted" : CREW_TONE[task.crew.state];
}
