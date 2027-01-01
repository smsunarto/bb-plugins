// bb-plugin-genui frontend. Agents send UI through the render_ui tool and put its
// `::ui{id="…"}` line in their reply, or write ```ui and ```app blocks there. BB
// hands both to reply/reply.tsx, which loads what draws them (chunks.ts).
// The Gen-UI Gallery page renders the example specs in gallery/.
//
// Compiled by `bb plugin build` into dist/app.js + dist/app.css. React and
// @get-bb/plugin-sdk/app are provided by the BB app at load time (never
// bundled), so this file must be loaded by BB, not imported directly.
import "./app.css";
import { definePluginApp, experimental_lazy } from "@get-bb/plugin-sdk/app";
import { loadChunk } from "./chunks";
import { ReplyDirective, ReplyFence } from "./reply/reply";
import type { FenceLanguage } from "../core/reply/reply";

const FENCE_LANGUAGES: readonly FenceLanguage[] = ["ui", "app"];
const Gallery = experimental_lazy(async () => ({ default: (await loadChunk("gallery")).Gallery }));

export default definePluginApp((app) => {
  app.slots.experimental_codeFenceRenderer({
    id: "genui",
    languages: FENCE_LANGUAGES,
    component: ReplyFence,
  });
  app.slots.messageDirective({ id: "ui", component: ReplyDirective });
  app.slots.navPanel({
    id: "gallery",
    title: "Gen-UI Gallery",
    icon: "genui/plugin",
    path: "gallery",
    component: Gallery,
  });
});
