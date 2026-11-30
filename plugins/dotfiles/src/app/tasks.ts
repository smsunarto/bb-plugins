import { useSyncExternalStore } from "react";
import { toast } from "sonner";
import { queryClient } from "./query.ts";
import { queryKey, useDotfilesRpc, type RPCInput } from "./rpc.ts";

type TaskId = RPCInput<"runTask">["task"];

export type QuickTask =
  | Extract<TaskId, "render" | "install:agent-plugins" | "check" | "apply:dry" | "sync:pull">
  | "publish";

export const quickTasks: readonly QuickTask[] = [
  "render",
  "install:agent-plugins",
  "check",
  "apply:dry",
  "sync:pull",
  "publish",
];

/**
 * What the Tasks section calls each quick task. The mise id stays visible as
 * secondary text, since the CLI and the repo docs use it. Summaries mirror
 * `taskDefinitions` in shared/domain.ts; the app does not value-import that
 * module, which would bundle zod.
 */
export const quickTaskInfo: Readonly<
  Record<QuickTask, { readonly label: string; readonly id: string; readonly summary: string }>
> = {
  render: { label: "Render", id: "render", summary: "Render agent configs and settings overlays" },
  "install:agent-plugins": {
    label: "Refresh agent skills",
    id: "install:agent-plugins",
    summary: "Refresh installed agent skills and verify they match their sources",
  },
  check: { label: "Check", id: "check", summary: "Full repository validation" },
  "apply:dry": {
    label: "Preview apply",
    id: "apply:dry",
    summary: "Preview dotfile application",
  },
  "sync:pull": {
    label: "Pull and apply",
    id: "sync:pull",
    summary: "Consume-only sync (fast-forward and apply)",
  },
  publish: {
    label: "Publish…",
    id: "sync",
    summary: "Publish: rebase, push, re-apply, and render",
  },
};

/** The machine a task runs on. */
export interface TaskHost {
  readonly id: string;
  readonly name: string;
}

export type TaskRun =
  | { readonly status: "running"; readonly task: QuickTask; readonly host: string }
  | {
      readonly status: "done";
      readonly task: QuickTask;
      readonly host: string;
      readonly exitCode: number;
      readonly output: string;
    }
  | {
      readonly status: "failed";
      readonly task: QuickTask;
      readonly host: string;
      readonly message: string;
    };

interface TaskStoreSnapshot {
  readonly current: TaskRun | null;
  readonly renderStale: boolean;
}

let snapshot: TaskStoreSnapshot = { current: null, renderStale: false };
const listeners = new Set<() => void>();

function emit(next: TaskStoreSnapshot): void {
  snapshot = next;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function getSnapshot(): TaskStoreSnapshot {
  return snapshot;
}

export function markRenderStale(): void {
  emit({ ...snapshot, renderStale: true });
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export interface Tasks {
  readonly current: TaskRun | null;
  readonly renderStale: boolean;
  run(task: QuickTask, host: TaskHost): void;
  dismiss(): void;
}

export function useTasks(): Tasks {
  const client = useDotfilesRpc();
  const { current, renderStale } = useSyncExternalStore(subscribe, getSnapshot);
  return {
    current,
    renderStale,
    run(task, host) {
      if (snapshot.current?.status === "running") return;
      // The trailing ellipsis marks Publish's confirmation; a toast names the task without it.
      const name = quickTaskInfo[task].label.replace(/…$/, "");
      emit({ ...snapshot, current: { status: "running", task, host: host.name } });
      void (async () => {
        try {
          const result =
            task === "publish"
              ? await client.call("publish", { hostId: host.id })
              : await client.call("runTask", { hostId: host.id, task });
          const clearsRenderStale =
            result.exitCode === 0 && (task === "render" || task === "publish");
          emit({
            current: {
              status: "done",
              task,
              host: host.name,
              exitCode: result.exitCode,
              output: result.output,
            },
            renderStale: clearsRenderStale ? false : snapshot.renderStale,
          });
          if (result.exitCode === 0) toast.success(`${name} succeeded on ${host.name}`);
          else toast.error(`${name} on ${host.name} exited with code ${result.exitCode}`);
          if (task === "sync:pull" || task === "publish") {
            await queryClient.invalidateQueries({ queryKey: queryKey("readFile") });
          }
        } catch (error) {
          emit({
            ...snapshot,
            current: { status: "failed", task, host: host.name, message: errorMessage(error) },
          });
          toast.error(`${name} failed on ${host.name}: ${errorMessage(error)}`);
        } finally {
          await queryClient.invalidateQueries({ queryKey: queryKey("overview") });
        }
      })();
    },
    dismiss() {
      if (snapshot.current === null || snapshot.current.status === "running") return;
      emit({ ...snapshot, current: null });
    },
  };
}
