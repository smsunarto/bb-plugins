// bb-plugin-genui frontend. Agents write ```ui and ```app blocks in their
// replies. BB hands those fences to SlotFence through the code-fence renderer slot.
// The `::ui{id="…"}` directive keeps UIs stored by the show_ui pilot rendering.
// The Gen-UI Gallery page renders the example specs in gallery/.
//
// Compiled by `bb plugin build` into dist/app.js + dist/app.css. React and
// @get-bb/plugin-sdk/app are provided by the BB app at load time (never
// bundled), so this file must be loaded by BB, not imported directly.
import "./app.css";
import { definePluginApp, experimental_lazy } from "@get-bb/plugin-sdk/app";
import { loadRenderers, ReplyDirective, ReplyFence } from "./ui/reply";
import type { FenceLanguage } from "./ui/Fence";

const FENCE_LANGUAGES: readonly FenceLanguage[] = ["ui", "app"];
const Gallery = experimental_lazy(async () => ({ default: (await loadRenderers()).Gallery }));

export default definePluginApp((app) => {
  app.slots.experimental_codeFenceRenderer({ id: "genui", languages: FENCE_LANGUAGES, component: ReplyFence });
  app.slots.messageDirective({ id: "ui", component: ReplyDirective });
  app.slots.navPanel({ id: "gallery", title: "Gen-UI Gallery", icon: "genui/plugin", path: "gallery", component: Gallery });
});
