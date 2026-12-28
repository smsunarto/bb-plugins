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

/** The cause of a pause that rebinding the repo, or fixing its team mapping, ends. */
export const UNBOUND = { code: "unbound" } as const;
/** The cause of a pause over data that moved while it was read: the same read soon works. */
export const CHANGED = { code: "changed" } as const;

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

export const VALIDATE_TTL_MS = 5 * 60_000;
const INVALIDATE_CODES = new Set([
  "unauthorized",
  "scope_mismatch",
  "wrong_team",
  "conflict",
  "invalid_state_map",
]);

const teamKeyOf = (org: Repo["linearOrganizationId"], team: Repo["linearTeamId"]) =>
  JSON.stringify([org, team]);
const bindingKey = ({ repo }: Scope) =>
  `${teamKeyOf(repo.linearOrganizationId, repo.linearTeamId)}/${repo.bbProjectId}`;

function conflicts(mapping: Teams["projectMap"] | undefined, teamId: Repo["linearTeamId"]) {
  return mapping?.kind === "ambiguous" || (mapping?.kind === "mapped" && mapping.teamId !== teamId);
}

// Order observations by request start so a late reply cannot undo a rename.
function teamKeys() {
  const latest = new Map<string, { key: string; seq: number }>();
  let sequence = 0;
  return {
    begin: () => ++sequence,
    clear: () => latest.clear(),
    get: (id: string) => latest.get(id)?.key,
    record(id: string, key: string, seq: number) {
      const prior = latest.get(id);
      if (prior && prior.seq >= seq) return prior.key;
      latest.set(id, { key, seq });
      return key;
    },
  };
}

export function bindings(
  client: TasksClientV2,
  store: Store,
  registry: Registry,
  warn: (message: string) => void,
  now: () => number = Date.now,
) {
  type Validation = Awaited<ReturnType<typeof check>>;
  const pending = new Map<
    string,
    { read: Promise<Validation>; fresh: boolean; captains: Set<string> }
  >();
  const validated = new Map<
    string,
    { value: Validation; captains: Set<string>; expiresAt: number }
  >();
  const watched = new Map<string, Promise<Validation>>();
  const latestKeys = teamKeys();
  const workflows = new Map<string, { map: Workflow; expiresAt: number }>();
  const pendingWorkflows = new Map<string, { read: Promise<Workflow>; fresh: boolean }>();
  const needsFreshWorkflow = new Set<string>();
  let freshNextWorkflow = false;

  function invalidateCaptain(captainId: string) {
    for (const cache of [validated, pending])
      for (const [key, entry] of cache) if (entry.captains.has(captainId)) cache.delete(key);
  }
  function invalidateTeam(organizationId?: string | null, teamId?: string | null) {
    const team = organizationId && teamId ? teamKeyOf(organizationId, teamId) : undefined;
    for (const cache of [validated, pending, watched])
      for (const key of cache.keys()) if (!team || key.startsWith(team + "/")) cache.delete(key);
    for (const cache of [workflows, pendingWorkflows]) {
      if (team) cache.delete(team);
      else cache.clear();
    }
  }
  registry.onReposChanged?.(invalidateCaptain);
  client.onReset?.(() => {
    invalidateTeam();
    latestKeys.clear();
    needsFreshWorkflow.clear();
    freshNextWorkflow = false;
  });
  client.onFailure?.((error, input) => {
    if (!INVALIDATE_CODES.has(error.code)) return;
    const target =
      typeof input === "object" && input !== null
        ? (input as { organizationId?: string; teamId?: string })
        : undefined;
    const { organizationId, teamId } = target ?? {};
    invalidateTeam(organizationId, teamId);
    if (error.code === "conflict" || error.code === "invalid_state_map") {
      if (organizationId && teamId) needsFreshWorkflow.add(teamKeyOf(organizationId, teamId));
      else freshNextWorkflow = true;
    }
  });

  function workflow(organizationId: string, teamId: string, force = false) {
    const key = teamKeyOf(organizationId, teamId);
    const fresh = force || freshNextWorkflow || needsFreshWorkflow.has(key);
    const active = pendingWorkflows.get(key);
    if (active && (!fresh || active.fresh)) return active.read;
    const cached = workflows.get(key);
    if (!fresh && cached && cached.expiresAt > now()) return Promise.resolve(cached.map);
    workflows.delete(key);
    const read = client
      .getStateMap(
        contract.getStateMap.input.parse({
          organizationId,
          teamId,
          consistency: fresh ? "fresh" : "snapshot",
        }),
      )
      .then((result) => {
        if (!result.ok && result.error.code === "invalid_response")
          pause("invalid_state_map", { code: "invalid_state_map" });
        const map = unwrap(result);
        if (pendingWorkflows.get(key)?.read === read) {
          if (fresh) {
            needsFreshWorkflow.delete(key);
            freshNextWorkflow = false;
          }
          if (workflows.size >= 128) workflows.clear();
          workflows.set(key, { map, expiresAt: now() + VALIDATE_TTL_MS });
        }
        return map;
      })
      .finally(() => {
        if (pendingWorkflows.get(key)?.read === read) pendingWorkflows.delete(key);
      });
    pendingWorkflows.set(key, { read, fresh });
    return read;
  }

  async function teams(bbProjectId: string) {
    let mapping: Teams["projectMap"] | undefined;
    const page = await collectEvidence<Teams["items"][number]>(async (cursor) => {
      const result = await client.listTeams(
        contract.listTeams.input.parse({ bbProjectId, limit: 500, cursor }),
      );
      if (result.ok) {
        if (cursor !== undefined && JSON.stringify(mapping) !== JSON.stringify(result.projectMap))
          pause("inconsistent projectMap", CHANGED);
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
    if (!repo || projectId({ ...scope, repo }) !== projectId(scope))
      pause("repo binding changed", UNBOUND);
    return repo;
  }

  const isCurrent = (scope: Scope) =>
    registry
      .get(scope.captainId)
      ?.repos.some(
        (repo) => projectId({ captainId: scope.captainId, repo }) === projectId(scope),
      ) === true;

  function applyKey(scope: Scope, key: string) {
    const repo = current(scope);
    if (repo.linearTeamKey === key) return;
    store.putRepo(scope.captainId, { ...repo, linearTeamKey: key });
    repo.linearTeamKey = key;
  }

  function refresh(scope: Scope, key: string) {
    const seq = latestKeys.begin();
    applyKey(scope, key);
    latestKeys.record(
      teamKeyOf(scope.repo.linearOrganizationId, scope.repo.linearTeamId),
      key,
      seq,
    );
  }

  // A watch can outlive a rename. Cached grants can apply a known key locally,
  // but only a new Linear read can replace it for other Captains.
  function sync(scope: Scope, value: Validation) {
    const key = latestKeys.get(teamKeyOf(value.organizationId, value.teamId)) ?? value.teamKey;
    applyKey(scope, key);
    if (key === value.teamKey) return value;
    const grants = value.grants.map((grant) =>
      grant.organizationId === value.organizationId && grant.teamId === value.teamId
        ? { ...grant, key }
        : grant,
    );
    return { ...value, teamKey: key, grants };
  }

  async function check(repo: Repo, fresh = false) {
    const { bbProjectId, linearOrganizationId: organizationId, linearTeamId: teamId } = repo;
    if (!teamId || !organizationId) pause(`${bbProjectId} is unbound`, UNBOUND);
    const id = teamKeyOf(organizationId, teamId);
    const seq = latestKeys.begin();
    const { items, mapping } = await teams(bbProjectId);
    const team = items.find((t) => t.teamId === teamId && t.organizationId === organizationId);
    if (!team) pause(`grant lost for ${bbProjectId}`, { code: "unauthorized" });
    if (conflicts(mapping, teamId))
      pause(
        `projectMap conflict for ${bbProjectId}; fix projectMap or run bb captain repo bind ${bbProjectId} --team <uuid>`,
        UNBOUND,
      );
    if (mapping?.kind !== "mapped")
      warn(
        `${bbProjectId}: ${mapping?.kind ?? "unmapped"} projectMap; continuing with stored team ${teamId}`,
      );
    latestKeys.record(id, team.key, seq);
    const map = await workflow(organizationId, teamId, fresh);
    return {
      organizationId: team.organizationId,
      teamId: team.teamId,
      mapRevision: map.mapRevision,
      grants: items,
      teamKey: team.key,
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
        linearTeamId: null,
        linearTeamKey: null,
        linearOrganizationId: null,
      };
      if (unbound && team !== undefined) pause("choose --team or --unbound");
      if (unbound) return repo;
      const { items, mapping } = await teams(bbProjectId);
      if (mapping?.kind === "ambiguous")
        pause(`ambiguous projectMap for ${bbProjectId}; fix projectMap`, UNBOUND);
      if (team === undefined && mapping?.kind !== "mapped") return repo;
      const matches = items.filter((t) =>
        team === undefined
          ? mapping?.kind === "mapped" && t.teamId === mapping.teamId
          : t.teamId === team || t.key === team,
      );
      const [selected] = matches;
      if (!selected || matches.length !== 1)
        pause("select one granted team by uppercase key (1–7 characters) or team UUID", UNBOUND);
      if (mapping?.kind === "mapped" && mapping.teamId !== selected.teamId)
        pause(`conflicting projectMap for ${bbProjectId}`, UNBOUND);
      if (
        existing.some(
          (r) =>
            r.bbProjectId !== bbProjectId &&
            r.linearTeamId === selected.teamId &&
            r.linearOrganizationId === selected.organizationId,
        )
      )
        pause("duplicate team binding", UNBOUND);
      await workflow(selected.organizationId, selected.teamId, true);
      return {
        ...repo,
        linearTeamId: selected.teamId,
        linearTeamKey: selected.key,
        linearOrganizationId: selected.organizationId,
      };
    },
    async validate(scope: Scope, { fresh = false } = {}) {
      const repo = current(scope);
      const key = bindingKey(scope);
      const cached = validated.get(key);
      if (!fresh && cached && cached.expiresAt > now()) {
        cached.captains.add(scope.captainId);
        return sync(scope, cached.value);
      }
      validated.delete(key);
      let entry = pending.get(key);
      if (!entry || (fresh && !entry.fresh)) {
        entry = { read: check(repo, fresh), fresh, captains: new Set() };
        pending.set(key, entry);
      }
      entry.captains.add(scope.captainId);
      try {
        const value = await entry.read;
        if (pending.get(key) === entry)
          validated.set(key, {
            value,
            captains: entry.captains,
            expiresAt: now() + VALIDATE_TTL_MS,
          });
        return sync(scope, value);
      } finally {
        if (pending.get(key) === entry) pending.delete(key);
      }
    },
    refresh,
    async refreshKeys(scopes: readonly Scope[]) {
      const first = scopes[0];
      if (!first) return;
      // Only projectMap is project-specific. Resolve all keys from one complete grant listing.
      const seq = latestKeys.begin();
      const { items, mapping } = await teams(first.repo.bbProjectId);
      const keys = new Map(items.map((t) => [teamKeyOf(t.organizationId, t.teamId), t.key]));
      for (const scope of scopes) {
        const { repo } = scope;
        const id = teamKeyOf(repo.linearOrganizationId, repo.linearTeamId);
        const key = keys.get(id);
        const conflict = scope === first && conflicts(mapping, repo.linearTeamId);
        if (conflict || key === undefined || key !== repo.linearTeamKey) {
          const binding = bindingKey(scope);
          validated.delete(binding);
          pending.delete(binding);
          if (conflict || key === undefined) watched.delete(binding);
        }
        if (key !== undefined) applyKey(scope, latestKeys.record(id, key, seq));
      }
    },
    current,
    isCurrent,
    async snapshot(scope: Scope) {
      const repo = current(scope);
      const key = bindingKey(scope);
      let read = watched.get(key);
      if (!read) {
        read = check(repo).catch((error) => {
          if (watched.get(key) === read) watched.delete(key);
          throw error;
        });
        watched.set(key, read);
      }
      return sync(scope, await read);
    },
    dropWatched({ repo }: Scope) {
      const prefix = `${teamKeyOf(repo.linearOrganizationId, repo.linearTeamId)}/`;
      for (const key of watched.keys()) if (key.startsWith(prefix)) watched.delete(key);
    },
    invalidateSnapshot({ repo }: Scope) {
      invalidateTeam(repo.linearOrganizationId, repo.linearTeamId);
    },
    invalidateValidation: (scope?: Scope) =>
      scope
        ? invalidateTeam(scope.repo.linearOrganizationId, scope.repo.linearTeamId)
        : invalidateTeam(),
    watchRepos: registry.watchRepos,
  };
}
export type Bindings = ReturnType<typeof bindings>;
