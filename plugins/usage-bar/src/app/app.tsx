import { definePluginApp } from "@get-bb/plugin-sdk/app";
import { createFooterText, RESET_ICON, RESET_ITEM_ID } from "./footer-text.ts";
import { createResetChip } from "./reset-chip.tsx";
import { createResetDetails } from "./reset-details.tsx";
import { createResetSetting } from "./reset-setting.tsx";
import { createResetStore } from "./reset-store.ts";

export default definePluginApp((app) => {
  // Older bb versions the plugin still supports for its Mac menu have neither.
  if (!app.experimental_sidebarFooter || !app.experimental_icons) return;
  const store = createResetStore();
  // workaround:usage-bar/footer-text
  const footer = createFooterText(store);
  app.experimental_icons.register({
    name: RESET_ICON,
    component: createResetChip(store, footer.lend),
  });
  app.experimental_sidebarFooter.register({
    kind: "disclosure",
    id: RESET_ITEM_ID,
    label: "Codex reset",
    icon: RESET_ICON,
    component: createResetDetails(store),
  });
  app.contentScripts.register({
    id: "codex-reset",
    mount({ signal }) {
      const disposed = new AbortController();
      const stop = AbortSignal.any([signal, disposed.signal]);
      // workaround:usage-bar/footer-text
      footer.start(document, stop);
      store.start(document, stop);
      return () => disposed.abort();
    },
  });
  app.slots.settingsSection({
    id: "codex-reset",
    title: "About the Codex reset countdown",
    component: createResetSetting(store),
  });
});
