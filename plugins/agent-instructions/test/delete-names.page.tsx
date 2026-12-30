/** What can be deleted, each under a 120-character name, for `delete-names.test.ts` to open in a browser. */
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { setSourceMode } from "../src/app/text.tsx";

const name = "n".repeat(120);
/** Short enough to leave room beside it for one of the two answers, and not for both. */
const short = "release-checks";
const source = { projectId: "proj_shop", sourceId: "src_desk" };
const rpc = {
  rules: async () => ({
    revision: 1,
    rules: [
      {
        id: "long",
        name,
        enabled: true,
        instructions: "Text.",
        when: { hosts: [], providers: [], models: [], projects: [] },
      },
    ],
  }),
  catalog: async () => ({
    revision: 1,
    sourcePath: "/data/source",
    conflicts: [],
    unreadable: [],
    docs: [],
    skills: [],
    deleted: [
      { kind: "skill", key: "long", name, at: 1 },
      { kind: "skill", key: "short", name: short, at: 1 },
    ],
    published: null,
  }),
  catalogShadows: async () => ({ checked: true, shadows: [] }),
  targets: async () => ({ hosts: [], providers: [], projects: [] }),
  models: async () => ({ models: [] }),
  plugins: async () => ({ plugins: [] }),
  documentSources: async () => ({
    projects: [
      {
        id: source.projectId,
        name: "shop",
        sources: [
          {
            id: source.sourceId,
            hostId: "desk",
            rootPath: "/shop",
            hostName: "Desk",
            connected: true,
            isDefault: true,
          },
        ],
      },
    ],
  }),
  duplicateLines: async () => ({ lines: [] }),
  projectDuplicates: async () => ({
    lines: [],
    skills: [{ name, directory: `.agents/skills/${name}`, source, differing: 0, files: 1 }],
  }),
  mcpServers: async () => ({
    unavailable: null,
    servers: [
      {
        id: "long",
        slug: name,
        name,
        address: "https://long.example.com/mcp",
        enabled: true,
        signedIn: false,
        needsMoreAccess: false,
        projectId: null,
      },
    ],
  }),
  mcpMachines: async () => [],
  mcpHealth: async () => ({ state: "ok", message: null }),
  mcpTools: async () => ({ tools: [] }),
  mcpScan: async () => ({ hostId: "desk", found: [], unreadable: [] }),
};

setSourceMode(true);
const panel = (await loadPluginApp(() => import("../src/app/app.tsx"))).navPanels[0]!;
const Page = panel.component;
const Header = panel.headerContent!;
const Both = ({ subPath }: { subPath: string }) => (
  <>
    <Header subPath={subPath} />
    <Page subPath={subPath} />
  </>
);
const slot = renderSlot(
  { ...panel, component: Both },
  { subPath: location.hash.slice(1) },
  { rpc: rpc as never },
);
addEventListener("hashchange", () => slot.rerender(<Both subPath={location.hash.slice(1)} />));
