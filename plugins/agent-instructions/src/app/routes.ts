import type { DocumentMetadata, DocumentSource } from "../contract/documents.ts";

export const PANEL_PATH = "instructions";
const PANEL_ROOT = `/plugins/agent-instructions/${PANEL_PATH}`;

/** Every page. The URL is the selection, so the page, the sidebar and the title bar agree. */
export type Route =
  | { page: "preview" }
  | { page: "duplicates" }
  | { page: "deleted" }
  | { page: "attention" }
  | { page: "doc"; id: string }
  | { page: "rules" }
  | { page: "rule"; id: string }
  | { page: "skills" }
  | { page: "skill"; name: string; path: string }
  | { page: "project"; projectId: string; sourceId: string | null }
  | { page: "project-file"; projectId: string; sourceId: string; path: string }
  /** A checkout named by its machine and folder, as the Dotfiles plugin links to it. */
  | { page: "checkout"; hostId: string; rootPath: string; path: string }
  | { page: "tool"; pluginId: string; tool: string }
  | { page: "plugin-file"; pluginId: string; path: string }
  | { page: "mcp-add" }
  | { page: "mcp-move" }
  | { page: "mcp"; id: string }
  /** The panel's bare address: Preview on a wide screen, the list on a phone. */
  | { page: "home" };

/** The id `rules/new` stands for until a new rule is saved. */
export const NEW_RULE = "new";

export function parseRoute(subPath: string): Route {
  let parts: string[];
  try {
    parts = subPath.split("/").map(decodeURIComponent);
  } catch {
    return { page: "home" };
  }
  const [root = "", first, second, ...rest] = parts;
  const tail = rest.join("/");
  switch (root) {
    case "preview":
    case "duplicates":
    case "deleted":
    case "attention":
      return { page: root };
    case "docs":
      return first ? { page: "doc", id: first } : { page: "home" };
    case "rules":
      return first ? { page: "rule", id: first } : { page: "rules" };
    case "skills":
      return first
        ? {
            page: "skill",
            name: first,
            path: second ? parts.slice(2).join("/") : "SKILL.md",
          }
        : { page: "skills" };
    case "projects":
      if (first === "at" && second && rest[0])
        return {
          page: "checkout",
          hostId: second,
          rootPath: rest[0],
          path: rest.slice(1).join("/"),
        };
      if (!first) return { page: "home" };
      return second && tail
        ? { page: "project-file", projectId: first, sourceId: second, path: tail }
        : { page: "project", projectId: first, sourceId: second ?? null };
    case "plugins":
      if (first && second === "tool" && tail) return { page: "tool", pluginId: first, tool: tail };
      if (first && second === "file" && tail)
        return { page: "plugin-file", pluginId: first, path: tail };
      return { page: "home" };
    case "mcp":
      if (first === "add") return { page: "mcp-add" };
      if (first === "move") return { page: "mcp-move" };
      return first ? { page: "mcp", id: first } : { page: "home" };
    default:
      return { page: "home" };
  }
}

/** The `subPath` for a route, as unencoded segments. */
export function subPathOf(route: Route): string {
  switch (route.page) {
    case "home":
      return "";
    case "doc":
      return `docs/${route.id}`;
    case "rule":
      return `rules/${route.id}`;
    case "skill":
      return `skills/${route.name}/${route.path}`;
    case "project":
      return route.sourceId === null
        ? `projects/${route.projectId}`
        : `projects/${route.projectId}/${route.sourceId}`;
    case "project-file":
      return `projects/${route.projectId}/${route.sourceId}/${route.path}`;
    case "tool":
      return `plugins/${route.pluginId}/tool/${route.tool}`;
    case "plugin-file":
      return `plugins/${route.pluginId}/file/${route.path}`;
    case "mcp-add":
      return "mcp/add";
    case "mcp-move":
      return "mcp/move";
    case "mcp":
      return `mcp/${route.id}`;
    case "checkout":
      // A folder can't be a raw segment, so this one is only ever parsed.
      return `projects/at/${encodeURIComponent(route.hostId)}`;
    default:
      return route.page;
  }
}

/** The app address, encoding each segment as bb's router does. */
export const hrefOf = (route: Route): string => {
  const subPath = subPathOf(route);
  return subPath === ""
    ? PANEL_ROOT
    : `${PANEL_ROOT}/${subPath.split("/").map(encodeURIComponent).join("/")}`;
};

/** Resolves a checkout link to the project that holds it, or null while unknown. */
export function resolveCheckout(
  route: Extract<Route, { page: "checkout" }>,
  sources: DocumentMetadata | undefined,
): Route | null {
  for (const project of sources?.projects ?? [])
    for (const source of project.sources)
      if (source.hostId === route.hostId && source.rootPath === route.rootPath)
        return route.path === ""
          ? { page: "project", projectId: project.id, sourceId: source.id }
          : { page: "project-file", projectId: project.id, sourceId: source.id, path: route.path };
  return null;
}

export type Checkout = DocumentMetadata["projects"][number]["sources"][number];

/** The checkout a project page shows: the asked one, else bb's default, else a connected one. */
export function checkoutOf(
  project: DocumentMetadata["projects"][number] | undefined,
  sourceId: string | null,
): Checkout | undefined {
  const sources = project?.sources ?? [];
  return (
    sources.find(({ id }) => id === sourceId) ??
    sources.find(({ isDefault, connected }) => isDefault && connected) ??
    sources.find(({ connected }) => connected) ??
    sources[0]
  );
}

export const documentSource = (projectId: string, checkout: Checkout): DocumentSource => ({
  projectId,
  sourceId: checkout.id,
  hostId: checkout.hostId,
  rootPath: checkout.rootPath,
});

/** An item's name: undefined until its list has loaded, null when the list has none for it. */
type Name = string | null | undefined;
export interface Names {
  doc(id: string): Name;
  rule(id: string): Name;
  project(id: string): Name;
  plugin(id: string): Name;
  mcp(id: string): Name;
}

const orElse = (name: Name, otherwise: string) => (name === undefined ? name : name || otherwise);

/** One level of the trail; a level without a route is where you are, or only a heading. */
export interface Crumb {
  /** Undefined while the item's name is loading. */
  label: string | undefined;
  route?: Route;
}

const fileName = (path: string) => path.slice(path.lastIndexOf("/") + 1);

/** The page's place, from its section down to the open item. */
export function trailOf(route: Route, names: Names): Crumb[] {
  switch (route.page) {
    case "home":
    case "preview":
      return [{ label: "Preview" }];
    case "duplicates":
      return [{ label: "Duplicates" }];
    case "deleted":
      return [{ label: "Recently deleted" }];
    case "attention":
      return [{ label: "Needs attention" }];
    case "doc":
      return [{ label: orElse(names.doc(route.id), "Global AGENTS.md") }];
    case "rules":
      return [{ label: "Rules" }];
    case "rule":
      return [
        { label: "Rules", route: { page: "rules" } },
        {
          label: route.id === NEW_RULE ? "New rule" : orElse(names.rule(route.id), "Untitled rule"),
        },
      ];
    case "skills":
      return [{ label: "Skills" }];
    case "skill": {
      const top: Crumb = { label: "Skills", route: { page: "skills" } };
      return [
        top,
        { label: route.name, route: { page: "skill", name: route.name, path: "SKILL.md" } },
        { label: route.path },
      ];
    }
    case "project":
      return [{ label: "Projects" }, { label: orElse(names.project(route.projectId), "Project") }];
    case "project-file": {
      const skill = /^(.*\/skills\/([^/]+))\/SKILL\.md$/.exec(route.path);
      return [
        { label: "Projects" },
        {
          label: orElse(names.project(route.projectId), "Project"),
          route: { page: "project", projectId: route.projectId, sourceId: route.sourceId },
        },
        { label: skill?.[2] ?? route.path },
      ];
    }
    case "checkout":
      return [{ label: "Projects" }, { label: fileName(route.rootPath) }];
    case "tool":
      return [
        { label: "Plugins" },
        { label: orElse(names.plugin(route.pluginId), route.pluginId) },
        { label: route.tool },
      ];
    case "plugin-file": {
      const skill = /^skills\/([^/]+)\/SKILL\.md$/.exec(route.path);
      return [
        { label: "Plugins" },
        { label: orElse(names.plugin(route.pluginId), route.pluginId) },
        { label: skill?.[1] ?? noteTool(route.path) ?? fileName(route.path) },
      ];
    }
    case "mcp-add":
      return [{ label: "MCP" }, { label: "Add server" }];
    case "mcp-move":
      return [{ label: "MCP" }, { label: "Move to bb" }];
    case "mcp":
      return [{ label: "MCP" }, { label: orElse(names.mcp(route.id), "MCP server") }];
  }
}

/** The two files a plugin's tool can have. */
export const toolFiles = (tool: string) => ({
  description: `instructions/tools/${tool}.md`,
  note: `instructions/tools/${tool}.instructions.md`,
});
/** The tool a thread note belongs to, or null for any other file. */
export const noteTool = (path: string): string | null =>
  /^instructions\/tools\/([^/]+)\.instructions\.md$/.exec(path)?.[1] ?? null;

/** Where a phone's back arrow goes: the nearest page above, else the list. */
export const parentOf = (trail: readonly Crumb[]): Route =>
  trail.slice(0, -1).findLast((crumb) => crumb.route !== undefined)?.route ?? { page: "home" };
