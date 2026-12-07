import { createContext, useContext, useEffect, useId, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import {
  REVIEW_REQUEST_ATTRIBUTE,
  isPlainClick,
  requestPullRequestReview,
} from "@bb-plugins/review-request";
import {
  UrlLink,
  experimental_useRpcKeyedQuery as useRpcKeyedQuery,
  experimental_useRpcMutation as useRpcMutation,
  useBbNavigate,
  useRealtimeConnectionState,
  useRpc,
} from "@get-bb/plugin-sdk/app";
import type { DelegationRpcContract } from "../../delegate/contract.js";
import type { Preset, TaskThread } from "../../shared/contract.js";
import {
  SOURCE_CONTROL_PLUGIN_ID,
  mayHaveMoved,
  sourceControlContract,
  threadPullRequest,
  type ThreadPullRequest,
  type ThreadPullRequestInfo,
} from "../../shared/source-control.js";
import { errorMessage } from "../../shared/errors.js";
import { threadAgentName } from "../../shared/task-thread.js";
import { PR_STATE_META, THREAD_STATUS_META, formatRelativeTime, isActiveThread } from "./meta.js";
import { PresetDialog, savePresetDraft } from "../manage/preset-dialog.js";
import { ConfirmDialog } from "../../components/confirm-dialog.js";
import { useTasksRpc } from "../../shell/data.js";
import { useTasksUi } from "../../shell/ui-store.js";
import { badgeVariants } from "@bb-plugins/ui/badge";
import { Button, CompactButton } from "@bb-plugins/ui/button";
import { Hint } from "../../components/hint.js";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from "@bb-plugins/ui/dropdown-menu";
import { Icon } from "@bb-plugins/ui/icon";
import { StatusDot } from "@bb-plugins/ui/status-dot";
import { cn } from "@/lib/utils";

const CHECK_TONE: Record<ThreadPullRequestInfo["checks"][number]["id"], string> = {
  failed: "text-destructive",
  running: "text-warning",
  passed: "text-success",
};

function ThreadPullRequestPill({
  status,
  reviewable,
  openThread,
  openOnGitHub,
  threadId,
}: {
  status: ThreadPullRequest;
  /** Whether the thread can show a Review: an archived thread is read-only. */
  reviewable: boolean;
  openThread: () => void;
  openOnGitHub: (url: string) => void;
  threadId: string;
}) {
  if (status.kind === "pullRequest") {
    const { pullRequest } = status;
    const meta = PR_STATE_META[pullRequest.state];
    const checks = pullRequest.checks.map((check) => check.label).join(", ");
    const summary = `${pullRequest.title} (${meta.label}${checks ? `, checks: ${checks}` : ""})`;
    return (
      <Hint label={summary}>
        <span className="flex shrink-0">
          <UrlLink
            href={pullRequest.url}
            target="_blank"
            rel="noopener noreferrer"
            // A plain click opens the PR's Review beside its thread when Source Control takes
            // the ask, and offers GitHub in a toast if that Review cannot open after all. A
            // modified or middle click, an archived thread, and an ask nothing takes go to
            // GitHub as a plain link.
            {...{ [REVIEW_REQUEST_ATTRIBUTE]: "" }}
            onClick={(event) => {
              if (!reviewable || !isPlainClick(event)) return;
              const { url, number } = pullRequest;
              const taken = requestPullRequestReview({
                url,
                threadId,
                navigating: true,
                // After the click, a browser opens no window on its own: the toast's action
                // click does. The thread stays in view.
                fallback: () =>
                  toast(`Couldn't open Review for #${number}`, {
                    action: { label: "Open on GitHub", onClick: () => openOnGitHub(url) },
                  }),
              });
              if (!taken) return;
              event.preventDefault();
              openThread();
            }}
            aria-label={`Pull request #${pullRequest.number}: ${summary}`}
            className={cn(
              badgeVariants({ variant: "outline" }),
              "gap-1 rounded-full hover:border-input",
            )}
          >
            <Icon name={meta.icon} className={cn("size-3", meta.textClassName)} />#
            {pullRequest.number}
            {pullRequest.checks.map((check) => (
              <span key={check.id} className={cn("font-normal", CHECK_TONE[check.id])}>
                · {check.label}
              </span>
            ))}
          </UrlLink>
        </span>
      </Hint>
    );
  }
  if (status.kind === "unavailable") {
    return (
      <Hint label="Couldn't check this thread's pull request">
        <span className="shrink-0 text-xs text-muted-foreground">PR unavailable</span>
      </Hint>
    );
  }
  return null;
}

// Each thread's pull request from Source Control. Watching a thread's row is
// what makes Source Control read it, and its invalidations keep the pill
// current. A row the read never returned is unavailable once the read fails,
// as when Source Control is disabled.
function useThreadPullRequests(threads: readonly TaskThread[]) {
  const keysId = threads.map((thread) => thread.threadId).join("\n");
  const keys = useMemo(() => (keysId === "" ? [] : keysId.split("\n")), [keysId]);
  const rows = useRpcKeyedQuery({
    contract: sourceControlContract,
    pluginId: SOURCE_CONTROL_PLUGIN_ID,
    method: "statusForThread",
    keys,
  });
  return (threadId: string): ThreadPullRequest => {
    const row = rows.data?.[threadId];
    if (row !== undefined) return threadPullRequest(row);
    return rows.error ? { kind: "unavailable" } : { kind: "pending" };
  };
}

const OPEN_PULL_REQUEST_REFRESH_MS = 60_000;
/** Minimum gap between window-focus PR refreshes so alt-tabbing does not burst Source Control. */
export const OPEN_PULL_REQUEST_FOCUS_COOLDOWN_MS = 30_000;

// Source Control reads a watched row once and keeps it live only while the
// thread's own tab is open, so an open pull request could merge unseen here.
// While this view is visible and connected, ask it to read those threads again
// each minute and (with a cooldown) when the window regains focus; its
// invalidations update the pills.
function useRefreshOpenPullRequests(threadIds: readonly string[]) {
  const refresh = useRpcMutation({
    contract: sourceControlContract,
    pluginId: SOURCE_CONTROL_PLUGIN_ID,
    method: "refreshThread",
  });
  const connectionState = useRealtimeConnectionState();
  const mutate = useRef(refresh.mutate);
  const connectionRef = useRef(connectionState);
  const lastRefreshAtRef = useRef(0);
  useEffect(() => {
    mutate.current = refresh.mutate;
    connectionRef.current = connectionState;
  });
  const idsKey = threadIds.join("\n");
  useEffect(() => {
    if (idsKey === "") return undefined;
    const ids = idsKey.split("\n");
    const run = (enforceCooldown: boolean) => {
      if (document.hidden || connectionRef.current !== "connected") return;
      const now = Date.now();
      if (enforceCooldown && now - lastRefreshAtRef.current < OPEN_PULL_REQUEST_FOCUS_COOLDOWN_MS) {
        return;
      }
      lastRefreshAtRef.current = now;
      for (const threadId of ids) {
        mutate.current({ threadId }).catch(() => {
          // The pill keeps its last row; Source Control being away shows on the next read.
        });
      }
    };
    const onInterval = () => run(false);
    const onFocus = () => run(true);
    const timer = window.setInterval(onInterval, OPEN_PULL_REQUEST_REFRESH_MS);
    window.addEventListener("focus", onFocus);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", onFocus);
    };
  }, [idsKey]);
}

/**
 * The thread whose side panel shows this task, when the detail view renders in
 * a thread tab. Its card says so instead of offering to open the open thread.
 */
export const CurrentThreadIdContext = createContext<string | null>(null);

function ThreadCard({
  thread,
  pullRequest,
  busy,
  onDetach,
}: {
  thread: TaskThread;
  pullRequest: ThreadPullRequest;
  busy: boolean;
  onDetach: () => void;
}) {
  const navigate = useBbNavigate();
  const isCurrent = useContext(CurrentThreadIdContext) === thread.threadId;
  const meta = THREAD_STATUS_META[thread.liveStatus];
  return (
    <div className="mb-2 min-w-0 rounded-md border border-border-hairline bg-card px-3 py-2">
      <div className="truncate text-sm font-medium" title={thread.title}>
        {thread.title}
      </div>
      <div className="mt-1 flex flex-wrap items-center gap-x-2 text-xs text-muted-foreground">
        <span className={cn("flex shrink-0 items-center gap-1 font-medium", meta.textClassName)}>
          <StatusDot tone={meta.dotTone} pulse={meta.pulse} size="sm" />
          {meta.label}
        </span>
        <span>
          {threadAgentName(thread)} · {formatRelativeTime(thread.attachedAt)}
        </span>
      </div>
      <div className="mt-1 flex flex-wrap items-center gap-x-2">
        <ThreadPullRequestPill
          status={pullRequest}
          reviewable={thread.liveStatus !== "archived"}
          openThread={() => navigate.toThread(thread.threadId)}
          openOnGitHub={(url) => void navigate.openUrl(url)}
          threadId={thread.threadId}
        />
        {isCurrent ? (
          <span className="text-xs text-muted-foreground">This thread</span>
        ) : (
          <Button
            variant="link"
            size="sm"
            className="h-7 shrink-0 gap-1 p-0 max-md:pointer-coarse:h-11"
            onClick={() => navigate.toThread(thread.threadId)}
          >
            Open thread
            <Icon name="ArrowUpRight" className="size-3" />
          </Button>
        )}
        <Hint label="Detach from task">
          <CompactButton
            variant="ghost"
            tone="muted"
            size="icon-sm"
            aria-label={`Detach ${thread.title}`}
            disabled={busy}
            className="ml-auto shrink-0 max-md:pointer-coarse:size-11"
            onClick={onDetach}
          >
            <Icon name="X" className="size-3" />
          </CompactButton>
        </Hint>
      </div>
    </div>
  );
}

const LAST_PRESET_STORAGE_KEY = "bb-tasks:last-dispatch-preset";

function loadLastPresetId(): string | null {
  try {
    return window.localStorage.getItem(LAST_PRESET_STORAGE_KEY);
  } catch {
    return null;
  }
}

function storeLastPresetId(presetId: string): void {
  try {
    window.localStorage.setItem(LAST_PRESET_STORAGE_KEY, presetId);
  } catch {}
}

interface DispatchControlProps {
  taskId: string;
  presets: Preset[] | undefined;
  onError: (message: string) => void;
  align?: "start" | "end";
  className?: string;
  menu?: { open: boolean; onOpenChange: (open: boolean) => void };
}

// oxlint-disable-next-line complexity/complexity -- one dispatch control's menu handlers; splitting it is a separate refactor.
export function DispatchControl({
  taskId,
  presets,
  onError,
  align = "end",
  className,
  menu,
}: DispatchControlProps) {
  const rpc = useRpc<DelegationRpcContract>();
  const tasksRpc = useTasksRpc();
  const dispatching = useTasksUi((state) => state.dispatchingTaskIds.has(taskId));
  const [lastPresetId, setLastPresetId] = useState(loadLastPresetId);
  const [createDialogKey, setCreateDialogKey] = useState<number | null>(null);
  const noteId = useId();

  const pickPreset = async (preset: Preset) => {
    const { beginDispatch, endDispatch } = useTasksUi.getState();
    if (!beginDispatch(taskId)) return;
    setLastPresetId(preset.id);
    storeLastPresetId(preset.id);
    try {
      await rpc.call("delegate", { taskId, presetId: preset.id });
    } catch (error) {
      onError(errorMessage(error));
    } finally {
      endDispatch(taskId);
    }
  };

  const primarySegment = "bg-primary text-primary-foreground hover:bg-primary/90";

  if (presets !== undefined && presets.length === 0) {
    return (
      <>
        <Button
          size="sm"
          className={cn("h-8 gap-1 max-md:pointer-coarse:h-11", primarySegment, className)}
          aria-keyshortcuts="A"
          onClick={() => setCreateDialogKey(Date.now())}
        >
          <Icon name="Plus" className="size-3.5 shrink-0" />
          Add a preset…
        </Button>
        {createDialogKey !== null || menu?.open ? (
          <PresetDialog
            key={createDialogKey}
            open
            onOpenChange={(open) => {
              if (!open) {
                setCreateDialogKey(null);
                menu?.onOpenChange(false);
              }
            }}
            editing={null}
            onSave={(draft) => savePresetDraft(tasksRpc, null, draft)}
          />
        ) : null}
      </>
    );
  }

  const current =
    presets?.find((preset) => preset.id === lastPresetId) ??
    (presets ? [...presets].sort((a, b) => a.name.localeCompare(b.name))[0] : undefined);

  return (
    <div className={cn("flex min-w-0 flex-col gap-1", className)}>
      <div className="flex min-w-0">
        <Hint
          label={
            current
              ? `Start an agent on this task with ${current.name} (${current.modelId}). Press A to choose another preset.`
              : "Press A to choose a preset."
          }
        >
          <Button
            size="sm"
            disabled={dispatching || !current}
            aria-describedby={noteId}
            className={cn(
              "h-8 min-w-0 flex-1 gap-1.5 rounded-r-none max-md:pointer-coarse:h-11",
              primarySegment,
            )}
            onClick={() => {
              if (current) void pickPreset(current);
            }}
          >
            <Icon name="Bot" className="size-3.5 shrink-0" aria-hidden />
            <span className="truncate">
              {dispatching ? "Dispatching…" : current ? `Dispatch to ${current.name}` : "Dispatch"}
            </span>
          </Button>
        </Hint>
        <DropdownMenu {...menu} open={menu ? menu.open && !dispatching : undefined}>
          <DropdownMenuTrigger asChild disabled={dispatching || !current}>
            <Button
              size="sm"
              aria-label="Choose dispatch preset"
              aria-describedby={noteId}
              aria-keyshortcuts="A"
              className={cn(
                "h-8 shrink-0 rounded-l-none border-l border-primary-foreground/25 px-1 max-md:pointer-coarse:size-11",
                primarySegment,
              )}
            >
              <Icon name="ChevronDown" className="size-3.5" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align={align}>
            <DropdownMenuLabel>Dispatch with preset (A)</DropdownMenuLabel>
            {(presets ?? []).map((preset) => (
              <DropdownMenuItem key={preset.id} onSelect={() => void pickPreset(preset)}>
                <span className="min-w-0 flex-1 truncate" title={preset.name}>
                  {preset.name}
                </span>
                <span className="text-xs text-muted-foreground">{preset.modelId}</span>
                {preset.id === current?.id ? <Icon name="Check" className="size-3.5" /> : null}
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
      {/* Says what either segment does before the click: a dispatch starts a turn at once. */}
      <p id={noteId} className="text-xs text-muted-foreground">
        Starts an agent turn on this task.
      </p>
    </div>
  );
}

interface ThreadsSectionProps {
  threads: TaskThread[];
  onDetach: (thread: TaskThread) => Promise<void>;
  onError: (message: string) => void;
}

export function ThreadsSection({ threads, onDetach, onError }: ThreadsSectionProps) {
  const [confirm, setConfirm] = useState<TaskThread | null>(null);
  const [pending, setPending] = useState<ReadonlySet<string>>(new Set());

  const performDetach = async (thread: TaskThread) => {
    setPending((current) => new Set(current).add(thread.id));
    try {
      await onDetach(thread);
    } catch (error) {
      onError(errorMessage(error));
    } finally {
      setPending((current) => {
        const next = new Set(current);
        next.delete(thread.id);
        return next;
      });
    }
  };

  const activeCount = threads.filter(isActiveThread).length;
  const pullRequestOf = useThreadPullRequests(threads);
  useRefreshOpenPullRequests(
    threads
      .map((thread) => thread.threadId)
      .filter((threadId) => {
        const status = pullRequestOf(threadId);
        return status.kind === "pullRequest" && mayHaveMoved(status);
      }),
  );

  return (
    <section>
      <div className="mb-2 flex items-center gap-2 pt-2 text-xs font-semibold text-muted-foreground">
        Agent threads
        {activeCount > 0 ? <span className="font-normal">{activeCount} working now</span> : null}
      </div>
      {threads.map((thread) => (
        <ThreadCard
          key={thread.id}
          thread={thread}
          pullRequest={pullRequestOf(thread.threadId)}
          busy={pending.has(thread.id)}
          onDetach={() => setConfirm(thread)}
        />
      ))}
      <ConfirmDialog
        open={confirm !== null}
        onOpenChange={(open) => {
          if (!open) setConfirm(null);
        }}
        heading="Detach thread?"
        description={
          confirm
            ? `"${confirm.title}" will no longer be listed on this task. The thread itself is not deleted; re-attach it with bb tasks attach.`
            : ""
        }
        confirmLabel="Detach"
        onConfirm={() => {
          if (confirm) void performDetach(confirm);
        }}
      />
    </section>
  );
}
