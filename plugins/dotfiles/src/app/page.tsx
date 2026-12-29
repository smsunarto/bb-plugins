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
import { FileView, LoadingFileView } from "./file-view.tsx";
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

  const warning = overview.stale && <StaleBanner stale={overview.stale} retry={overview.retry} />;
  // On the phone the page owns the picker. Keep it available while the
  // selected machine is slow, offline, or has no repository.
  if (isCompactViewport && nav.path === null) {
    return (
      <>
        {warning}
        <DotfilesSidebar {...props} />
      </>
    );
  }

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
    if (nav.path !== null)
      return <LoadingFileView path={nav.path} onBack={isCompactViewport ? nav.clear : undefined} />;
    return <PageSkeleton />;
  }
  return (
    <>
      {warning}
      <PageContent
        overview={overview.data}
        path={nav.path}
        onBack={isCompactViewport ? nav.clear : undefined}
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
}: {
  readonly overview: RPCOutput<"overview">;
  readonly path: string | null;
  readonly onBack?: () => void;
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
          className="inline-flex min-w-0 touch-manipulation items-center gap-1 text-primary underline max-md:min-h-11 pointer-coarse:min-h-11"
          href={instructionHref}
        >
          <span className="truncate" title="Edit instructions and skills in Agent Instructions">
            Open in Agent Instructions
          </span>
          <Icon name="ArrowUpRight" className="size-3.5 shrink-0" aria-hidden="true" />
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
  if (overview.data === undefined)
    return overview.isPending ? (
      <Skeleton className="h-4 w-12 md:w-32" aria-label="Loading repository status" />
    ) : null;
  if (overview.data.state === "offline" || overview.stale?.reason === "offline") {
    const { name } = overview.data.host;
    return (
      <span className="flex min-w-0 text-xs text-muted-foreground" title={`${name} · offline`}>
        {/* A long name gives way first: that the machine is offline is the news. */}
        <span className="truncate">{name}</span>
        <span className="shrink-0 whitespace-pre"> · offline</span>
      </span>
    );
  }
  if (overview.data.state === "noRepository") {
    return (
      <span
        className="truncate text-xs text-muted-foreground"
        title={`${overview.data.host.name} · no repository`}
      >
        {overview.data.host.name} · no repository
      </span>
    );
  }
  const label = `${overview.data.host.name} · ${overview.data.branch ?? "git status unavailable"}`;
  return (
    <span className="flex min-w-0 items-center gap-1 text-xs text-muted-foreground">
      {/* The phone header has room for the badge only; Files repeats the machine and branch. */}
      <span className="truncate max-md:hidden" title={label}>
        {label}
      </span>
      {/* The header sizes icon buttons to a square. This action has a text label. */}
      <GitStatusBadge overview={overview.data} className="shrink-0 max-md:min-w-max" />
    </span>
  );
}

export function RepoStatusBadge(_props: PluginNavPanelProps): ReactElement {
  return (
    <QueryClientProvider client={queryClient}>
      {/* A long branch must not push the page title or adjacent panel action away. A phone's
          title bar is a capsule, so the text starts clear of its curved end. */}
      <div className="flex w-[min(20rem,30vw)] min-w-0 items-center justify-end max-md:me-2 max-md:w-[min(6rem,28vw)] max-md:ps-2">
        <RepoStatusBadgeBody />
      </div>
    </QueryClientProvider>
  );
}
