import { useRealtime } from "@get-bb/plugin-sdk/app";
import { useQueries, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { useEffect, useMemo } from "react";
import type { CatalogListing } from "../catalog/contract.ts";
import type { LocalServer, McpHealth, McpServer } from "../mcp/contract.ts";
import type { RulesState } from "../shared/rules.ts";
import { modelFamilies } from "../shared/rule-editor.ts";
import type { Target, Targets } from "../shared/targets.ts";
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

/** Names for ids: undefined while they load. If that fails there are none, and an id stands in. */
export function useTargetNames(): Targets | undefined {
  const { data, isError } = useTargets();
  return data ?? (isError ? NO_NAMES : undefined);
}
const NO_NAMES: Targets = { hosts: [], providers: [], projects: [] };

export type McpState = {
  loading: boolean;
  unavailable: string | null;
  /** Reads bb's servers again, when that is what failed. */
  retry: (() => void) | null;
  servers: McpServer[];
  /** Null when bb could not check that server. */
  health: ReadonlyMap<string, McpHealth | null>;
  /** Looking for servers in the agents' own settings. */
  scan: { pending: boolean; error: string | null; retry: () => void };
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
        results.flatMap(({ data, isError }, index) => {
          const server = list.filter(({ enabled }) => enabled)[index];
          const read = data ?? (isError ? null : undefined);
          // An approval taken back outdates a check from when the command could still run.
          const known =
            server?.needsApproval === true && read?.state !== "approval"
              ? ({ state: "approval", message: null } as const)
              : read;
          return known === undefined || server === undefined ? [] : [[server.id, known] as const];
        }),
      ),
  });
  const available = servers.data !== undefined && servers.data.unavailable === null;
  const scans = useQueries({
    queries: (machines.data ?? [])
      .filter(({ connected }) => connected && available)
      .map(({ id }) => ({
        queryKey: queryKey("mcpScan", { hostId: id }),
        queryFn: () => rpc.call("mcpScan", { hostId: id }),
        staleTime: MINUTE,
        retry: false,
      })),
    combine: (results) => ({
      found: results.flatMap(({ data }) => data?.found ?? []),
      pending: results.some(({ isPending }) => isPending),
      error: results.find(({ isLoadingError }) => isLoadingError)?.error?.message ?? null,
    }),
  });
  const client = useQueryClient();
  const pending = servers.isPending || (available && (machines.isPending || scans.pending));
  const error = (machines.isLoadingError ? machines.error.message : null) ?? scans.error;
  const { found } = scans;
  const { refetch } = servers;
  return useMemo(() => {
    const copies = new Map<string, LocalServer[]>();
    for (const server of found)
      if (server.connection !== null)
        copies.set(server.connection, [...(copies.get(server.connection) ?? []), server]);
    return {
      loading: servers.isPending,
      // A refresh that failed leaves the servers already listed.
      unavailable:
        servers.data === undefined ? (servers.error?.message ?? null) : servers.data.unavailable,
      retry: servers.data === undefined && servers.isError ? () => void refetch() : null,
      servers: list,
      health,
      scan: { pending, error, retry: () => void retryFailed(client, ["mcpMachines", "mcpScan"]) },
      copies,
      movable: groupServers(found),
    };
  }, [
    client,
    error,
    found,
    health,
    list,
    pending,
    refetch,
    servers.data,
    servers.error,
    servers.isError,
    servers.isPending,
  ]);
}

/** Reads again only what failed, so the rest stays as it is. */
export const retryFailed = (client: QueryClient, methods: readonly string[]) =>
  client.refetchQueries({
    predicate: ({ queryKey: [method], state }) =>
      state.status === "error" && methods.includes(String(method)),
  });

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

/**
 * Asks again as a server's page opens for what a person changes elsewhere, such as in bb's MCP
 * settings: a command's approval, and a check that was waiting for one or for a sign-in.
 */
export function useFreshHealth(server: McpServer, state: McpHealth["state"] | undefined): void {
  const client = useQueryClient();
  const connection = server.id;
  const runsCommand = server.command !== undefined;
  const waits = state === "sign-in" || state === "approval";
  useEffect(() => {
    if (runsCommand) void client.invalidateQueries({ queryKey: queryKey("mcpServers") });
  }, [client, runsCommand]);
  useEffect(() => {
    if (!waits) return;
    const check = async () => {
      const key = queryKey("mcpHealth", { connection });
      await client.invalidateQueries({ queryKey: key });
      if (client.getQueryData<McpHealth>(key)?.state === "ok")
        await client.invalidateQueries({ queryKey: queryKey("mcpServers") });
    };
    void check();
  }, [client, connection, waits]);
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
