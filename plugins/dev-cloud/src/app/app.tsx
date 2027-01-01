import { definePluginApp } from "@get-bb/plugin-sdk/app";
import { FOOTER_ICON, FooterIcon } from "./footer-icon.tsx";
import { Panel } from "./panel.tsx";

export default definePluginApp((app) => {
  app.experimental_icons.register({ name: FOOTER_ICON, component: FooterIcon });
  // A panel rather than a plain button: bb's footer shows no changing words, and a
  // phone closes the sidebar on a plain button, which would hide what came of it.
  app.experimental_sidebarFooter.register({
    kind: "disclosure",
    id: "dev-cloud",
    label: "Dev Cloud",
    icon: FOOTER_ICON,
    component: Panel,
  });
});
