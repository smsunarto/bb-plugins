import { subPathOf, type Route } from "../routes.ts";
import { DuplicatesPage } from "./duplicates.tsx";
import { McpAddPage, McpMovePage, McpServerPage } from "./mcp.tsx";
import { PluginPage } from "./plugin.tsx";
import { ProjectFilePage, ProjectPage } from "./project.tsx";
import { AttentionPage, DeletedPage } from "./upkeep.tsx";

/** The pages that load on first use, in one chunk so moving between them never waits again. */
export type LateRoute = Extract<
  Route,
  {
    page:
      | "duplicates"
      | "deleted"
      | "attention"
      | "project"
      | "project-file"
      | "tool"
      | "plugin-file"
      | "mcp"
      | "mcp-add"
      | "mcp-move";
  }
>;

export default function LatePage({ route }: { route: LateRoute }) {
  switch (route.page) {
    case "duplicates":
      return <DuplicatesPage />;
    case "deleted":
      return <DeletedPage />;
    case "attention":
      return <AttentionPage />;
    case "project":
      return (
        <ProjectPage key={route.projectId} projectId={route.projectId} sourceId={route.sourceId} />
      );
    case "project-file":
      return (
        <ProjectFilePage
          key={route.sourceId}
          projectId={route.projectId}
          sourceId={route.sourceId}
          path={route.path}
        />
      );
    case "tool":
    case "plugin-file":
      return <PluginPage key={subPathOf(route)} route={route} />;
    case "mcp-add":
      return <McpAddPage />;
    case "mcp-move":
      return <McpMovePage />;
    case "mcp":
      return <McpServerPage key={route.id} id={route.id} />;
  }
}
