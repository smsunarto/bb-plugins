import { instructionLink } from "./instruction-link.ts";
import { memo, useRef, useState } from "react";
import type { ReactElement } from "react";
import type { PluginNavPanelProps } from "@get-bb/plugin-sdk/app";
import { UrlLink } from "@get-bb/plugin-sdk/app";
import { toast } from "sonner";
import { Badge } from "@bb-plugins/ui/badge";
import { Button } from "@bb-plugins/ui/button";
import { Icon } from "@bb-plugins/ui/icon";
import {
  SidebarAction,
  SidebarFailed,
  SidebarItem,
  SidebarLoading,
  SidebarNote,
  SidebarRows,
  SidebarSection,
} from "@bb-plugins/ui/sidebar-list";
import { StatusDot } from "@bb-plugins/ui/status-dot";
import { Tooltip, TooltipContent, TooltipTrigger } from "@bb-plugins/ui/tooltip";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@bb-plugins/ui/dialog";
import { useFocusReturn } from "@bb-plugins/ui/hooks/use-focus-return";
import { cn } from "@bb-plugins/ui/utils";
import { queryClient } from "./query.ts";
import { HostPicker, usePanelView, type ReadyOverview } from "./host-picker.tsx";
import { GitStatusBadge } from "./git-status-badge.tsx";
import { Skeleton } from "@bb-plugins/ui/skeleton";
import { queryKey, useRpcMutation } from "./rpc.ts";
import { useDotfilesRoute, type DotfilesNavigation } from "./route.ts";
import { readStored, writeStored } from "./stored.ts";
import { errorMessage } from "./tasks.ts";

/** The groups folded away, kept for the next visit. */
const CLOSED_KEY = "dotfiles:closed-groups";
function storedClosed(): readonly string[] {
  try {
    const stored: unknown = JSON.parse(readStored(CLOSED_KEY) ?? "[]");
    return Array.isArray(stored) ? stored.filter((id) => typeof id === "string") : [];
  } catch {
    return [];
  }
}

type OverviewFile = ReadyOverview["groups"][number]["files"][number];

interface SkillRow {
  readonly name: string;
  readonly path: string;
}

/** A removal names the machine whose file list the reader clicked. */
interface PendingRemoval extends SkillRow {
  readonly host: ReadyOverview["host"];
}

/** Keep the machine picker still through loading, a host failure and recovery. */
function BranchLine({ ready, pending }: { ready?: ReadyOverview; pending: boolean }) {
  const branch = ready?.branch ?? (ready ? "Unknown branch" : "Branch unavailable");
  return (
    <div className="mb-1 flex min-h-6 min-w-0 items-center gap-2 text-sm font-medium text-foreground max-md:min-h-11 pointer-coarse:min-h-11">
      {!ready && pending ? (
        <Skeleton aria-label="Loading branch" className="h-4 w-28 max-w-full" />
      ) : (
        <span className="truncate" title={branch}>
          {branch}
        </span>
      )}
      {ready && <GitStatusBadge overview={ready} className="shrink-0" />}
    </div>
  );
}

/** Starts what stands above the list where the list's own section labels start. */
export const TEXT_START = "ps-[var(--sidebar-content-start,16px)]";

/** The machine whose files are listed, above the list. */
export function FilesHeader({ workflows }: { readonly workflows: boolean }): ReactElement {
  const overview = usePanelView();
  const ready = overview.data?.state === "ready" ? overview.data : undefined;
  return (
    <>
      <div className={cn("shrink-0 border-b border-border px-2 py-3", TEXT_START)}>
        <BranchLine ready={ready} pending={overview.isPending} />
        <div className="flex min-w-0 items-center gap-2 text-xs text-muted-foreground">
          <HostPicker />
          {ready !== undefined && (
            <span className="min-w-0 truncate" title={ready.repoPath}>
              {ready.repoPath}
            </span>
          )}
        </div>
      </div>
      {workflows && (
        <p
          className={cn(
            "shrink-0 border-b border-border px-2 py-3 text-xs text-muted-foreground",
            TEXT_START,
          )}
        >
          After saving, run Refresh agent skills in Tasks to update installed copies, then start a
          new agent session.
        </p>
      )}
    </>
  );
}

/** The files by group; `workflows` shows the workflow group instead of the rest. */
export function FileGroups(props: PluginNavPanelProps & { workflows: boolean }): ReactElement {
  const nav = useDotfilesRoute(props.subPath);
  const overview = usePanelView();
  const [pendingRemoval, setPendingRemoval] = useState<PendingRemoval | null>(null);
  const onCloseAutoFocus = useFocusReturn(pendingRemoval !== null);
  const [closed, setClosed] = useState(storedClosed);
  const removeSkillMutation = useRpcMutation("removeSkill", {
    onSuccess: () => queryClient.invalidateQueries({ queryKey: queryKey("overview") }),
  });

  const fold = (id: string) => {
    const next = closed.includes(id) ? closed.filter((other) => other !== id) : [...closed, id];
    setClosed(next);
    writeStored(CLOSED_KEY, JSON.stringify(next));
  };

  // The dialog's button still takes a click while the dialog closes: one confirmation counts once.
  const confirmed = useRef<PendingRemoval>(null);
  async function removeSkill(removal: PendingRemoval): Promise<void> {
    if (confirmed.current === removal) return;
    confirmed.current = removal;
    const { name, path, host: machine } = removal;
    try {
      const result = await removeSkillMutation.mutateAsync({ hostId: machine.id, name });
      if (result.outcome === "not-found") {
        toast.error(`Skill ${name} no longer exists`);
        return;
      }
      if (result.exitCode === 0) {
        toast.success(`Removed skill ${name}`);
        if (nav.path === path) nav.clear();
      } else {
        toast.error(`Removing ${name} failed (exit ${result.exitCode})`);
      }
    } catch (error) {
      toast.error(`Removing ${name} failed: ${errorMessage(error)}`);
    }
  }

  const { data } = overview;
  return (
    <>
      {data?.state === "ready" ? (
        data.groups
          .filter((group) => (group.id === "workflows") === props.workflows)
          .map((group) => (
            <SidebarSection
              key={group.id}
              label={group.title}
              open={!closed.includes(group.id)}
              onToggle={() => fold(group.id)}
            >
              {group.files.map((item) => (
                <FileRow
                  key={item.path}
                  item={item}
                  host={data.host}
                  repoPath={data.repoPath}
                  selected={nav.path === item.path}
                  onOpen={nav.open}
                  onRemove={setPendingRemoval}
                />
              ))}
            </SidebarSection>
          ))
      ) : (
        <SidebarRows level={0}>
          {data !== undefined ? (
            <SidebarNote>
              {data.state === "offline"
                ? `${data.host.name} is not connected.`
                : `No dotfiles repository at ${data.repoPath}.`}
            </SidebarNote>
          ) : overview.error !== null ? (
            <SidebarFailed onRetry={overview.retry}>
              {`Failed to load dotfiles: ${errorMessage(overview.error)}`}
            </SidebarFailed>
          ) : (
            [0, 1, 2, 3, 4].map((row) => <SidebarLoading key={row} label="Loading files" />)
          )}
        </SidebarRows>
      )}
      <Dialog
        open={pendingRemoval !== null}
        onOpenChange={(open) => {
          if (!open) setPendingRemoval(null);
        }}
      >
        <DialogContent onCloseAutoFocus={onCloseAutoFocus}>
          {pendingRemoval !== null && (
            <>
              <DialogHeader>
                <DialogTitle>Remove skill</DialogTitle>
                <DialogDescription>
                  Remove skill "{pendingRemoval.name}" via npx skills on {pendingRemoval.host.name}?
                  This deletes it for every agent on that machine.
                </DialogDescription>
              </DialogHeader>
              <DialogFooter>
                <Button variant="outline" onClick={() => setPendingRemoval(null)}>
                  Cancel
                </Button>
                <Button
                  variant="destructive"
                  onClick={() => {
                    setPendingRemoval(null);
                    void removeSkill(pendingRemoval);
                  }}
                >
                  Remove
                </Button>
              </DialogFooter>
            </>
          )}
        </DialogContent>
      </Dialog>
    </>
  );
}

const FileRow = memo(function FileRow({
  item,
  host,
  repoPath,
  selected,
  onOpen,
  onRemove,
}: {
  readonly item: OverviewFile;
  readonly host: ReadyOverview["host"];
  readonly repoPath: string;
  readonly selected: boolean;
  readonly onOpen: DotfilesNavigation["open"];
  readonly onRemove: (row: PendingRemoval) => void;
}): ReactElement {
  const { title, path, note, exists, dirty, removeSkillName } = item;
  const instructionHref = instructionLink(path, host.id, repoPath);
  const tooltip = instructionHref ? "Opens in Agent Instructions" : note;
  return (
    <>
      <SidebarItem
        label={title}
        {...(tooltip === undefined ? {} : { title: `${title}: ${tooltip}` })}
        selected={selected}
        target={
          instructionHref ? (
            <UrlLink href={instructionHref} aria-description={tooltip} />
          ) : (
            // oxlint-disable-next-line jsx-a11y/control-has-associated-label -- the row names it.
            <button
              type="button"
              aria-disabled={!exists || undefined}
              onClick={exists ? () => onOpen(path) : undefined}
            />
          )
        }
        end={
          <>
            {!exists && <Badge variant="danger">missing</Badge>}
            {dirty && (
              <StatusDot
                tone="warning"
                size="sm"
                // oxlint-disable-next-line jsx-a11y/prefer-tag-over-role -- a dot has no image.
                role="img"
                aria-label="uncommitted changes"
                className="mx-1"
              />
            )}
            {instructionHref && (
              <Icon name="ArrowUpRight" className="size-3.5 text-muted-foreground" aria-hidden />
            )}
            {removeSkillName !== undefined && (
              <Tooltip>
                <TooltipTrigger asChild>
                  <SidebarAction reveal label={`Remove skill ${title}`}>
                    <button
                      type="button"
                      onClick={(event) => {
                        // Safari leaves the focus where it was, and the dialog hands it back to
                        // what had it.
                        event.currentTarget.focus();
                        onRemove({ host, name: removeSkillName, path });
                      }}
                    >
                      <Icon name="X" aria-hidden />
                    </button>
                  </SidebarAction>
                </TooltipTrigger>
                <TooltipContent>{`Remove ${title} (npx skills remove)`}</TooltipContent>
              </Tooltip>
            )}
          </>
        }
      />
      {/* What the file is for, in words: a missing one can't be opened to see. */}
      {!exists && note !== undefined && <SidebarNote>{note}</SidebarNote>}
    </>
  );
});
