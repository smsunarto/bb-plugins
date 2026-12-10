/**
 * The issue operations bb's agent tools (tools.ts), the linked-issue card
 * (rpc.ts) and `bb linear session start` (outbound.ts) run as the installed
 * app: read an issue, comment, update, create, and start a session. Each is a
 * fixed GraphQL document; no caller passes GraphQL of its own. Every call
 * goes through `Linear.request`, so the workspace's rate gate (rate-gate.ts)
 * admits it. Field names follow Linear's published SDL.
 *
 * Scope: the app sees only the teams a workspace admin granted it at install.
 * Writes check the issue's team against that list (read live, cached a few
 * minutes) before they change anything, and Linear refuses the rest itself.
 */
import { Effect, Schema } from "effect";
import { Linear, type LinearCallError } from "./linear.ts";
import { LinearGraphqlError } from "./linear-http.ts";
import type { Admission } from "./rate-gate.ts";

/** A request the tool refuses before or instead of calling Linear; `message` is safe to show. */
export class IssueRefused extends Schema.TaggedError<IssueRefused>()("IssueRefused", {
  message: Schema.String,
}) {}

export type IssueError = LinearCallError | IssueRefused;

/** How long the granted-teams list is reused before it is read again. */
export const TEAMS_TTL_MS = 5 * 60_000;
/** Bounds on what an issue read returns, so one issue never floods a turn. */
export const READ_LIMITS = {
  description: 20_000,
  comments: 20,
  comment: 2_000,
  children: 50,
  labels: 50,
} as const;

const Named = Schema.Struct({ name: Schema.String });
const Person = Schema.NullOr(
  Schema.Struct({ name: Schema.String, displayName: Schema.optional(Schema.String) }),
);
const State = Schema.Struct({ name: Schema.String, type: Schema.String, color: Schema.String });
const Team = Schema.Struct({ id: Schema.String, key: Schema.String, name: Schema.String });

const ISSUE_DETAIL = `query IssueDetail($id: String!) {
  issue(id: $id) {
    id identifier title description url priority priorityLabel
    state { name type color }
    assignee { name displayName }
    team { id key name }
    labels(first: ${READ_LIMITS.labels}) { nodes { name } }
    parent { identifier title }
    children(first: ${READ_LIMITS.children}) {
      nodes { identifier title state { name type color } }
      pageInfo { hasNextPage }
    }
    comments(first: ${READ_LIMITS.comments}) {
      nodes { id body createdAt user { name displayName } botActor { name } parent { id } }
      pageInfo { hasNextPage }
    }
  }
}`;

export const IssueDetail = Schema.Struct({
  issue: Schema.Struct({
    id: Schema.String,
    identifier: Schema.String,
    title: Schema.String,
    description: Schema.optional(Schema.NullOr(Schema.String)),
    url: Schema.String,
    priority: Schema.Number,
    priorityLabel: Schema.String,
    state: State,
    assignee: Schema.optional(Person),
    team: Team,
    labels: Schema.Struct({ nodes: Schema.Array(Named) }),
    parent: Schema.optional(
      Schema.NullOr(Schema.Struct({ identifier: Schema.String, title: Schema.String })),
    ),
    children: Schema.Struct({
      nodes: Schema.Array(
        Schema.Struct({ identifier: Schema.String, title: Schema.String, state: State }),
      ),
      pageInfo: Schema.Struct({ hasNextPage: Schema.Boolean }),
    }),
    comments: Schema.Struct({
      nodes: Schema.Array(
        Schema.Struct({
          id: Schema.String,
          body: Schema.String,
          createdAt: Schema.String,
          user: Schema.optional(Person),
          botActor: Schema.optional(Schema.NullOr(Named)),
          parent: Schema.optional(Schema.NullOr(Schema.Struct({ id: Schema.String }))),
        }),
      ),
      pageInfo: Schema.Struct({ hasNextPage: Schema.Boolean }),
    }),
  }),
});
export type IssueDetail = (typeof IssueDetail.Type)["issue"];

const ISSUE_STATE = `query IssueState($id: String!) {
  issue(id: $id) { id identifier title url state { name type color } }
}`;

const IssueState = Schema.Struct({
  issue: Schema.Struct({
    id: Schema.String,
    identifier: Schema.String,
    title: Schema.String,
    url: Schema.String,
    state: State,
  }),
});
export type IssueState = (typeof IssueState.Type)["issue"];

const ISSUE_SCOPE = `query IssueScope($id: String!) {
  issue(id: $id) {
    id identifier title url
    team { id key name states(first: 100) { nodes { id name type } } }
  }
}`;

const IssueScope = Schema.Struct({
  issue: Schema.Struct({
    id: Schema.String,
    identifier: Schema.String,
    title: Schema.String,
    url: Schema.String,
    team: Schema.Struct({
      id: Schema.String,
      key: Schema.String,
      name: Schema.String,
      states: Schema.Struct({
        nodes: Schema.Array(
          Schema.Struct({ id: Schema.String, name: Schema.String, type: Schema.String }),
        ),
      }),
    }),
  }),
});
export type IssueScope = (typeof IssueScope.Type)["issue"];

const GRANTED_TEAMS = `query GrantedTeams($after: String) {
  teams(first: 250, after: $after) { nodes { id key name } pageInfo { hasNextPage endCursor } }
}`;
const GrantedTeams = Schema.Struct({
  teams: Schema.Struct({
    nodes: Schema.Array(Team),
    pageInfo: Schema.Struct({
      hasNextPage: Schema.Boolean,
      endCursor: Schema.optional(Schema.NullOr(Schema.String)),
    }),
  }),
});
/** Pages of 250 the granted-teams read follows at most (5,000 teams). */
const TEAM_PAGES = 20;

const TEAM_STATES = `query TeamStates($id: String!) {
  team(id: $id) { id key name states(first: 100) { nodes { id name type } } }
}`;
const TeamStates = Schema.Struct({ team: IssueScope.fields.issue.fields.team });

/** The labels named in `filter` (built by `labelFilter`), not every label of the workspace. */
const LABELS = `query TeamLabels($filter: IssueLabelFilter!) {
  issueLabels(first: 100, filter: $filter) { nodes { id name isGroup team { id } } }
}`;

/** The team's and the workspace's non-group labels with one of `names`, compared without case. */
const labelFilter = (teamId: string, names: readonly string[]) => ({
  and: [
    { or: [{ team: { id: { eq: teamId } } }, { team: { null: true } }] },
    { isGroup: { eq: false } },
    { or: names.map((name) => ({ name: { eqIgnoreCase: name.trim() } })) },
  ],
});
const Labels = Schema.Struct({
  issueLabels: Schema.Struct({
    nodes: Schema.Array(
      Schema.Struct({
        id: Schema.String,
        name: Schema.String,
        isGroup: Schema.Boolean,
        team: Schema.optional(Schema.NullOr(Schema.Struct({ id: Schema.String }))),
      }),
    ),
  }),
});

const USERS = `query FindUser($q: String!) {
  users(first: 5, filter: { active: { eq: true }, or: [
    { email: { eqIgnoreCase: $q } }, { displayName: { eqIgnoreCase: $q } }, { name: { eqIgnoreCase: $q } }
  ] }) { nodes { id name displayName } }
}`;
const Users = Schema.Struct({
  users: Schema.Struct({
    nodes: Schema.Array(
      Schema.Struct({ id: Schema.String, name: Schema.String, displayName: Schema.String }),
    ),
  }),
});

const COMMENT_CREATE = `mutation CommentCreate($input: CommentCreateInput!) {
  commentCreate(input: $input) { success comment { id url } }
}`;
const CommentCreated = Schema.Struct({
  commentCreate: Schema.Struct({
    success: Schema.Boolean,
    comment: Schema.optional(
      Schema.NullOr(Schema.Struct({ id: Schema.String, url: Schema.String })),
    ),
  }),
});

const ISSUE_UPDATE = `mutation IssueUpdate($id: String!, $input: IssueUpdateInput!) {
  issueUpdate(id: $id, input: $input) {
    success
    issue { identifier url priorityLabel state { name } assignee { name } labels(first: 50) { nodes { name } } }
  }
}`;
const IssueResult = Schema.Struct({
  identifier: Schema.String,
  url: Schema.String,
  priorityLabel: Schema.optional(Schema.String),
  state: Schema.optional(Named),
  assignee: Schema.optional(Schema.NullOr(Named)),
  labels: Schema.optional(Schema.Struct({ nodes: Schema.Array(Named) })),
  title: Schema.optional(Schema.String),
});
const IssueUpdated = Schema.Struct({
  issueUpdate: Schema.Struct({
    success: Schema.Boolean,
    issue: Schema.optional(Schema.NullOr(IssueResult)),
  }),
});

const ISSUE_CREATE = `mutation IssueCreate($input: IssueCreateInput!) {
  issueCreate(input: $input) {
    success
    issue { identifier title url priorityLabel state { name } assignee { name } labels(first: 50) { nodes { name } } }
  }
}`;
const IssueCreated = Schema.Struct({
  issueCreate: Schema.Struct({
    success: Schema.Boolean,
    issue: Schema.optional(Schema.NullOr(IssueResult)),
  }),
});
export type IssueResult = typeof IssueResult.Type;

const SESSION_CREATE = `mutation AgentSessionCreateOnIssue($input: AgentSessionCreateOnIssue!) {
  agentSessionCreateOnIssue(input: $input) { success agentSession { id url } }
}`;
const SessionCreated = Schema.Struct({
  agentSessionCreateOnIssue: Schema.Struct({
    success: Schema.Boolean,
    agentSession: Schema.Struct({
      id: Schema.String,
      url: Schema.optional(Schema.NullOr(Schema.String)),
    }),
  }),
});

const request = <S extends Schema.Top & { readonly DecodingServices: never }>(
  organizationId: string,
  query: string,
  variables: Record<string, unknown>,
  schema: S,
  admission: Admission,
) =>
  Linear.use((linear) => linear.request(organizationId, { query, variables }, schema, admission));

const refusedUnlessSuccess = (field: string) =>
  new LinearGraphqlError({ status: 200, messages: [`${field} answered success: false`] });

/**
 * An issue identifier (`ENG-123`) or a Linear issue UUID. Anything else is
 * refused before it reaches Linear, so a tool argument never becomes part of
 * a request beyond a typed variable.
 */
export function issueRef(value: string): string | null {
  const trimmed = value.trim();
  if (/^[A-Za-z][A-Za-z0-9_]{0,9}-\d{1,9}$/.test(trimmed)) return trimmed.toUpperCase();
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(trimmed)) {
    return trimmed.toLowerCase();
  }
  return null;
}

export interface Team {
  id: string;
  key: string;
  name: string;
}

/** Linear's priorities by name, as `IssueUpdateInput.priority` takes them. */
export const PRIORITIES = { none: 0, urgent: 1, high: 2, medium: 3, low: 4 } as const;
export type PriorityName = keyof typeof PRIORITIES;

export interface IssueChanges {
  /** A workflow state of the issue's team, by name. */
  state?: string;
  /** Labels to add and remove, by name. */
  addLabels?: readonly string[];
  removeLabels?: readonly string[];
  /** A user's email, display name or name; `null` unassigns. */
  assignee?: string | null;
  priority?: PriorityName;
}

export function issueApi(deps: { now: () => number }) {
  /** Granted teams per workspace, read at most every TEAMS_TTL_MS. */
  const teams = new Map<string, { at: number; teams: readonly Team[] }>();

  const cachedTeams = (organizationId: string) => {
    const hit = teams.get(organizationId);
    return hit !== undefined && deps.now() - hit.at < TEAMS_TTL_MS ? hit.teams : null;
  };

  /**
   * The teams the app was granted, every page. `admission` pays for the first
   * page when it is read; a workspace with more than 250 teams pays for each
   * further page as it reads it, so no page goes past the rate gate unpaid.
   */
  const grantedTeams = (organizationId: string, admission: Admission) =>
    Effect.suspend(() => {
      const cached = cachedTeams(organizationId);
      if (cached !== null) return Effect.succeed(cached);
      return Effect.gen(function* () {
        const all: Team[] = [];
        let after: string | null = null;
        for (let page = 0; page < TEAM_PAGES; page++) {
          const data: typeof GrantedTeams.Type = yield* request(
            organizationId,
            GRANTED_TEAMS,
            { after },
            GrantedTeams,
            page === 0 ? admission : { tokens: 1, stream: admission.stream ?? false },
          );
          all.push(...data.teams.nodes);
          after = data.teams.pageInfo.endCursor ?? null;
          if (!data.teams.pageInfo.hasNextPage || after === null) break;
        }
        teams.set(organizationId, { at: deps.now(), teams: all });
        return all as readonly Team[];
      });
    });

  /** Refuses a team the app was not granted, naming the ones it was. */
  const requireGranted = (team: { id: string; key: string }, granted: readonly Team[]) =>
    granted.some((candidate) => candidate.id === team.id)
      ? Effect.void
      : Effect.fail(
          new IssueRefused({
            message: `Team ${team.key} is not among the teams this Linear workspace granted bb (${granted.map((t) => t.key).join(", ") || "none"}). A workspace admin can grant it by installing again with \`bb linear install\`.`,
          }),
        );

  const notFound = (ref: string) => (error: LinearCallError) =>
    error._tag === "LinearGraphqlError" && error.status < 500
      ? new IssueRefused({
          message: `Linear has no issue ${ref} that bb can see: it does not exist, or it is in a team the workspace did not grant bb (${error.messages.join("; ")}).`,
        })
      : error;

  /** How many calls the granted-teams read adds when it is not cached. */
  const teamsCost = (organizationId: string) => (cachedTeams(organizationId) === null ? 1 : 0);

  const getIssue = (organizationId: string, ref: string, admission: Admission) =>
    request(organizationId, ISSUE_DETAIL, { id: ref }, IssueDetail, admission).pipe(
      Effect.map((data) => data.issue),
      Effect.mapError(notFound(ref)),
    );

  const issueState = (organizationId: string, ref: string, admission: Admission) =>
    request(organizationId, ISSUE_STATE, { id: ref }, IssueState, admission).pipe(
      Effect.map((data) => data.issue),
      Effect.mapError(notFound(ref)),
    );

  /** The issue with its team, refused unless the team was granted. Prepays `extra` later calls. */
  const scopedIssue = (organizationId: string, ref: string, extra: number, stream: boolean) =>
    Effect.gen(function* () {
      const cost = 1 + teamsCost(organizationId) + extra;
      const issue = yield* request(organizationId, ISSUE_SCOPE, { id: ref }, IssueScope, {
        tokens: cost,
        stream,
      }).pipe(
        Effect.map((data) => data.issue),
        Effect.mapError(notFound(ref)),
      );
      // Paid above; a further page of teams is admitted as this call was (stream or not).
      const granted = yield* grantedTeams(organizationId, { tokens: 0, stream });
      yield* requireGranted(issue.team, granted);
      return issue;
    });

  const labelIds = (organizationId: string, teamId: string, names: readonly string[]) =>
    Effect.gen(function* () {
      // Paid by the first call of the update or create (resolutionCost).
      const data = yield* request(
        organizationId,
        LABELS,
        { filter: labelFilter(teamId, names) },
        Labels,
        { tokens: 0 },
      );
      // A team label wins over a workspace label of the same name.
      const byName = new Map<string, string>();
      for (const label of data.issueLabels.nodes) {
        if (label.isGroup) continue;
        const key = label.name.toLowerCase();
        if (!byName.has(key) || label.team != null) byName.set(key, label.id);
      }
      const ids: string[] = [];
      const missing: string[] = [];
      for (const name of names) {
        const id = byName.get(name.trim().toLowerCase());
        if (id === undefined) missing.push(name);
        else ids.push(id);
      }
      if (missing.length > 0) {
        return yield* new IssueRefused({
          message: `No label named ${missing.map((m) => `"${m}"`).join(", ")} in this team or the workspace (names match exactly, ignoring case; label groups cannot be applied).`,
        });
      }
      return ids;
    });

  const userId = (organizationId: string, query: string) =>
    Effect.gen(function* () {
      const data = yield* request(organizationId, USERS, { q: query.trim() }, Users, { tokens: 0 });
      const [first, second] = data.users.nodes;
      if (first === undefined) {
        return yield* new IssueRefused({
          message: `No active Linear user matches "${query}" by email, display name or name.`,
        });
      }
      if (second !== undefined) {
        return yield* new IssueRefused({
          message: `"${query}" matches more than one Linear user (${data.users.nodes.map((u) => u.displayName).join(", ")}); pass an email.`,
        });
      }
      return first.id;
    });

  const stateId = (team: IssueScope["team"], name: string) => {
    const state = team.states.nodes.find(
      (candidate) => candidate.name.toLowerCase() === name.trim().toLowerCase(),
    );
    return state === undefined
      ? Effect.fail(
          new IssueRefused({
            message: `Team ${team.key} has no workflow state "${name}". Its states: ${team.states.nodes.map((s) => s.name).join(", ")}.`,
          }),
        )
      : Effect.succeed(state.id);
  };

  /** Calls `changes` needs beyond the issue read and the mutation. */
  const resolutionCost = (changes: {
    addLabels?: readonly string[];
    removeLabels?: readonly string[];
    assignee?: string | null;
  }) =>
    ((changes.addLabels?.length ?? 0) + (changes.removeLabels?.length ?? 0) > 0 ? 1 : 0) +
    (typeof changes.assignee === "string" ? 1 : 0);

  /** The `IssueUpdateInput`/`IssueCreateInput` fields for `changes`, resolved by name in `team`. */
  const resolve = (
    organizationId: string,
    team: IssueScope["team"],
    changes: IssueChanges,
    mode: "create" | "update",
  ) =>
    Effect.gen(function* () {
      const input: Record<string, unknown> = {};
      if (changes.state !== undefined) input.stateId = yield* stateId(team, changes.state);
      const add = changes.addLabels ?? [];
      const remove = changes.removeLabels ?? [];
      if (add.length + remove.length > 0) {
        const ids = yield* labelIds(organizationId, team.id, [...add, ...remove]);
        // A new issue takes its labels whole; an update adds and removes.
        if (add.length > 0)
          input[mode === "create" ? "labelIds" : "addedLabelIds"] = ids.slice(0, add.length);
        if (remove.length > 0) input.removedLabelIds = ids.slice(add.length);
      }
      if (changes.assignee === null) input.assigneeId = null;
      else if (changes.assignee !== undefined) {
        input.assigneeId = yield* userId(organizationId, changes.assignee);
      }
      if (changes.priority !== undefined) input.priority = PRIORITIES[changes.priority];
      return input;
    });

  return {
    getIssue,
    issueState,
    grantedTeams,
    teamsCost,

    /** Posts a comment on the issue; one call after the scope read. */
    comment: (organizationId: string, ref: string, body: string) =>
      Effect.gen(function* () {
        const issue = yield* scopedIssue(organizationId, ref, 1, true);
        const data = yield* request(
          organizationId,
          COMMENT_CREATE,
          { input: { issueId: issue.id, body } },
          CommentCreated,
          { tokens: 0 },
        );
        if (!data.commentCreate.success) return yield* refusedUnlessSuccess("commentCreate");
        return { issue, url: data.commentCreate.comment?.url ?? issue.url };
      }),

    update: (organizationId: string, ref: string, changes: IssueChanges) =>
      Effect.gen(function* () {
        const issue = yield* scopedIssue(organizationId, ref, 1 + resolutionCost(changes), true);
        const input = yield* resolve(organizationId, issue.team, changes, "update");
        const data = yield* request(
          organizationId,
          ISSUE_UPDATE,
          { id: issue.id, input },
          IssueUpdated,
          { tokens: 0 },
        );
        if (!data.issueUpdate.success || !data.issueUpdate.issue) {
          return yield* refusedUnlessSuccess("issueUpdate");
        }
        return { id: issue.id, issue: data.issueUpdate.issue };
      }),

    /**
     * Creates an issue in `teamKey`, or a sub-issue of `parent` (in the
     * parent's team unless `teamKey` names another granted team).
     */
    create: (
      organizationId: string,
      input: {
        teamKey: string | null;
        parent: string | null;
        title: string;
        description: string | null;
        changes: IssueChanges;
      },
    ) =>
      Effect.gen(function* () {
        // Every call this create makes is paid by its first one (rate-gate.ts).
        const tail = resolutionCost(input.changes) + 1;
        const wanted = input.teamKey?.toLowerCase() ?? null;
        const teamByKey = (granted: readonly Team[]) => {
          const match = granted.find((candidate) => candidate.key.toLowerCase() === wanted);
          return match === undefined
            ? Effect.fail(
                new IssueRefused({
                  message: `Team ${input.teamKey} is not among the teams this Linear workspace granted bb (${granted.map((t) => t.key).join(", ") || "none"}).`,
                }),
              )
            : Effect.succeed(match);
        };
        const teamStates = (id: string, admission: Admission) =>
          request(organizationId, TEAM_STATES, { id }, TeamStates, admission).pipe(
            Effect.map((data) => data.team),
          );
        let team: IssueScope["team"];
        let parentId: string | null = null;
        if (input.parent !== null) {
          const parent = yield* scopedIssue(
            organizationId,
            input.parent,
            (wanted === null ? 0 : 1) + tail,
            true,
          );
          parentId = parent.id;
          team = parent.team;
          if (wanted !== null && wanted !== team.key.toLowerCase()) {
            const match = yield* teamByKey(
              yield* grantedTeams(organizationId, { tokens: 0, stream: true }),
            );
            team = yield* teamStates(match.id, { tokens: 0 });
          }
        } else if (wanted !== null) {
          const total = teamsCost(organizationId) + 1 + tail;
          const cold = teamsCost(organizationId) === 1;
          const granted = yield* grantedTeams(organizationId, { tokens: total, stream: true });
          const match = yield* teamByKey(granted);
          team = yield* teamStates(
            match.id,
            cold ? { tokens: 0 } : { tokens: total, stream: true },
          );
        } else {
          return yield* new IssueRefused({
            message: "Name the team (its key, such as ENG) or a parent issue to create under.",
          });
        }
        const resolved = yield* resolve(organizationId, team, input.changes, "create");
        const data = yield* request(
          organizationId,
          ISSUE_CREATE,
          {
            input: {
              teamId: team.id,
              title: input.title,
              ...(input.description ? { description: input.description } : {}),
              ...(parentId ? { parentId } : {}),
              ...resolved,
            },
          },
          IssueCreated,
          { tokens: 0 },
        );
        if (!data.issueCreate.success || !data.issueCreate.issue) {
          return yield* refusedUnlessSuccess("issueCreate");
        }
        return data.issueCreate.issue;
      }),

    /**
     * Reads the issue a session will be created on, refused unless its team
     * was granted; prepays the create that follows (`tokens: 2` + teams).
     */
    sessionTarget: (organizationId: string, ref: string) =>
      scopedIssue(organizationId, ref, 1, false),

    /** Creates an agent session on the issue (Linear's `agentSessionCreateOnIssue`); paid by `sessionTarget`. */
    createSession: (organizationId: string, issueId: string) =>
      request(organizationId, SESSION_CREATE, { input: { issueId } }, SessionCreated, {
        tokens: 0,
      }).pipe(
        Effect.flatMap((data) =>
          data.agentSessionCreateOnIssue.success
            ? Effect.succeed(data.agentSessionCreateOnIssue.agentSession)
            : Effect.fail(refusedUnlessSuccess("agentSessionCreateOnIssue")),
        ),
      ),
  };
}

export type IssueApi = ReturnType<typeof issueApi>;
