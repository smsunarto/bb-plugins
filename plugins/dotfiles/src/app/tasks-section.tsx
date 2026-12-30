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
import { useFocusReturn } from "@bb-plugins/ui/hooks/use-focus-return";
import { EmptyState } from "@bb-plugins/ui/empty-state";
import { Icon } from "@bb-plugins/ui/icon";
import {
  SidebarFailed,
  SidebarItem,
  SidebarLoading,
  SidebarNote,
  SidebarRows,
} from "@bb-plugins/ui/sidebar-list";
import { Spinner } from "@bb-plugins/ui/spinner";
import { usePanelOverview } from "./host-picker.tsx";
import { errorMessage, quickTaskInfo, quickTasks, useTasks, type TaskRun } from "./tasks.ts";

/** The quick tasks as rows, and under them the latest one's output. */
export function TasksSection(): ReactElement {
  const tasks = useTasks();
  const overview = usePanelOverview();
  const [confirmingPublish, setConfirmingPublish] = useState(false);
  const onCloseAutoFocus = useFocusReturn(confirmingPublish);
  const running = tasks.current?.status === "running";
  const ready = overview.data?.state === "ready" ? overview.data : null;
  const disabled = running || ready === null;

  return (
    <>
      <SidebarRows level={0}>
        {quickTasks.map((task) => {
          const info = quickTaskInfo[task];
          const isRunning = running && tasks.current?.task === task;
          return (
            <SidebarItem
              key={task}
              label={isRunning ? `${info.label.replace(/…$/, "")}…` : info.label}
              title={`${info.summary} (mise ${info.id})`}
              icon={
                isRunning ? (
                  <Spinner />
                ) : (
                  <Icon
                    name={task === "publish" ? "ArrowUp" : "Play"}
                    aria-hidden
                    {...(task === "publish" ? { className: "text-destructive-text" } : {})}
                  />
                )
              }
              target={
                // oxlint-disable-next-line jsx-a11y/control-has-associated-label -- the row names it.
                <button
                  type="button"
                  aria-disabled={disabled || undefined}
                  onClick={(event) => {
                    if (running || ready === null) return;
                    if (task !== "publish") return tasks.run(task, ready.host);
                    // Safari leaves the focus where it was, and the dialog hands it back to what
                    // had it.
                    event.currentTarget.focus();
                    setConfirmingPublish(true);
                  }}
                />
              }
            />
          );
        })}
        {overview.data !== undefined ? (
          <SidebarNote>
            {overview.data.state === "offline"
              ? `${overview.data.host.name} is not connected.`
              : `Runs on ${overview.data.host.name}`}
          </SidebarNote>
        ) : overview.isError ? (
          <SidebarFailed onRetry={() => void overview.refetch()}>
            {`Could not read the machine: ${errorMessage(overview.error)}`}
          </SidebarFailed>
        ) : (
          <SidebarLoading label="Loading the machine tasks run on" />
        )}
      </SidebarRows>
      {/* Its line reaches the edge, as the one under the tabs does. */}
      <div className="mt-2 -me-2 border-t border-border">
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
            <pre className="wrap-anywhere whitespace-pre-wrap px-4 pb-4 font-mono text-xs text-foreground">
              {tasks.current.output || "(no output)"}
            </pre>
          </>
        )}
      </div>
      {ready !== null && (
        <Dialog open={confirmingPublish} onOpenChange={setConfirmingPublish}>
          <DialogContent onCloseAutoFocus={onCloseAutoFocus}>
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
