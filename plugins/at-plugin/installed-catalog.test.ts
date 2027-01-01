import { describe, expect, it } from "vite-plus/test";

import { type InstalledPluginRecord, searchInstalledPlugins } from "./installed-catalog";
import { decodeInstalledItemId, utf8ByteLength } from "./mention-context";

function installed(overrides: Partial<InstalledPluginRecord> = {}): InstalledPluginRecord {
  return {
    app: { bundle: null, hasApp: false },
    capabilities: [],
    cliCommand: null,
    collections: [],
    description: "Plugin description",
    enabled: true,
    handlerStats: { count: 0, errorCount: 0, maxMs: 0, totalMs: 0 },
    hasSettings: false,
    icon: null,
    iconUrl: null,
    icons: {},
    id: "example",
    isOrphanedBuiltin: false,
    logoDarkUrl: null,
    logoUrl: null,
    name: "Example",
    offeredBy: null,
    provenance: "direct",
    providerIds: [],
    publisherLabel: null,
    rootDir: "/plugins/example",
    schedules: [],
    screenshots: [],
    services: [],
    source: "path:/plugins/example",
    sourceDisplay: "/plugins/example",
    sourceNotice: null,
    status: "running",
    statusDetail: null,
    updateState: {},
    version: "1.0.0",
    ...overrides,
  };
}

function capability(
  kind: InstalledPluginRecord["capabilities"][number]["kind"],
): InstalledPluginRecord["capabilities"][number] {
  return { detail: null, id: `${kind}-id`, kind, label: kind };
}

describe("Installed discovery", () => {
  it("ranks a visible name match above an id prefix or a description", () => {
    const plugins = [
      installed({ id: "environment-git-worktree", name: "Personal workspace" }),
      installed({ id: "notes", name: "Notes", description: "Edit markdown" }),
      installed({ id: "zz-editor", name: "Editor" }),
      installed({ id: "sidebar", name: "Easy Sidebar" }),
      installed({ id: "tools", name: "Dev Extras" }),
    ];

    expect(searchInstalledPlugins(plugins, "e").map((item) => item.title)).toEqual([
      "Easy Sidebar",
      "Editor",
      "Dev Extras",
      "Personal workspace",
      "Notes",
    ]);
  });

  it("disambiguates duplicate normalized names with stable ids", () => {
    const plugins = [
      installed({
        id: "github-one",
        name: "Git   Hub",
        description: "First",
        capabilities: [capability("skill")],
      }),
      installed({
        id: "github-two",
        name: "git hub",
        description: "Second",
        capabilities: [capability("skill")],
      }),
    ];

    const items = searchInstalledPlugins(plugins, "");
    expect(items).toHaveLength(2);
    expect(items[0]?.subtitle).toMatch(/^github-one · First$/);
    expect(items[1]?.subtitle).toMatch(/^github-two · Second$/);
  });

  it("sanitizes and bounds host-visible fields and preserves stable identity", () => {
    const plugin = installed({
      id: "safe:id%一",
      name: `\u0000  Name\n${"😀".repeat(100)}`,
      description: `\u0085Description\t${"界".repeat(200)}`,
      capabilities: [capability("skill")],
    });
    const [item] = searchInstalledPlugins([plugin], "");

    // Assert controls cannot leak into composer rows.
    // eslint-disable-next-line no-control-regex
    expect(item?.title).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/u);
    // eslint-disable-next-line no-control-regex
    expect(item?.subtitle).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/u);
    expect(utf8ByteLength(item?.title ?? "")).toBeLessThanOrEqual(120);
    expect(utf8ByteLength(item?.subtitle ?? "")).toBeLessThanOrEqual(240);
    expect(decodeInstalledItemId(item?.id ?? "")).toEqual({ pluginId: "safe:id%一" });
  });

  it("uses each plugin's own branding icon, else the Plugins icon", () => {
    const plugins = [
      installed({ id: "named", name: "Named", icon: "Palette" }),
      installed({
        id: "asset",
        name: "Asset",
        icon: "./assets/map.svg",
        iconUrl: "/api/v1/plugins/asset/assets/icon?h=abc",
        icons: {
          other: "/api/v1/plugins/asset/assets/icons/other.svg?h=def",
          map: "/api/v1/plugins/asset/assets/icons/map.svg?h=abc",
        },
      }),
      installed({
        id: "file",
        name: "File",
        icon: "./assets/icon.svg",
        iconUrl: "/api/v1/plugins/file/assets/icon?h=abc",
        icons: { ball: "/api/v1/plugins/file/assets/icons/ball.svg?h=def" },
      }),
      installed({ id: "none", name: "None" }),
    ];

    expect(
      searchInstalledPlugins(plugins, "plugin").map((item) => [item.title, item.icon]),
    ).toEqual([
      ["Asset", "asset/map"],
      ["File", "Plug02"],
      ["Named", "Palette"],
      ["None", "Plug02"],
    ]);
  });
});
