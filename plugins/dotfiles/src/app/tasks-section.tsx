import { useState } from "react";
import type { ReactElement } from "react";
import { Button } from "@bb-plugins/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@bb-plugins/ui/dialog";
import { EmptyState } from "@bb-plugins/ui/empty-state";
import { Skeleton } from "@bb-plugins/ui/skeleton";
import { Spinner } from "@bb-plugins/ui/spinner";
import { Tooltip, TooltipContent, TooltipTrigger } from "@bb-plugins/ui/tooltip";
import { usePanelOverview } from "./host-picker.tsx";
import { errorMessage, quickTaskInfo, quickTasks, useTasks, type TaskRun } from "./tasks.ts";

/** Quick task buttons and the latest task's output. */
export function TasksSection(): ReactElement {
  const tasks = useTasks();
  const overview = usePanelOverview();
  const [confirmingPublish, setConfirmingPublish] = useState(false);
  const running = tasks.current?.status === "running";
  const ready = overview.data?.state === "ready" ? overview.data : null;
  const disabled = running || ready === null;

  return (
    <>
      <div className="border-b border-border p-3">
        <div className="flex flex-wrap gap-2">
          {quickTasks.map((task) => {
            const info = quickTaskInfo[task];
            const isRunning = running && tasks.current?.task === task;
            return (
              <Tooltip key={task}>
                <TooltipTrigger asChild>
                  <Button
                    size="sm"
                    variant={task === "publish" ? "destructive" : "outline"}
                    disabled={disabled}
                    onClick={() => {
                      if (task === "publish") setConfirmingPublish(true);
                      else if (ready !== null) tasks.run(task, ready.host);
                    }}
                  >
                    {isRunning ? `${info.label.replace(/…$/, "")}…` : info.label}
                  </Button>
                </TooltipTrigger>
                <TooltipContent>{`${info.summary} (mise ${info.id})`}</TooltipContent>
              </Tooltip>
            );
          })}
        </div>
        {overview.data !== undefined ? (
          <div className="mt-2 truncate text-xs text-muted-foreground">
            {overview.data.state === "offline"
              ? `${overview.data.host.name} is not connected.`
              : `Runs on ${overview.data.host.name}`}
          </div>
        ) : overview.isError ? (
          <div
            role="alert"
            className="mt-2 flex items-center justify-between gap-2 text-xs text-destructive"
          >
            <span className="min-w-0 flex-1 truncate" title={errorMessage(overview.error)}>
              Could not read the machine: {errorMessage(overview.error)}
            </span>
            <Button
              size="xs"
              variant="outline"
              className="max-md:min-h-11 pointer-coarse:min-h-11"
              onClick={() => void overview.refetch()}
            >
              Retry
            </Button>
          </div>
        ) : (
          <Skeleton className="mt-2 h-4 w-32" aria-label="Loading the machine tasks run on" />
        )}
      </div>
      <div className="min-h-0 flex-1 overflow-auto pb-[max(1rem,var(--plugin-page-bottom-inset,env(safe-area-inset-bottom,0px)))]">
        {tasks.current === null ? (
          <EmptyState className="m-4" message="Run a task to see its output." />
        ) : tasks.current.status === "running" ? (
          <div className="flex items-center gap-2 p-4 text-sm text-muted-foreground">
            <Spinner />
            <span>
              <RunName run={tasks.current} /> on {tasks.current.host} — running…
            </span>
          </div>
        ) : tasks.current.status === "failed" ? (
          <div role="alert" className="p-4 text-sm text-destructive">
            <RunName run={tasks.current} /> on {tasks.current.host} — failed:{" "}
            {tasks.current.message}
          </div>
        ) : (
          <>
            <div className="flex min-h-11 items-center justify-between px-4 py-1">
              <span className="text-xs font-medium text-muted-foreground">
                <RunName run={tasks.current} /> on {tasks.current.host} — exit{" "}
                {tasks.current.exitCode}
              </span>
              <Button size="sm" variant="ghost" onClick={tasks.dismiss}>
                Dismiss
              </Button>
            </div>
            <pre className="whitespace-pre-wrap px-4 pb-4 font-mono text-xs text-foreground">
              {tasks.current.output || "(no output)"}
            </pre>
          </>
        )}
      </div>
      {confirmingPublish && ready !== null && (
        <Dialog open onOpenChange={setConfirmingPublish}>
          <DialogContent>
            <DialogHeader>
              <DialogTitle>Publish from {ready.host.name}?</DialogTitle>
              <DialogDescription>
                Runs mise sync: rebases onto origin/main, pushes, re-applies, and renders.
              </DialogDescription>
            </DialogHeader>
            <DialogFooter>
              <Button variant="outline" onClick={() => setConfirmingPublish(false)}>
                Cancel
              </Button>
              <Button
                variant="destructive"
                onClick={() => {
                  setConfirmingPublish(false);
                  tasks.run("publish", ready.host);
                }}
              >
                Publish
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}
    </>
  );
}

/** A run's task by its label, with the mise id as secondary text. */
function RunName({ run }: { readonly run: TaskRun }): ReactElement {
  const info = quickTaskInfo[run.task];
  return (
    <>
      {info.label.replace(/…$/, "")} <span className="font-mono">({info.id})</span>
    </>
  );
}
