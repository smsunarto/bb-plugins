import type { Registry } from "./registry.ts";
import type { Repo, Store } from "./store.ts";
import { TasksError } from "./tasks-client.ts";
import { collectEvidence, type TasksClientV2 } from "./tasks-v2.ts";
import { contract, type Failure, type Result } from "./tasks-v2-contract.ts";

type Teams = Extract<Result<"listTeams">, { ok: true }>;
type Workflow = Extract<Result<"getStateMap">, { ok: true }>;
export type Selection = { team?: string; unbound?: boolean };
export type Scope = { captainId: string; repo: Repo };
export function projectId({ captainId, repo }: Scope) {
  return JSON.stringify([
    captainId,
    repo.bbProjectId,
    repo.linearOrganizationId,
    repo.linearTeamId,
  ]);
}
export function pause(message: string, cause?: unknown): never {
  throw new TasksError("Paused: " + message, { cause, timedOut: false });
}
export function unwrap<T>(value: T | Failure): Exclude<T, Failure> {
  if (typeof value === "object" && value && "ok" in value && value.ok === false) {
    const { error } = value as Failure;
    throw new TasksError(
      (error.code === "wrong_team" ? "Paused until rebind: " : "") +
        error.code +
        " " +
        error.message,
      { cause: error, timedOut: error.outcome === "unknown" },
    );
  }
  return value as Exclude<T, Failure>;
}

export function bindings(
  client: TasksClientV2,
  store: Store,
  registry: Registry,
  warn: (message: string) => void,
) {
  const maps = new Map<string, Workflow>();
  async function workflow(
    organizationId: string,
    teamId: string,
    consistency: "fresh" | "snapshot" = "fresh",
  ) {
    const input = contract.getStateMap.input.parse({
      organizationId,
      teamId,
      consistency,
    });
    const result = await client.getStateMap(input);
    if (!result.ok && result.error.code === "invalid_response") pause("invalid_state_map");
    const map = unwrap(result);
    const key = JSON.stringify([organizationId, teamId, map.snapshot.generation, map.mapRevision]);
    const cached = maps.get(key);
    if (cached) return cached;
    if (maps.size >= 128) maps.clear();
    maps.set(key, map);
    return map;
  }
  async function teams(bbProjectId: string) {
    let mapping: Teams["projectMap"] | undefined;
    const page = await collectEvidence<Teams["items"][number]>(async (cursor) => {
      const result = await client.listTeams(
        contract.listTeams.input.parse({ bbProjectId, limit: 500, cursor }),
      );
      if (result.ok) {
        if (cursor !== undefined && JSON.stringify(mapping) !== JSON.stringify(result.projectMap))
          pause("inconsistent projectMap");
        mapping = result.projectMap;
      }
      return result;
    });
    return { items: unwrap(page).items, mapping };
  }
  async function plan(
    bbProjectId: string,
    { team, unbound }: Selection,
    existing: readonly Repo[],
  ): Promise<Repo> {
    const repo = {
      bbProjectId,
      tasksProjectKey: null,
      linearTeamId: null,
      linearTeamKey: null,
      linearOrganizationId: null,
    };
    if (unbound && team !== undefined) pause("choose --team or --unbound");
    if (unbound) return repo;
    const { items, mapping } = await teams(bbProjectId);
    if (mapping?.kind === "ambiguous")
      pause("ambiguous projectMap for " + bbProjectId + "; fix projectMap");
    if (team === undefined && mapping?.kind !== "mapped") return repo;
    const matches = items.filter((t) =>
      team === undefined
        ? mapping?.kind === "mapped" && t.teamId === mapping.teamId
        : t.teamId === team || t.key === team,
    );
    const [selected] = matches;
    if (!selected || matches.length !== 1)
      pause("select one granted team by uppercase key (1–7 characters) or team UUID");
    if (mapping?.kind === "mapped" && mapping.teamId !== selected.teamId)
      pause("conflicting projectMap for " + bbProjectId);
    if (
      existing.some(
        (r) =>
          r.bbProjectId !== bbProjectId &&
          r.linearTeamId === selected.teamId &&
          r.linearOrganizationId === selected.organizationId,
      )
    )
      pause("duplicate team binding");
    await workflow(selected.organizationId, selected.teamId);
    return {
      ...repo,
      linearTeamId: selected.teamId,
      linearTeamKey: selected.key,
      linearOrganizationId: selected.organizationId,
    };
  }
  function isCurrent(scope: Scope) {
    return (
      registry
        .get(scope.captainId)
        ?.repos.some(
          (repo) => projectId({ captainId: scope.captainId, repo }) === projectId(scope),
        ) === true
    );
  }
  function current(scope: Scope) {
    const repo = registry
      .get(scope.captainId)
      ?.repos.find((r) => r.bbProjectId === scope.repo.bbProjectId);
    if (!repo || projectId({ ...scope, repo }) !== projectId(scope)) pause("repo binding changed");
    return repo;
  }
  function refresh(scope: Scope, key: string) {
    const repo = current(scope);
    if (repo.linearTeamKey === key) return;
    store.putRepo(scope.captainId, { ...repo, linearTeamKey: key });
    repo.linearTeamKey = key;
  }
  // Concurrent detail reads for one repo may share the grant check, never a later operation.
  const pending = new Map<string, ReturnType<typeof check>>();
  function validate(scope: Scope) {
    const key = projectId(scope);
    const previous = pending.get(key);
    if (previous) return previous;
    const read = check(scope).finally(() => pending.delete(key));
    pending.set(key, read);
    return read;
  }
  async function granted(scope: Scope) {
    const { bbProjectId, linearOrganizationId, linearTeamId } = current(scope);
    const { items, mapping } = await teams(bbProjectId);
    const team = items.find(
      (t) => t.teamId === linearTeamId && t.organizationId === linearOrganizationId,
    );
    if (!team) pause("grant lost for " + bbProjectId, { code: "unauthorized" });
    return { team, mapping, items };
  }
  async function refreshKeys(scopes: readonly Scope[]) {
    const first = scopes[0];
    if (!first) return;
    // Only projectMap is project-specific. Resolve all keys from one complete grant listing.
    const { items } = await teams(first.repo.bbProjectId);
    const keys = new Map(items.map((team) => [team.organizationId + "/" + team.teamId, team.key]));
    for (const scope of scopes) {
      const { linearOrganizationId, linearTeamId } = scope.repo;
      const key = keys.get(linearOrganizationId + "/" + linearTeamId);
      if (key !== undefined) refresh(scope, key);
    }
  }
  async function check(scope: Scope, consistency: "fresh" | "snapshot" = "fresh") {
    const {
      bbProjectId,
      linearOrganizationId: organizationId,
      linearTeamId: teamId,
    } = current(scope);
    if (!teamId || !organizationId) pause(bbProjectId + " is unbound");
    const { team, mapping, items } = await granted(scope);
    if (mapping?.kind === "ambiguous" || (mapping?.kind === "mapped" && mapping.teamId !== teamId))
      pause(
        "projectMap conflict for " +
          bbProjectId +
          "; fix projectMap or run bb captain repo bind " +
          bbProjectId +
          " --team <uuid>",
      );
    if (mapping?.kind !== "mapped")
      warn(
        bbProjectId +
          ": " +
          (mapping?.kind ?? "unmapped") +
          " projectMap; continuing with stored team " +
          teamId,
      );
    const map = await workflow(organizationId, teamId, consistency);
    refresh(scope, team.key);
    return {
      organizationId: team.organizationId,
      teamId: team.teamId,
      mapRevision: map.mapRevision,
      grants: items,
    };
  }
  // A watch owns this validation until a reset or workflow change. Project mappings
  // are project-specific even when two Captains share an installation.
  const watched = new Map<string, ReturnType<typeof check>>();
  function snapshotKey({ repo }: Scope) {
    return [repo.linearOrganizationId, repo.linearTeamId, repo.bbProjectId].join("/");
  }
  function snapshot(scope: Scope) {
    current(scope);
    const key = snapshotKey(scope);
    const existing = watched.get(key);
    if (existing) return existing;
    const read = check(scope, "snapshot").catch((error) => {
      if (watched.get(key) === read) watched.delete(key);
      throw error;
    });
    watched.set(key, read);
    return read;
  }
  function invalidateSnapshot(scope: Scope) {
    const prefix = [scope.repo.linearOrganizationId, scope.repo.linearTeamId, ""].join("/");
    for (const key of watched.keys()) if (key.startsWith(prefix)) watched.delete(key);
  }
  return {
    plan,
    validate,
    refresh,
    refreshKeys,
    current,
    isCurrent,
    snapshot,
    invalidateSnapshot,
    watchRepos: registry.watchRepos,
  };
}
export type Bindings = ReturnType<typeof bindings>;
