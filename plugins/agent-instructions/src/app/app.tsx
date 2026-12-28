import { definePluginApp, useBbNavigate } from "@get-bb/plugin-sdk/app";
import type { ExperimentalPageTitle, PluginNavPanelProps } from "@get-bb/plugin-sdk/app";
import { useIsCompactViewport } from "@bb-plugins/ui/hooks/use-compact-viewport";
import { TooltipProvider } from "@bb-plugins/ui/tooltip";
import { QueryClientProvider } from "@tanstack/react-query";
import { lazy, Suspense, useEffect, useMemo, type ReactNode } from "react";
import { cn } from "../../lib/utils.ts";
import { LeaveDialog } from "./confirm.tsx";
import { useLiveUpdates, useSources } from "./data.ts";
import { HeaderActions, HeaderTitle, useTrail } from "./header.tsx";
import { ICONS } from "./icons.tsx";
import { useLeaveGuard } from "./leave-guard.ts";
import { Notice } from "./notice.tsx";
import { Column, GoProvider, Nothing, SCROLL, TextSkeleton } from "./page.tsx";
import { DocPage, SkillPage, SkillsPage } from "./pages/catalog.tsx";
import { PreviewPage } from "./pages/preview.tsx";
import { RulePage, RulesPage } from "./pages/rules.tsx";
import { queryClient } from "./query.ts";
import { PANEL_PATH, parseRoute, resolveCheckout, subPathOf, type Route } from "./routes.ts";
import { Tree } from "./sidebar.tsx";

// Your own files and Preview are in the first load; the rest arrives with its page.
const LatePage = lazy(() => import("./pages/late.tsx"));

/**
 * The page's height and bottom edge. Under a theme that publishes `--plugin-page-bottom-inset`
 * (bb Monokai on a phone), the page runs under the home indicator and pads its end by it.
 */
const PAGE_BLEED =
  "h-[calc(100%+var(--plugin-page-bottom-inset,0px))] mb-[calc(-1*var(--plugin-page-bottom-inset,0px))] pb-[var(--plugin-page-bottom-inset,0px)]";

/** What each of bb's slots needs around it: the cache, tooltips, and links that ask to leave. */
function Shell({ route, children }: { route: Route; children: ReactNode }) {
  return (
    <QueryClientProvider client={queryClient}>
      <TooltipProvider delayDuration={300}>
        <GoProvider page={subPathOf(route)}>{children}</GoProvider>
      </TooltipProvider>
    </QueryClientProvider>
  );
}

const useRoute = (subPath: string): Route => useMemo(() => parseRoute(subPath), [subPath]);

function Page({ subPath }: PluginNavPanelProps) {
  const route = useRoute(subPath);
  return (
    <Shell route={route}>
      <Open route={route} />
    </Shell>
  );
}

function Open({ route }: { route: Route }) {
  const compact = useIsCompactViewport();
  useLiveUpdates();
  useLeaveGuard(subPathOf(route));
  const home = compact && route.page === "home";
  return (
    <div
      data-ai-root
      className={cn(
        "flex min-h-0 min-w-0 flex-col bg-background text-sm text-foreground",
        PAGE_BLEED,
        home && SCROLL,
      )}
    >
      <Notice page={subPathOf(route)} />
      {/* A phone keeps the sidebar in a drawer, so its first page is the list itself. */}
      {home ? <Tree route={route} home /> : <Content route={route} />}
      <LeaveDialog />
    </div>
  );
}

/** Each item gets its own instance, so one's state never shows on another. */
function Content({ route }: { route: Route }) {
  switch (route.page) {
    case "home":
    case "preview":
      return <PreviewPage />;
    case "doc":
      return <DocPage key={route.id} id={route.id} />;
    case "rules":
      return <RulesPage />;
    case "rule":
      return <RulePage key={route.id} id={route.id} />;
    case "skills":
      return <SkillsPage />;
    case "skill":
      return <SkillPage key={`${route.name}/${route.path}`} name={route.name} path={route.path} />;
    case "checkout":
      return <FindCheckout route={route} />;
    default:
      return (
        <Suspense
          fallback={
            <Column>
              <TextSkeleton />
            </Column>
          }
        >
          <LatePage route={route} />
        </Suspense>
      );
  }
}

/** Opens a link that names a checkout by its machine and folder. */
function FindCheckout({ route }: { route: Extract<Route, { page: "checkout" }> }) {
  const sources = useSources().data;
  const navigate = useBbNavigate();
  const found = useMemo(() => resolveCheckout(route, sources), [route, sources]);
  useEffect(() => {
    if (found !== null)
      navigate.toPluginPanel(PANEL_PATH, { subPath: subPathOf(found), replace: true });
  }, [found, navigate]);
  return sources !== undefined && found === null ? (
    <Nothing>{`No project in bb uses ${route.rootPath}.`}</Nothing>
  ) : (
    <div className="p-6">
      <TextSkeleton />
    </div>
  );
}

function Sidebar({ subPath }: PluginNavPanelProps) {
  const route = useRoute(subPath);
  return (
    <Shell route={route}>
      <Tree route={route} />
    </Shell>
  );
}

function Title({ subPath }: PluginNavPanelProps) {
  const route = useRoute(subPath);
  return (
    <Shell route={route}>
      <HeaderTitle route={route} />
    </Shell>
  );
}

function Actions({ subPath }: PluginNavPanelProps) {
  const route = useRoute(subPath);
  return (
    <Shell route={route}>
      <div data-ai-root className="flex shrink-0 items-center gap-2 empty:hidden max-md:gap-1">
        <HeaderActions route={route} />
      </div>
    </Shell>
  );
}

/** The window's title; the title bar draws its own. */
function usePageTitle({ subPath }: PluginNavPanelProps): ExperimentalPageTitle {
  const trail = useTrail(useRoute(subPath));
  return { title: trail.at(-1)!.label };
}

export default definePluginApp((app) => {
  for (const icon of ICONS) app.experimental_icons.register(icon);
  app.slots.navPanel({
    id: "agent-instructions",
    title: "Agent Instructions",
    icon: "agent-instructions/plugin",
    path: PANEL_PATH,
    component: Page,
    experimental_sidebar: Sidebar,
    experimental_headerTitle: Title,
    experimental_usePageTitle: usePageTitle,
    headerContent: Actions,
  });
});
