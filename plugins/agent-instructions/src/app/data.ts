import { useRealtime } from "@get-bb/plugin-sdk/app";
import { useQueries, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { useEffect, useMemo } from "react";
import type { CatalogListing } from "../catalog/contract.ts";
import type { LocalServer, McpHealth, McpServer } from "../mcp/contract.ts";
import { modelFamilies } from "../shared/model-families.ts";
import type { RulesState } from "../shared/rules.ts";
import type { Target } from "../shared/targets.ts";
import { queryKey, useAgentInstructionsRpc, useRpcMutation, useRpcQuery } from "./rpc.ts";

const MINUTE = 60_000;

export const useCatalog = () => useRpcQuery("catalog", null, { staleTime: 10_000 });
export const useRules = () => useRpcQuery("rules", null, { staleTime: 10_000 });
export const useTargets = () => useRpcQuery("targets", null, { staleTime: MINUTE });
export const useSources = () => useRpcQuery("documentSources", null, { staleTime: MINUTE });
export const usePlugins = () => useRpcQuery("plugins", null, { staleTime: 30_000 });
export const useShadows = () => useRpcQuery("catalogShadows", null, { staleTime: 5 * MINUTE });
export const useServers = () => useRpcQuery("mcpServers", null, { staleTime: MINUTE });

/** Each agent's models, read apart so one that is slow or signed out holds back nothing. */
export function useModels(providers: readonly Target[]) {
  const rpc = useAgentInstructionsRpc();
  return useQueries({
    queries: providers.map(({ id }) => ({
      queryKey: queryKey("models", { provider: id }),
      queryFn: () => rpc.call("models", { provider: id }),
      staleTime: 10 * MINUTE,
      retry: false,
    })),
    combine: (results) => {
      const models = results.flatMap(({ data }, index) =>
        (data?.models ?? []).map(({ id, name }) => ({
          id,
          name,
          provider: providers[index]!.id,
        })),
      );
      return { models, families: modelFamilies(models) };
    },
  });
}

export type McpState = {
  loading: boolean;
  unavailable: string | null;
  servers: McpServer[];
  health: ReadonlyMap<string, McpHealth>;
  /** Copies in agents' own settings that bb already has, by bb's slug. */
  copies: ReadonlyMap<string, LocalServer[]>;
  /** Servers only in agents' settings, one entry per server. */
  movable: MovableServer[];
};
export type MovableServer = {
  key: string;
  name: string;
  places: LocalServer[];
  needsValues: string[];
  /** Why bb can't take it, or null when it can. */
  reason: string | null;
};

/** One entry per server, however many agents and machines define it. */
export function groupServers(found: readonly LocalServer[]): MovableServer[] {
  const groups = new Map<string, MovableServer>();
  for (const server of found) {
    if (server.connection !== null) continue;
    const key = server.serverKey ?? `${server.hostId}\0${server.key}`;
    const group = groups.get(key);
    if (group === undefined)
      groups.set(key, {
        key,
        name: server.name,
        places: [server],
        needsValues: server.needsValues,
        reason: server.reason,
      });
    else {
      group.places.push(server);
      group.needsValues = [...new Set([...group.needsValues, ...server.needsValues])];
      group.reason ??= server.reason;
    }
  }
  return [...groups.values()].sort(
    (a, b) => Number(a.reason !== null) - Number(b.reason !== null) || a.name.localeCompare(b.name),
  );
}

/**
 * bb's MCP servers, whether each answers, and what the agents still set up for themselves. Every
 * machine and server is its own read, so an offline laptop only leaves its own copies out.
 */
export function useMcp(): McpState {
  const rpc = useAgentInstructionsRpc();
  const servers = useServers();
  const machines = useRpcQuery("mcpMachines", null, { staleTime: MINUTE });
  const list = useMemo(() => servers.data?.servers ?? [], [servers.data]);
  const health = useQueries({
    queries: list
      .filter(({ enabled }) => enabled)
      .map(({ id }) => ({
        queryKey: queryKey("mcpHealth", { connection: id }),
        queryFn: () => rpc.call("mcpHealth", { connection: id }),
        staleTime: 5 * MINUTE,
        retry: false,
      })),
    combine: (results) =>
      new Map(
        results.flatMap(({ data }, index) => {
          const server = list.filter(({ enabled }) => enabled)[index];
          return data === undefined || server === undefined ? [] : [[server.id, data] as const];
        }),
      ),
  });
  const available = servers.data !== undefined && servers.data.unavailable === null;
  const found = useQueries({
    queries: (machines.data ?? [])
      .filter(({ connected }) => connected && available)
      .map(({ id }) => ({
        queryKey: queryKey("mcpScan", { hostId: id }),
        queryFn: () => rpc.call("mcpScan", { hostId: id }),
        staleTime: MINUTE,
        retry: false,
      })),
    combine: (results) => results.flatMap(({ data }) => data?.found ?? []),
  });
  return useMemo(() => {
    const copies = new Map<string, LocalServer[]>();
    for (const server of found)
      if (server.connection !== null)
        copies.set(server.connection, [...(copies.get(server.connection) ?? []), server]);
    return {
      loading: servers.isPending,
      unavailable: servers.data?.unavailable ?? servers.error?.message ?? null,
      servers: list,
      health,
      copies,
      movable: groupServers(found),
    };
  }, [found, health, list, servers.data, servers.error, servers.isPending]);
}

/** Reads the agents' settings again as a page about them opens, behind what it already shows. */
export function useFreshScan(): void {
  const rpc = useAgentInstructionsRpc();
  const client = useQueryClient();
  const machines = useRpcQuery("mcpMachines", null, { staleTime: MINUTE }).data;
  useEffect(() => {
    for (const { id: hostId, connected } of machines ?? [])
      if (connected)
        // The cached scan stays when a machine does not answer.
        void rpc.call("mcpScan", { hostId, fresh: true }).then(
          (scan) => client.setQueryData(queryKey("mcpScan", { hostId }), scan),
          () => undefined,
        );
  }, [client, machines, rpc]);
}

const MCP_READS = new Set(["mcpServers", "mcpHealth", "mcpScan", "mcpTools"]);

export const refreshMcp = (client: QueryClient) =>
  client.invalidateQueries({
    predicate: ({ queryKey: [method] }) => MCP_READS.has(String(method)),
  });

function revisionsOf(payload: unknown): { catalog: number | null; rules: number | null } {
  const read = (key: string) => {
    const value: unknown =
      typeof payload === "object" && payload !== null ? Reflect.get(payload, key) : null;
    return typeof value === "number" ? value : null;
  };
  return { catalog: read("revision"), rules: read("rulesRevision") };
}

/**
 * Refetches what another window, an agent or a mirror changed. The page and the sidebar both
 * call it; a revision already in the cache refetches nothing, and React Query joins the rest.
 */
export function useLiveUpdates(): void {
  const client = useQueryClient();
  useRealtime("sourceChanged", (payload: unknown) => {
    const { catalog, rules } = revisionsOf(payload);
    const cached = {
      catalog: client.getQueryData<CatalogListing>(queryKey("catalog"))?.revision ?? null,
      rules: client.getQueryData<RulesState>(queryKey("rules"))?.revision ?? null,
    };
    const moved = (next: number | null, seen: number | null) =>
      next === null || seen === null || next > seen;
    const catalogMoved = moved(catalog, cached.catalog);
    const rulesMoved = moved(rules, cached.rules);
    if (catalogMoved) {
      void client.invalidateQueries({ queryKey: queryKey("catalog") });
      void client.invalidateQueries({ queryKey: queryKey("catalogFile") });
    }
    if (rulesMoved) void client.invalidateQueries({ queryKey: queryKey("rules") });
    if (catalogMoved || rulesMoved) {
      void client.invalidateQueries({ queryKey: queryKey("preview") });
      void client.invalidateQueries({ queryKey: queryKey("duplicateLines") });
      void client.invalidateQueries({ queryKey: queryKey("projectDuplicates") });
    }
  });
  useRealtime("mcpChanged", () => void refreshMcp(client));
}

/** A change to the catalog; every view that lists it follows. */
export function useCatalogChange() {
  const client = useQueryClient();
  return useRpcMutation("changeCatalog", {
    onSettled: async () => {
      await Promise.all([
        client.invalidateQueries({ queryKey: queryKey("catalog") }),
        client.invalidateQueries({ queryKey: queryKey("catalogFile") }),
        client.invalidateQueries({ queryKey: queryKey("rules") }),
      ]);
    },
  });
}

export function useRuleChange() {
  const client = useQueryClient();
  return useRpcMutation("changeRule", {
    onSuccess: ({ outcome: _outcome, ...state }) => {
      client.setQueryData(queryKey("rules"), state);
      // Deleting one adds to Recently deleted, which the catalog lists.
      void client.invalidateQueries({ queryKey: queryKey("catalog") });
    },
    onError: () => void client.invalidateQueries({ queryKey: queryKey("rules") }),
  });
}

/** Why a change did not happen, or null when it did. */
export function refusalOf(result: {
  outcome: string;
  errors?: string[] | undefined;
  message?: string | undefined;
}): string | null {
  if (result.outcome === "invalid") return (result.errors ?? []).join(" ") || "Not saved.";
  return result.outcome === "conflict"
    ? (result.message ?? "It changed since you opened it. Try again.")
    : null;
}

export const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);
