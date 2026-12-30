import { definePluginApp, experimental_lazy as lazy } from "@get-bb/plugin-sdk/app";
import type { ExperimentalPageTitle, PluginNavPanelProps } from "@get-bb/plugin-sdk/app";
import { ICONS } from "./icons.tsx";
import { PANEL_PATH } from "./routes.ts";
import { useRoute, useTrail } from "./trail.ts";

// BB warms these together after startup and waits for the visible parts
// before revealing the page. The window title remains a synchronous hook.
const surfaces = () => import("./surfaces.tsx");
const Page = lazy(async () => ({ default: (await surfaces()).Page }));
const Sidebar = lazy(async () => ({ default: (await surfaces()).Sidebar }));
const Title = lazy(async () => ({ default: (await surfaces()).Title }));
const Actions = lazy(async () => ({ default: (await surfaces()).Actions }));

/** The window's title; the title bar draws its own. */
function usePageTitle({ subPath }: PluginNavPanelProps): ExperimentalPageTitle {
  const trail = useTrail(useRoute(subPath));
  // The title takes only text, so it ends at the last name that has loaded.
  return {
    title: trail.findLast(({ label }) => label !== undefined)?.label ?? "Agent Instructions",
  };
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
