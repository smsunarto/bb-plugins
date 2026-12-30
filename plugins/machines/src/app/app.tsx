import { definePluginApp } from "@get-bb/plugin-sdk/app";
import { createFooterIcon, FOOTER_ICON } from "./footer-icon.tsx";
import { createPage } from "./page.tsx";
import { createPanel, PAGE_PATH } from "./panel.tsx";
import { createStore } from "./store.ts";

export default definePluginApp((app) => {
  const store = createStore();
  app.experimental_icons.register({ name: FOOTER_ICON, component: createFooterIcon(store) });
  app.experimental_sidebarFooter.register({
    kind: "disclosure",
    id: "machines",
    label: "Machines",
    icon: FOOTER_ICON,
    component: createPanel(store),
  });
  app.slots.navPanel({
    id: "machines",
    title: "Machines",
    icon: "machines/plugin",
    path: PAGE_PATH,
    component: createPage(store),
  });
  // The footer icon has no life of its own to run the timer in, so the window does.
  app.contentScripts.register({
    id: "machines",
    mount({ signal }) {
      const disposed = new AbortController();
      store.start(document, AbortSignal.any([signal, disposed.signal]));
      return () => disposed.abort();
    },
  });
});
