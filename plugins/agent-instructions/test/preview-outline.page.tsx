/** The Preview page on its own, for `preview-outline.test.ts` to open in a browser. */
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import type { Preview } from "../src/preview/preview.ts";
import type { Targets } from "../src/shared/targets.ts";

const item = (name: string | null, words: number) => ({
  id: name ?? "text",
  name,
  text: "word ".repeat(words),
  subPath: null,
  when: null,
});
const section = (title: string, items: ReturnType<typeof item>[]) => ({
  id: title,
  title,
  raw: "",
  items,
  note: null,
});
const tools = section("Tools", [item("Search", 20), item("Long tool", 900), item("Ask", 0)]);
const rules = section(
  "Rules",
  Array.from({ length: 12 }, (_, index) => item(`Rule ${index + 1}`, 40 + index * 15)),
);
/** `Long file` and `Notes` have no headings, so their text has no row of its own. */
const preview = (provider: string): Preview => ({
  sections: [
    ...(provider === "codex" ? [] : [tools]),
    rules,
    section("Long file", [item(null, 900)]),
    section("Notes", [item(null, 60)]),
  ],
  notRead: [],
});
const targets: Targets = {
  hosts: [{ id: "desk", name: "Desk", connected: true, kind: "desktop", os: null }],
  providers: [
    { id: "claude-code", name: "Claude Code" },
    { id: "codex", name: "Codex" },
  ],
  projects: [],
};

const app = await loadPluginApp(() => import("../src/app/app.tsx"));
renderSlot(
  app.navPanels[0]!,
  { subPath: "preview" },
  {
    rpc: {
      targets: async () => targets,
      models: async () => ({ models: [] }),
      documentSources: async () => ({ projects: [] }),
      preview: async ({ provider }: { provider: string }) => preview(provider),
    } as never,
  },
);
