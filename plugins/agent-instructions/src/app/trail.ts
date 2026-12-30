import type { QueryKey } from "@tanstack/react-query";
import { useMemo, useSyncExternalStore } from "react";
import type { CatalogListing } from "../catalog/contract.ts";
import type { DocumentMetadata } from "../documents/model.ts";
import type { McpServer } from "../mcp/contract.ts";
import type { Plugin } from "../prompts/shared/schema.ts";
import type { RulesState } from "../shared/rules.ts";
import { queryClient } from "./query.ts";
import { parseRoute, trailOf, type Crumb, type Route } from "./routes.ts";
import { queryKey } from "./rpc.ts";

export const useRoute = (subPath: string): Route => useMemo(() => parseRoute(subPath), [subPath]);

const CATALOG = queryKey("catalog");
const RULES = queryKey("rules");
const SOURCES = queryKey("documentSources");
const PLUGINS = queryKey("plugins");
const SERVERS = queryKey("mcpServers");

const subscribe = (notify: () => void) => queryClient.getQueryCache().subscribe(notify);
const idle = () => () => {};

/** Read only the list that names this route. An unknown name stays pending
 * until its page fetches the list. A title never starts a fetch. */
export function useCached<T>(key: QueryKey | undefined): T | null | undefined {
  return useSyncExternalStore(key ? subscribe : idle, () => {
    if (!key) return undefined;
    const state = queryClient.getQueryState<T>(key);
    return state?.data ?? (state?.status === "error" ? null : undefined);
  });
}

export function useTrail(route: Route): Crumb[] {
  const { page } = route;
  const catalog = useCached<CatalogListing>(page === "doc" ? CATALOG : undefined);
  const rules = useCached<RulesState>(page === "rule" ? RULES : undefined);
  const sources = useCached<DocumentMetadata>(
    page === "project" || page === "project-file" ? SOURCES : undefined,
  );
  const plugins = useCached<{ plugins: Plugin[] }>(
    page === "plugin-file" || page === "tool" ? PLUGINS : undefined,
  );
  const servers = useCached<{ servers: McpServer[] }>(page === "mcp" ? SERVERS : undefined);
  /** A name from its list, by the rule `Names` sets. */
  const nameIn = (list: readonly { id: string; name: string }[] | null | undefined, id: string) =>
    list && (list.find((entry) => entry.id === id)?.name ?? null);
  return trailOf(route, {
    doc: (id) => (catalog?.docs.length === 1 ? null : nameIn(catalog && catalog.docs, id)),
    rule: (id) => nameIn(rules && rules.rules, id),
    project: (id) => nameIn(sources && sources.projects, id),
    plugin: (id) => nameIn(plugins && plugins.plugins, id),
    mcp: (id) => nameIn(servers && servers.servers, id),
  });
}
