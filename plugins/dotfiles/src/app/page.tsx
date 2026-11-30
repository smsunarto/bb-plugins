import { instructionLink } from "./instruction-link.ts";
import { UrlLink } from "@get-bb/plugin-sdk/app";
import type { ReactElement } from "react";
import type { PluginNavPanelProps } from "@get-bb/plugin-sdk/app";
import { Alert, AlertAction, AlertDescription, AlertTitle } from "@bb-plugins/ui/alert";
import { Button } from "@bb-plugins/ui/button";
import { EmptyState, EmptyStatePanel } from "@bb-plugins/ui/empty-state";
import { useIsCompactViewport } from "@bb-plugins/ui/hooks/use-compact-viewport";
import { Icon } from "@bb-plugins/ui/icon";
import { Skeleton } from "@bb-plugins/ui/skeleton";
import { FileView } from "./file-view.tsx";
import { QueryClientProvider } from "@tanstack/react-query";
import { queryClient } from "./query.ts";
import { usePanelView, type OverviewStaleness } from "./host-picker.tsx";
import { GitStatusBadge } from "./git-status-badge.tsx";
import type { RPCOutput } from "./rpc.ts";
import { useDotfilesRoute } from "./route.ts";
import { DotfilesSidebar } from "./sidebar.tsx";
import { errorMessage } from "./tasks.ts";

function DotfilesPageBody(props: PluginNavPanelProps): ReactElement {
  const nav = useDotfilesRoute(props.subPath);
  const overview = usePanelView();
  const isCompactViewport = useIsCompactViewport();

  if (overview.data === undefined) {
    if (overview.error !== null) {
      return (
        <div className="flex h-full items-center justify-center p-6">
          <Alert variant="destructive" className="max-w-md">
            <AlertTitle>Failed to load dotfiles</AlertTitle>
            <AlertDescription>{errorMessage(overview.error)}</AlertDescription>
            <AlertAction>
              <Button size="sm" variant="outline" onClick={overview.retry}>
                Retry
              </Button>
            </AlertAction>
          </Alert>
        </div>
      );
    }
    return <PageSkeleton />;
  }
  return (
    <>
      {overview.stale !== null && <StaleBanner stale={overview.stale} retry={overview.retry} />}
      <PageContent
        overview={overview.data}
        path={nav.path}
        onBack={isCompactViewport ? nav.clear : undefined}
        isCompactViewport={isCompactViewport}
        panelProps={props}
      />
    </>
  );
}

/** Reserves the file header and editor while the first overview loads. */
function PageSkeleton(): ReactElement {
  return (
    <div className="flex h-full flex-col" aria-busy="true" aria-label="Loading dotfiles">
      <div className="flex items-center gap-2 border-b border-border px-4 py-2">
        <Skeleton className="h-5 w-64 max-w-full" />
      </div>
      <div className="flex flex-col gap-2 p-4">
        <Skeleton className="h-4 w-3/4" />
        <Skeleton className="h-4 w-1/2" />
        <Skeleton className="h-4 w-2/3" />
      </div>
    </div>
  );
}

/** Says why the page shows older data, without taking the open file away. */
function StaleBanner({
  stale,
  retry,
}: {
  readonly stale: OverviewStaleness;
  readonly retry: () => void;
}): ReactElement {
  return (
    <output className="flex shrink-0 items-center gap-2 border-b border-border px-4 py-2 text-xs text-warning-text">
      <span className="min-w-0 flex-1">
        {stale.message}{" "}
        {stale.reason === "offline"
          ? "Showing its last known state; changes cannot be saved until it reconnects."
          : "Showing the last loaded state."}
      </span>
      <Button size="sm" variant="outline" onClick={retry}>
        Retry
      </Button>
    </output>
  );
}

function PageContent({
  overview,
  path,
  onBack,
  isCompactViewport,
  panelProps,
}: {
  readonly overview: RPCOutput<"overview">;
  readonly path: string | null;
  readonly onBack?: () => void;
  readonly isCompactViewport: boolean;
  readonly panelProps: PluginNavPanelProps;
}): ReactElement {
  if (overview.state === "offline") {
    return (
      <div className="flex h-full items-center justify-center p-6">
        <EmptyState message={`${overview.host.name} is not connected.`} />
      </div>
    );
  }
  if (overview.state === "noRepository") {
    return (
      <div className="flex h-full items-center justify-center p-6">
        <EmptyStatePanel className="flex max-w-md flex-col gap-2">
          <p className="text-foreground">
            No dotfiles repository at {overview.repoPath} on {overview.host.name}.
          </p>
          <p>
            Pick another machine in the sidebar's Files section, or set repoPath in the Dotfiles
            plugin settings.
          </p>
        </EmptyStatePanel>
      </div>
    );
  }
  if (path === null) {
    if (isCompactViewport) {
      return <DotfilesSidebar {...panelProps} />;
    }
    return (
      <div className="flex h-full items-center justify-center p-6">
        <EmptyState message="Select a file in the sidebar's Files section to edit it here." />
      </div>
    );
  }
  const { host: machine } = overview;
  const instructionHref = instructionLink(path, machine.id, overview.repoPath);
  if (instructionHref)
    return (
      <div className="flex flex-col gap-3 p-4 text-sm">
        {onBack !== undefined && (
          <div>
            <Button size="sm" variant="ghost" onClick={onBack}>
              <Icon name="ChevronLeft" />
              Files
            </Button>
          </div>
        )}
        <UrlLink
          className="inline-flex items-center gap-1 text-primary underline"
          href={instructionHref}
        >
          Edit instructions and skills in Agent Instructions
          <Icon name="ArrowUpRight" className="size-3.5" aria-hidden="true" />
        </UrlLink>
      </div>
    );
  return <FileView key={`${machine.id}:${path}`} host={machine} path={path} onBack={onBack} />;
}

export function DotfilesPage(props: PluginNavPanelProps): ReactElement {
  return (
    <QueryClientProvider client={queryClient}>
      {/* Under bb Monokai on a phone the page runs under the home indicator. */}
      <div className="flex h-[calc(100%+var(--plugin-page-bottom-inset,0px))] mb-[calc(-1*var(--plugin-page-bottom-inset,0px))] min-h-0 flex-col">
        <DotfilesPageBody {...props} />
      </div>
    </QueryClientProvider>
  );
}

function RepoStatusBadgeBody(): ReactElement | null {
  const overview = usePanelView();
  if (overview.data === undefined) return null;
  if (overview.data.state === "offline" || overview.stale?.reason === "offline") {
    return (
      <span className="truncate text-xs text-muted-foreground">
        {overview.data.host.name} · offline
      </span>
    );
  }
  if (overview.data.state === "noRepository") {
    return (
      <span className="truncate text-xs text-muted-foreground">
        {overview.data.host.name} · no repository
      </span>
    );
  }
  return (
    <span className="flex min-w-0 items-center gap-1 text-xs text-muted-foreground max-md:me-2">
      {/* The phone header has room for the badge only; Files repeats the machine and branch. */}
      <span className="truncate max-md:hidden">
        {overview.data.host.name} · {overview.data.branch ?? "git status unavailable"}
      </span>
      <GitStatusBadge overview={overview.data} className="shrink-0" />
    </span>
  );
}

export function RepoStatusBadge(_props: PluginNavPanelProps): ReactElement {
  return (
    <QueryClientProvider client={queryClient}>
      <RepoStatusBadgeBody />
    </QueryClientProvider>
  );
}
