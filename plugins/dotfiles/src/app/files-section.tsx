import { instructionLink } from "./instruction-link.ts";
import { memo, useState } from "react";
import type { ReactElement } from "react";
import type { PluginNavPanelProps } from "@get-bb/plugin-sdk/app";
import { UrlLink } from "@get-bb/plugin-sdk/app";
import { toast } from "sonner";
import { Badge } from "@bb-plugins/ui/badge";
import { Button } from "@bb-plugins/ui/button";
import { Alert, AlertAction, AlertDescription, AlertTitle } from "@bb-plugins/ui/alert";
import { EmptyState } from "@bb-plugins/ui/empty-state";
import { Item, ItemContent, ItemTitle } from "@bb-plugins/ui/item";
import { Icon } from "@bb-plugins/ui/icon";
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
import { queryClient } from "./query.ts";
import { HostPicker, usePanelView, type ReadyOverview } from "./host-picker.tsx";
import { GitStatusBadge } from "./git-status-badge.tsx";
import { Skeleton } from "@bb-plugins/ui/skeleton";
import { queryKey, useRpcMutation } from "./rpc.ts";
import { useDotfilesRoute, type DotfilesNavigation } from "./route.ts";
import { errorMessage } from "./tasks.ts";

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

/** The machine header and file list; `workflows` shows the workflow group instead of the rest. */
export function FilesSection(props: PluginNavPanelProps & { workflows: boolean }): ReactElement {
  const nav = useDotfilesRoute(props.subPath);
  const overview = usePanelView();
  const [pendingRemoval, setPendingRemoval] = useState<PendingRemoval | null>(null);
  const removeSkillMutation = useRpcMutation("removeSkill", {
    onSuccess: () => queryClient.invalidateQueries({ queryKey: queryKey("overview") }),
  });

  async function removeSkill({ name, path, host: machine }: PendingRemoval): Promise<void> {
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

  const ready = overview.data?.state === "ready" ? overview.data : undefined;

  return (
    <>
      <div className="border-b border-border p-3">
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
      {props.workflows && (
        <p className="shrink-0 border-b border-border px-4 py-3 text-xs text-muted-foreground">
          Rows marked with an arrow open in Agent Instructions. After saving there, run Refresh
          agent skills in Tasks to update installed copies, then start a new agent session.
        </p>
      )}
      {overview.data === undefined ? (
        overview.error !== null ? (
          <div className="p-2">
            <Alert variant="destructive">
              <AlertTitle>Failed to load dotfiles</AlertTitle>
              <AlertDescription>{errorMessage(overview.error)}</AlertDescription>
              <AlertAction>
                <Button size="sm" variant="outline" onClick={overview.retry}>
                  Retry
                </Button>
              </AlertAction>
            </Alert>
          </div>
        ) : (
          <FileListSkeleton />
        )
      ) : overview.data.state === "offline" ? (
        <EmptyState className="m-4" message={`${overview.data.host.name} is not connected.`} />
      ) : overview.data.state === "noRepository" ? (
        <EmptyState
          className="m-4"
          message={`No dotfiles repository at ${overview.data.repoPath}.`}
        />
      ) : (
        <FileList
          overview={overview.data}
          workflows={props.workflows}
          nav={nav}
          onRemove={setPendingRemoval}
        />
      )}
      {pendingRemoval !== null && (
        <Dialog
          open
          onOpenChange={(open) => {
            if (!open) setPendingRemoval(null);
          }}
        >
          <DialogContent>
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
          </DialogContent>
        </Dialog>
      )}
    </>
  );
}

/** Reserves a group heading and a few rows while the first overview loads. */
function FileListSkeleton(): ReactElement {
  return (
    <div className="flex flex-col gap-1 p-2" aria-busy="true" aria-label="Loading files">
      <Skeleton className="mx-2 mb-1 h-3 w-24" />
      {[0, 1, 2, 3, 4].map((row) => (
        <Skeleton key={row} className="h-9 w-full max-md:pointer-coarse:h-11" />
      ))}
    </div>
  );
}

function FileList({
  overview: ready,
  workflows,
  nav,
  onRemove,
}: {
  readonly overview: ReadyOverview;
  readonly workflows: boolean;
  readonly nav: DotfilesNavigation;
  readonly onRemove: (removal: PendingRemoval) => void;
}): ReactElement {
  return (
    <div className="min-h-0 flex-1 overflow-y-auto p-2">
      {ready.groups
        .filter((group) => (group.id === "workflows") === workflows)
        .map((group) => (
          <div key={group.id} className="mb-3">
            <div className="px-2 pb-1 text-xs font-medium uppercase tracking-wide text-muted-foreground">
              {group.title}
            </div>
            {group.files.map((item) => (
              <FileRow
                key={item.path}
                item={item}
                host={ready.host}
                repoPath={ready.repoPath}
                selected={nav.path === item.path}
                onOpen={nav.open}
                onRemove={onRemove}
              />
            ))}
          </div>
        ))}
    </div>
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
  const instructionHref = instructionLink(item.path, host.id, repoPath);
  const removeSkillName = item.removeSkillName;
  return (
    // The link or button is the row's Item, so the whole row height is the tap target.
    <div className="group/row flex w-full items-center gap-1">
      {instructionHref ? (
        <Item
          asChild
          size="row"
          aria-current={selected ? "true" : undefined}
          className="min-w-0 flex-1 max-md:min-h-11"
        >
          <UrlLink
            href={instructionHref}
            title="Opens in Agent Instructions"
            aria-description="Opens in Agent Instructions"
          >
            <FileRowLabel item={item} external />
          </UrlLink>
        </Item>
      ) : (
        <Item asChild size="row" className="min-w-0 flex-1 max-md:min-h-11">
          <button
            type="button"
            disabled={!item.exists}
            aria-current={selected ? "true" : undefined}
            onClick={() => onOpen(item.path)}
            title={item.note}
          >
            <FileRowLabel item={item} />
          </button>
        </Item>
      )}
      {removeSkillName !== undefined && (
        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              aria-label={`Remove skill ${item.title}`}
              onClick={() => onRemove({ host, name: removeSkillName, path: item.path })}
              className="shrink-0 opacity-0 focus-visible:opacity-100 group-hover/row:opacity-100 max-md:size-11 max-md:pointer-coarse:opacity-100"
            >
              <Icon name="X" className="size-3.5" />
            </Button>
          </TooltipTrigger>
          <TooltipContent>{`Remove ${item.title} (npx skills remove)`}</TooltipContent>
        </Tooltip>
      )}
    </div>
  );
});

/** `external`: the row leaves for Agent Instructions instead of opening here. */
function FileRowLabel({
  item,
  external = false,
}: {
  readonly item: OverviewFile;
  readonly external?: boolean;
}): ReactElement {
  // A missing file's row is disabled, so its note shows inline rather than in a tooltip.
  const note = !item.exists ? item.note : undefined;
  return (
    <>
      <ItemContent>
        <ItemTitle>{item.title}</ItemTitle>
        {note !== undefined && (
          <p className="truncate text-xs text-muted-foreground" title={note}>
            {note}
          </p>
        )}
      </ItemContent>
      {!item.exists && <Badge variant="danger">missing</Badge>}
      {item.dirty && <StatusDot tone="warning" size="sm" aria-label="uncommitted changes" />}
      {external && (
        <Icon name="ArrowUpRight" className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
      )}
    </>
  );
}
