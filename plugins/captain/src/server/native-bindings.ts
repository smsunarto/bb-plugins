import type { Registry } from "./registry.ts";
import type { Repo, Store } from "./store.ts";
import { TasksError } from "./tasks-client.ts";
import { collectEvidence, type TasksClientV2 } from "./tasks-v2.ts";
import { contract, type Failure, type Result } from "./tasks-v2-contract.ts";

type Teams = Extract<Result<"listTeams">, { ok: true }>;
type Workflow = Extract<Result<"getStateMap">, { ok: true }>;
export type Selection = { team?: string; unbound?: boolean };
export type Scope = { captainId: string; repo: Repo };

export const projectId = ({ captainId, repo }: Scope) =>
  JSON.stringify([captainId, repo.bbProjectId, repo.linearOrganizationId, repo.linearTeamId]);

export function pause(message: string, cause?: unknown): never {
  throw new TasksError(`Paused: ${message}`, { cause, timedOut: false });
}

export function unwrap<T>(value: T | Failure): Exclude<T, Failure> {
  if (typeof value === "object" && value && "ok" in value && value.ok === false) {
    const { error } = value as Failure;
    throw new TasksError(
      `${error.code === "wrong_team" ? "Paused until rebind: " : ""}${error.code} ${error.message}`,
      { cause: error, timedOut: error.outcome === "unknown" },
    );
  }
  return value as Exclude<T, Failure>;
}

export const VALIDATE_TTL_MS = 30_000;
const INVALIDATE_CODES = new Set([
  "unauthorized",
  "scope_mismatch",
  "wrong_team",
  "conflict",
  "invalid_state_map",
]);

export function bindings(
  client: TasksClientV2,
  store: Store,
  registry: Registry,
  warn: (message: string) => void,
  now: () => number = Date.now,
) {
  const maps = new Map<string, Workflow>();
  // Concurrent detail reads for one repo may share the grant check, and recent
  // successful validations are reused for a short TTL until any binding or grant fault.
  const pending = new Map<string, ReturnType<typeof check>>();
  const validated = new Map<
    string,
    { scope: Scope; value: Awaited<ReturnType<typeof check>>; expiresAt: number }
  >();
  // A watch owns this validation until a reset or workflow change. Project mappings
  // are project-specific even when two Captains share an installation.
  const watched = new Map<string, ReturnType<typeof check>>();

  function invalidateCaptain(captainId: string) {
    for (const [key, entry] of validated)
      if (entry.scope.captainId === captainId) validated.delete(key);
  }
  function invalidateTeam(
    organizationId: string | null | undefined,
    teamId: string | null | undefined,
  ) {
    if (!organizationId || !teamId) {
      validated.clear();
      return;
    }
    for (const [key, entry] of validated) {
      if (
        entry.scope.repo.linearOrganizationId === organizationId &&
        entry.scope.repo.linearTeamId === teamId
      )
        validated.delete(key);
    }
  }
  registry.onReposChanged?.(invalidateCaptain);
  client.onReset?.(() => validated.clear());
  client.onFailure?.((error, input) => {
    if (!INVALIDATE_CODES.has(error.code)) return;
    const target =
      typeof input === "object" && input !== null
        ? (input as { organizationId?: string; teamId?: string })
        : undefined;
    invalidateTeam(target?.organizationId, target?.teamId);
  });

  async function workflow(
    organizationId: string,
    teamId: string,
    consistency: "fresh" | "snapshot" = "fresh",
  ) {
    const result = await client.getStateMap(
      contract.getStateMap.input.parse({ organizationId, teamId, consistency }),
    );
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

  function current(scope: Scope) {
    const repo = registry
      .get(scope.captainId)
      ?.repos.find((r) => r.bbProjectId === scope.repo.bbProjectId);
    if (!repo || projectId({ ...scope, repo }) !== projectId(scope)) pause("repo binding changed");
    return repo;
  }

  const isCurrent = (scope: Scope) =>
    registry
      .get(scope.captainId)
      ?.repos.some(
        (repo) => projectId({ captainId: scope.captainId, repo }) === projectId(scope),
      ) === true;

  function refresh(scope: Scope, key: string) {
    const repo = current(scope);
    if (repo.linearTeamKey === key) return;
    store.putRepo(scope.captainId, { ...repo, linearTeamKey: key });
    repo.linearTeamKey = key;
  }

  async function check(scope: Scope, consistency: "fresh" | "snapshot" = "fresh") {
    const {
      bbProjectId,
      linearOrganizationId: organizationId,
      linearTeamId: teamId,
    } = current(scope);
    if (!teamId || !organizationId) pause(`${bbProjectId} is unbound`);
    const { items, mapping } = await teams(bbProjectId);
    const team = items.find((t) => t.teamId === teamId && t.organizationId === organizationId);
    if (!team) pause(`grant lost for ${bbProjectId}`, { code: "unauthorized" });
    if (mapping?.kind === "ambiguous" || (mapping?.kind === "mapped" && mapping.teamId !== teamId))
      pause(
        `projectMap conflict for ${bbProjectId}; fix projectMap or run bb captain repo bind ${bbProjectId} --team <uuid>`,
      );
    if (mapping?.kind !== "mapped")
      warn(
        `${bbProjectId}: ${mapping?.kind ?? "unmapped"} projectMap; continuing with stored team ${teamId}`,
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

  return {
    async plan(
      bbProjectId: string,
      { team, unbound }: Selection,
      existing: readonly Repo[],
    ): Promise<Repo> {
      const repo: Repo = {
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
        pause(`ambiguous projectMap for ${bbProjectId}; fix projectMap`);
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
        pause(`conflicting projectMap for ${bbProjectId}`);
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
    },
    validate(scope: Scope) {
      current(scope);
      const key = projectId(scope);
      const cached = validated.get(key);
      if (cached && cached.expiresAt > now()) return Promise.resolve(cached.value);
      if (cached) validated.delete(key);
      let read = pending.get(key);
      if (!read) {
        read = check(scope)
          .then((value) => {
            if (isCurrent(scope))
              validated.set(key, { scope, value, expiresAt: now() + VALIDATE_TTL_MS });
            return value;
          })
          .catch((error) => {
            validated.delete(key);
            throw error;
          })
          .finally(() => pending.delete(key));
        pending.set(key, read);
      }
      return read;
    },
    refresh,
    async refreshKeys(scopes: readonly Scope[]) {
      const first = scopes[0];
      if (!first) return;
      // Only projectMap is project-specific. Resolve all keys from one complete grant listing.
      const { items } = await teams(first.repo.bbProjectId);
      const keys = new Map(items.map((t) => [`${t.organizationId}/${t.teamId}`, t.key]));
      for (const scope of scopes) {
        const key = keys.get(`${scope.repo.linearOrganizationId}/${scope.repo.linearTeamId}`);
        if (key !== undefined) {
          if (scope.repo.linearTeamKey !== key) validated.delete(projectId(scope));
          refresh(scope, key);
        }
      }
    },
    current,
    isCurrent,
    snapshot(scope: Scope) {
      current(scope);
      const key = `${scope.repo.linearOrganizationId}/${scope.repo.linearTeamId}/${scope.repo.bbProjectId}`;
      let read = watched.get(key);
      if (!read) {
        read = check(scope, "snapshot").catch((error) => {
          if (watched.get(key) === read) watched.delete(key);
          throw error;
        });
        watched.set(key, read);
      }
      return read;
    },
    invalidateSnapshot({ repo }: Scope) {
      invalidateTeam(repo.linearOrganizationId, repo.linearTeamId);
      const prefix = `${repo.linearOrganizationId}/${repo.linearTeamId}/`;
      for (const key of watched.keys()) if (key.startsWith(prefix)) watched.delete(key);
    },
    invalidateValidation: (scope?: Scope) =>
      scope
        ? invalidateTeam(scope.repo.linearOrganizationId, scope.repo.linearTeamId)
        : validated.clear(),
    watchRepos: registry.watchRepos,
  };
}
export type Bindings = ReturnType<typeof bindings>;
