import type { CatalogListing } from "../catalog/contract.ts";
import type { McpHealth, McpServer } from "../mcp/contract.ts";
import { overflowingProviders } from "../shared/rule-editor.ts";
import type { RulesState } from "../shared/rules.ts";
import type { Targets } from "../shared/targets.ts";
import {
  retryFailed,
  useCatalog,
  useRules,
  useShadows,
  useTargetNames,
  type McpState,
} from "./data.ts";
import { queryClient } from "./query.ts";
import type { Route } from "./routes.ts";

/** One thing only a person can settle. */
export interface Issue {
  key: string;
  tone: "error" | "warning";
  text: string;
  /** The exact message, behind a Details button. */
  detail?: string;
  act?:
    | { kind: "publish" }
    | { kind: "sign-in"; connection: string }
    | { kind: "open"; route: Route }
    | { kind: "copy"; text: string };
}

export function issuesOf({
  catalog,
  rules,
  shadows,
  targets,
  servers,
  health,
}: {
  catalog: CatalogListing | undefined;
  rules: RulesState | undefined;
  shadows: readonly { name: string; owner: string }[];
  targets: Targets | undefined;
  servers: readonly McpServer[];
  health: ReadonlyMap<string, McpHealth | null>;
}): Issue[] {
  const issues: Issue[] = [];
  if (catalog?.blocked !== undefined)
    issues.push({
      key: "blocked",
      tone: "error",
      text:
        catalog.readOnly === true
          ? "Nothing can be saved or published until this is fixed."
          : "Nothing can be published until this is fixed.",
      detail: catalog.blocked,
    });
  const published = catalog?.published;
  // A block refuses every publish, so its own failure would say the same thing twice.
  if (catalog?.blocked === undefined && published && !published.ok)
    issues.push({
      key: "publish",
      tone: "error",
      text: "Could not publish, so agents read the last version.",
      detail: published.error,
      act: { kind: "publish" },
    });
  if (published?.ok)
    for (const problem of published.problems)
      issues.push({
        key: `problem:${problem}`,
        tone: "error",
        text: problem,
        act: { kind: "publish" },
      });
  for (const { name, owner } of shadows)
    issues.push({
      key: `shadow:${name}`,
      tone: "warning",
      text: `${owner} delivers a skill called ${name} too.`,
      act: { kind: "open", route: { page: "skill", name, path: "SKILL.md" } },
    });
  for (const { path, error } of catalog?.unreadable ?? [])
    issues.push({
      key: `unreadable:${path}`,
      tone: "error",
      text: `${path} can't be read, so no agent follows it.`,
      detail: error,
      act: { kind: "copy", text: `${catalog!.sourcePath}/${path}` },
    });
  for (const path of catalog?.conflicts ?? [])
    issues.push({
      key: `conflict:${path}`,
      tone: "warning",
      text: `Two machines edited ${path.split("/").at(-1)} at the same time.`,
      act: {
        kind: "copy",
        text: `${catalog!.sourcePath}/${path.startsWith("conflicts/") ? path : `conflicts/${path}`}`,
      },
    });
  for (const { provider, characters } of overflowingProviders(rules?.rules ?? [])) {
    const name =
      provider === null
        ? "every agent"
        : (targets?.providers.find(({ id }) => id === provider)?.name ?? provider);
    issues.push({
      key: `overflow:${provider ?? ""}`,
      tone: "warning",
      text: `Rules for ${name} can reach ${characters.toLocaleString("en-US")} characters. bb cuts them off at 32,768.`,
      act: { kind: "open", route: { page: "rules" } },
    });
  }
  for (const server of servers) {
    const state = server.enabled ? health.get(server.id)?.state : undefined;
    if (state === "sign-in")
      issues.push({
        key: `mcp:${server.id}`,
        tone: "warning",
        text: `${server.name} needs you to sign in again.`,
        act: { kind: "sign-in", connection: server.id },
      });
    if (state === "approval")
      issues.push({
        key: `mcp:${server.id}`,
        tone: "warning",
        text: `${server.name} runs a command that waits for your approval.`,
        act: { kind: "open", route: { page: "mcp", id: server.id } },
      });
    if (state === "unreachable")
      issues.push({
        key: `mcp:${server.id}`,
        tone: "warning",
        text: `${server.name} does not answer.`,
        ...(health.get(server.id)?.message ? { detail: health.get(server.id)!.message! } : {}),
        act: { kind: "open", route: { page: "mcp", id: server.id } },
      });
  }
  return issues;
}

export interface Issues {
  issues: Issue[];
  /** Something that could add an issue has not answered yet. */
  loading: boolean;
  /** Why some could not be looked for. */
  failed: { error: string; retry: () => void } | null;
}

export function useIssues(mcp: McpState): Issues {
  const catalog = useCatalog();
  const rules = useRules();
  const shadows = useShadows();
  const targets = useTargetNames();
  const failed = [catalog, rules, shadows].find(({ isLoadingError }) => isLoadingError);
  const error = failed?.error?.message ?? (mcp.retry === null ? null : mcp.unavailable);
  return {
    issues: issuesOf({
      catalog: catalog.data,
      // An issue about the rules names agents, so it waits for their names.
      rules: targets === undefined ? undefined : rules.data,
      shadows: shadows.data?.checked === true ? shadows.data.shadows : [],
      targets,
      servers: mcp.servers,
      health: mcp.health,
    }),
    loading:
      [catalog, rules, shadows].some(({ isPending }) => isPending) ||
      targets === undefined ||
      mcp.loading ||
      mcp.servers.some(({ id, enabled }) => enabled && !mcp.health.has(id)),
    failed:
      error === null
        ? null
        : {
            error,
            retry: () =>
              void retryFailed(queryClient, [
                "catalog",
                "rules",
                "catalogShadows",
                "targets",
                "mcpServers",
              ]),
          },
  };
}
