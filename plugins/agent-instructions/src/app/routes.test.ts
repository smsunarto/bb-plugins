import { expect, test } from "vite-plus/test";
import {
  checkoutOf,
  hrefOf,
  parentOf,
  parseRoute,
  subPathOf,
  trailOf,
  type Route,
} from "./routes.ts";

const names = {
  doc: () => "Global AGENTS.md",
  rule: () => "",
  project: () => "storefront",
  plugin: () => undefined,
  mcp: () => "Docs search",
};
const encoded = (route: Route) => subPathOf(route).split("/").map(encodeURIComponent).join("/");

test("every page's address opens that page", () => {
  const routes: Route[] = [
    { page: "home" },
    { page: "preview" },
    { page: "duplicates" },
    { page: "deleted" },
    { page: "attention" },
    { page: "doc", id: "imported:shared" },
    { page: "rules" },
    { page: "rule", id: "rule_a" },
    { page: "skills" },
    { page: "skill", name: "release-notes", path: "SKILL.md" },
    { page: "skill", name: "release-notes", path: "references/tone of voice.md" },
    { page: "project", projectId: "p", sourceId: null },
    { page: "project", projectId: "p", sourceId: "s" },
    { page: "project-file", projectId: "p", sourceId: "s", path: ".agents/skills/a/SKILL.md" },
    { page: "tool", pluginId: "browser", tool: "browser_click" },
    { page: "plugin-file", pluginId: "browser", path: "skills/record/SKILL.md" },
    { page: "mcp-add" },
    { page: "mcp-move" },
    { page: "mcp", id: "con_1" },
  ];
  for (const route of routes) expect(parseRoute(encoded(route))).toEqual(route);
  expect(hrefOf({ page: "home" })).toBe("/plugins/agent-instructions/instructions");
});

test("a Dotfiles link names a checkout by machine and folder, and anything unknown opens the start", () => {
  expect(parseRoute("projects/at/host_1/%2Fhome%2Fme%2Fgit%2Fshop/.bb/AGENTS.md")).toEqual({
    page: "checkout",
    hostId: "host_1",
    rootPath: "/home/me/git/shop",
    path: ".bb/AGENTS.md",
  });
  for (const subPath of ["", "global/skills/x", "docs", "plugins/a", "%E0%A4%A"])
    expect(parseRoute(subPath)).toEqual({ page: "home" });
});

test("the trail links each level above, and back goes to the nearest page", () => {
  const trail = trailOf(
    { page: "project-file", projectId: "p", sourceId: "s", path: ".agents/skills/seed/SKILL.md" },
    names,
  );
  expect(trail.map(({ label }) => label)).toEqual(["Projects", "storefront", "seed"]);
  expect(parentOf(trail)).toEqual({ page: "project", projectId: "p", sourceId: "s" });
  expect(parentOf(trailOf({ page: "preview" }, names))).toEqual({ page: "home" });
  expect(trailOf({ page: "rule", id: "x" }, names).at(-1)!.label).toBe("Untitled rule");
});

test("a project opens the checkout asked for, else the default one that is online", () => {
  const source = (id: string, isDefault: boolean, connected: boolean) => ({
    id,
    isDefault,
    connected,
    hostId: id,
    rootPath: "/",
    hostName: id,
  });
  const project = {
    id: "p",
    name: "p",
    sources: [source("mac", true, false), source("pc", false, true)],
  };
  expect(checkoutOf(project, "mac")?.id).toBe("mac");
  expect(checkoutOf(project, null)?.id).toBe("pc");
  expect(checkoutOf(undefined, null)).toBeUndefined();
});
