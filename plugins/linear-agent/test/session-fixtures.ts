/**
 * Fakes for the session tests: Linear's agent API (scriptable failures,
 * delays and issue state), bb's thread SDK (events, spawns, listing, status,
 * pull requests), and a harness that loads the plugin with a workspace
 * installed. They use only the plugin's public surface (webhooks, bb events,
 * the CLI, the store's session rows), so the review tests also run against
 * earlier versions of the plugin.
 */
import { makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { Effect } from "effect";
import { expect } from "vite-plus/test";
import { Linear } from "../src/server/linear.ts";
import { threadMirror } from "../src/server/mirror.ts";
import { linearAgentPlugin } from "../src/server/server.ts";
import { sessionWorker } from "../src/server/sessions.ts";
import { openStore } from "../src/server/store.ts";
import {
  DAY_MS,
  fakeLinear,
  loadPlugin,
  readStatusJson,
  realClock,
  registerCleanups,
  seedInstall,
  sign,
  sleep,
  waitFor,
} from "./fixtures.ts";

export { sleep, waitFor };

interface Activity {
  id: string;
  agentSessionId: string;
  content: Record<string, unknown> & { type: string };
  ephemeral?: boolean;
}

type Op =
  | "AgentActivityCreate"
  | "AgentActivity"
  | "AgentSessionUpdate"
  | "IssueStart"
  | "IssueMove"
  | "IssueRepositorySuggestions"
  // Phase 5: the agent tools, the card and `bb linear session start` (issue-api.ts).
  | "IssueDetail"
  | "IssueState"
  | "IssueScope"
  | "GrantedTeams"
  | "TeamStates"
  | "TeamLabels"
  | "FindUser"
  | "CommentCreate"
  | "IssueUpdate"
  | "IssueCreate"
  | "AgentSessionCreateOnIssue";
/**
 * A canned answer that replaces one call's success. `lost`: Linear does the
 * call, then the connection drops before its answer arrives.
 */
type Failure =
  | { status: number; retryAfterS?: number }
  | "success-false"
  | "lost"
  | { hold: Promise<void> };

type Reply = { status?: number; body: unknown; headers?: Record<string, string> };

interface IssueModel {
  id: string;
  identifier: string;
  title: string;
  branchName: string;
  stateType: string;
  teamKey: string;
  labels: string[];
}

export interface LinearScript {
  issue?: Partial<IssueModel>;
  /** What `issueRepositorySuggestions` answers (none by default). */
  suggestions?: Array<{ repositoryFullName: string; hostname?: string; confidence: number }>;
  /** Per operation, failures consumed in order before calls succeed. */
  fail?: Partial<Record<Op, Failure[]>>;
  /** Failures for one session's activities only, by session id. */
  failSession?: Record<string, Failure[]>;
  /** Keys of the teams the install granted (default: every team, ENG and OPS). */
  granted?: string[];
  /** Comments already on the issue, oldest first. */
  comments?: Array<{ body: string; author: string }>;
  /** Called when a session is created on an issue, before Linear answers. */
  onSessionCreate?: (session: { id: string; issueId: string }) => void | Promise<void>;
  /** The issue's description (a fixed sentence by default). */
  description?: string;
  /** Teams the app can see listed before ENG and OPS, to push them past a page. */
  teamFiller?: number;
  /** Workspace labels listed before Bug and Feature, to push them past a page. */
  labelFiller?: number;
}

/** The fake workspace's teams, with their workflow states. */
const TEAMS = [
  { id: "team-1", key: "ENG", name: "Engineering" },
  { id: "team-2", key: "OPS", name: "Operations" },
];
const STATES = [
  { id: "state-backlog", name: "Backlog", type: "backlog", color: "#bec2c8" },
  { id: "state-todo", name: "Todo", type: "unstarted", color: "#e2e2e2" },
  { id: "state-progress", name: "In Progress", type: "started", color: "#f2c94c" },
  { id: "state-review", name: "In Review", type: "started", color: "#0f783c" },
  { id: "state-done", name: "Done", type: "completed", color: "#5e6ad2" },
];
const LABELS = [
  { id: "label-bug", name: "Bug", isGroup: false, team: null },
  { id: "label-feature", name: "Feature", isGroup: false, team: null },
  { id: "label-area", name: "Area", isGroup: true, team: null },
];

/** The `first:` a document asks of `field`, as Linear would honour it. */
const firstOf = (query: string, field: string, fallback = 50) =>
  Number(new RegExp(`${field}\\(first: (\\d+)`).exec(query)?.[1] ?? fallback);

type LabelFilter = {
  and?: Array<{
    or?: Array<{ team?: { id?: { eq: string }; null?: boolean }; name?: { eqIgnoreCase: string } }>;
    isGroup?: { eq: boolean };
  }>;
};

/** Whether `label` passes the filter issue-api.ts builds (team or workspace, not a group, by name). */
function labelMatches(
  label: { name: string; isGroup: boolean; team: { id: string } | null },
  filter: LabelFilter,
) {
  return (filter.and ?? []).every((clause) => {
    if (clause.isGroup !== undefined) return label.isGroup === clause.isGroup.eq;
    return (clause.or ?? []).some((option) => {
      if (option.name) return label.name.toLowerCase() === option.name.eqIgnoreCase.toLowerCase();
      if (option.team?.null) return label.team === null;
      return label.team?.id === option.team?.id?.eq;
    });
  });
}
const USERS = [
  { id: "user-ada", name: "Ada Lovelace", displayName: "ada", email: "ada@example.com" },
  { id: "user-alan", name: "Alan Turing", displayName: "alan", email: "alan@example.com" },
];

/**
 * Phase 5's side of the fake (issue-api.ts): the granted teams, comments,
 * updates, created issues and sessions, and an answer per operation.
 */
type FakeComment = {
  id: string;
  issueId: string;
  body: string;
  author: string;
  createdAt: string;
};

/** Comment `index`'s time: one minute apart, oldest first. */
const commentAt = (index: number) => new Date(Date.UTC(2026, 11, 4, 12, index)).toISOString();

/** The teams, labels and comments the fake starts with, filler included. */
function workspaceData(issue: IssueModel, script: LinearScript) {
  const filler = Array.from({ length: script.teamFiller ?? 0 }, (_, index) => ({
    id: `team-filler-${index}`,
    key: `F${index}`,
    name: `Filler ${index}`,
  }));
  const grantedKeys = script.granted ?? ["ENG", "OPS"];
  const labelFiller = Array.from({ length: script.labelFiller ?? 0 }, (_, index) => ({
    id: `label-filler-${index}`,
    name: `Filler ${index}`,
    isGroup: false,
    team: null,
  }));
  const comments: FakeComment[] = (script.comments ?? []).map((comment, index) => ({
    id: `comment-${index}`,
    issueId: issue.id,
    body: comment.body,
    author: comment.author,
    createdAt: commentAt(index),
  }));
  return {
    granted: [...filler, ...TEAMS.filter((team) => grantedKeys.includes(team.key))],
    labels: [...labelFiller, ...LABELS],
    comments,
  };
}

function issueWorkspace(issue: IssueModel, script: LinearScript) {
  const { granted, labels, comments } = workspaceData(issue, script);
  const teamOf = (key: string) => TEAMS.find((team) => team.key === key) ?? TEAMS[0]!;
  const at = commentAt;
  const updates: Array<{ id: string; input: Record<string, unknown> }> = [];
  const created: Array<Record<string, unknown>> = [];
  const sessions: Array<{ id: string; issueId: string }> = [];
  const issueAssignee: { id: string | null } = { id: null };
  const issueLabels = new Set<string>();
  /** The issue `ref` names, if this workspace holds it (`ENG-42`, its id, or a created one). */
  const findIssue = (ref: unknown) =>
    ref === issue.id || ref === issue.identifier
      ? {
          id: issue.id,
          identifier: issue.identifier,
          title: issue.title,
          team: teamOf(issue.teamKey),
        }
      : null;
  /** The state an update set by id; otherwise the first of the issue's state type. */
  let stateId: string | null = null;
  const stateOf = () =>
    STATES.find((state) => state.id === stateId && state.type === issue.stateType) ??
    STATES.find((state) => state.type === issue.stateType) ??
    STATES[0]!;
  const issueUrl = (identifier: string) => `https://linear.app/acme/issue/${identifier}`;
  const notFound = { body: { errors: [{ message: "Entity not found: Issue" }] } };
  /** Phase 5's operations (issue-api.ts), by operation name. */
  const issueOps: Partial<
    Record<Op, (variables: Record<string, unknown>, query: string) => Promise<Reply> | Reply>
  > = {
    IssueDetail: async (variables, query) => {
      const found = findIssue(variables.id);
      if (found === null) return notFound;
      return {
        body: {
          data: {
            issue: {
              id: found.id,
              identifier: found.identifier,
              title: found.title,
              description: script.description ?? "Users bounce back to /login after signing in.",
              url: issueUrl(found.identifier),
              priority: 2,
              priorityLabel: "High",
              state: { name: stateOf().name, type: stateOf().type, color: stateOf().color },
              assignee: null,
              team: found.team,
              labels: { nodes: issue.labels.map((name) => ({ name })) },
              parent: null,
              children: {
                nodes: [
                  {
                    identifier: "ENG-43",
                    title: "Add a test",
                    state: { name: "Todo", type: "unstarted", color: "#e2e2e2" },
                  },
                ],
                pageInfo: { hasNextPage: false },
              },
              // `first` is newest first, as Linear answers it.
              comments: {
                nodes: comments
                  .filter((comment) => comment.issueId === found.id)
                  .toReversed()
                  .slice(0, firstOf(query, "comments"))
                  .map((comment) => ({
                    id: comment.id,
                    body: comment.body,
                    createdAt: comment.createdAt,
                    user: { name: comment.author, displayName: comment.author },
                    botActor: null,
                    parent: null,
                  })),
                pageInfo: {
                  hasNextPage:
                    comments.filter((comment) => comment.issueId === found.id).length >
                    firstOf(query, "comments"),
                },
              },
            },
          },
        },
      };
    },
    IssueState: async (variables) => {
      const found = findIssue(variables.id);
      if (found === null) return notFound;
      const state = stateOf();
      return {
        body: {
          data: {
            issue: {
              id: found.id,
              identifier: found.identifier,
              title: found.title,
              url: issueUrl(found.identifier),
              state: { name: state.name, type: state.type, color: state.color },
            },
          },
        },
      };
    },
    IssueScope: async (variables) => {
      const found = findIssue(variables.id);
      if (found === null) return notFound;
      return {
        body: {
          data: {
            issue: {
              id: found.id,
              identifier: found.identifier,
              title: found.title,
              url: issueUrl(found.identifier),
              team: { ...found.team, states: { nodes: STATES } },
            },
          },
        },
      };
    },
    GrantedTeams: async (variables, query) => {
      const size = firstOf(query, "teams");
      const from = variables.after ? Number(variables.after) : 0;
      const page = granted.slice(from, from + size);
      const more = from + size < granted.length;
      return {
        body: {
          data: {
            teams: {
              nodes: page,
              pageInfo: { hasNextPage: more, endCursor: more ? String(from + size) : null },
            },
          },
        },
      };
    },
    TeamStates: async (variables) => {
      const team = TEAMS.find((candidate) => candidate.id === variables.id);
      if (team === undefined) return { body: { errors: [{ message: "Entity not found: Team" }] } };
      return { body: { data: { team: { ...team, states: { nodes: STATES } } } } };
    },
    TeamLabels: async (variables, query) => {
      const filter = (variables.filter ?? {}) as LabelFilter;
      const nodes = labels
        .filter((label) => labelMatches(label, filter))
        .slice(0, firstOf(query, "issueLabels"));
      return { body: { data: { issueLabels: { nodes } } } };
    },
    FindUser: async (variables) => {
      const q = String(variables.q).toLowerCase();
      const nodes = USERS.filter(
        (user) =>
          user.email === q || user.displayName.toLowerCase() === q || user.name.toLowerCase() === q,
      ).map(({ id, name, displayName }) => ({ id, name, displayName }));
      return { body: { data: { users: { nodes } } } };
    },
    CommentCreate: async (variables) => {
      const input = variables.input as { issueId: string; body: string };
      const id = `comment-${comments.length}`;
      comments.push({
        id,
        issueId: input.issueId,
        body: input.body,
        author: "bb",
        createdAt: at(comments.length),
      });
      return {
        body: {
          data: {
            commentCreate: {
              success: true,
              comment: { id, url: `${issueUrl(issue.identifier)}#comment-${id}` },
            },
          },
        },
      };
    },
    IssueUpdate: async (variables) => {
      const input = variables.input as Record<string, unknown>;
      updates.push({ id: String(variables.id), input });
      const state = STATES.find((candidate) => candidate.id === input.stateId);
      if (state) {
        issue.stateType = state.type;
        stateId = state.id;
      }
      if ("assigneeId" in input) issueAssignee.id = (input.assigneeId as string | null) ?? null;
      for (const id of (input.addedLabelIds as string[] | undefined) ?? []) issueLabels.add(id);
      for (const id of (input.removedLabelIds as string[] | undefined) ?? [])
        issueLabels.delete(id);
      const assignee = USERS.find((user) => user.id === issueAssignee.id);
      return {
        body: {
          data: {
            issueUpdate: {
              success: true,
              issue: {
                identifier: issue.identifier,
                url: issueUrl(issue.identifier),
                priorityLabel: "High",
                state: { name: stateOf().name },
                assignee: assignee ? { name: assignee.name } : null,
                labels: {
                  nodes: LABELS.filter((label) => issueLabels.has(label.id)).map((label) => ({
                    name: label.name,
                  })),
                },
              },
            },
          },
        },
      };
    },
    IssueCreate: async (variables) => {
      const input = variables.input as Record<string, unknown>;
      created.push(input);
      const team = TEAMS.find((candidate) => candidate.id === input.teamId)!;
      const identifier = `${team.key}-${100 + created.length}`;
      return {
        body: {
          data: {
            issueCreate: {
              success: true,
              issue: {
                identifier,
                title: input.title,
                url: issueUrl(identifier),
                priorityLabel: "No priority",
                state: { name: "Backlog" },
                assignee: null,
                labels: {
                  nodes: LABELS.filter((label) =>
                    ((input.labelIds as string[] | undefined) ?? []).includes(label.id),
                  ).map((label) => ({ name: label.name })),
                },
              },
            },
          },
        },
      };
    },
    AgentSessionCreateOnIssue: async (variables) => {
      const input = variables.input as { issueId: string };
      const session = { id: `sess-bb-${sessions.length + 1}`, issueId: input.issueId };
      sessions.push(session);
      await script.onSessionCreate?.(session);
      return {
        body: {
          data: {
            agentSessionCreateOnIssue: {
              success: true,
              agentSession: {
                id: session.id,
                url: `https://linear.app/acme/issue/${issue.identifier}#agent-session-${session.id}`,
              },
            },
          },
        },
      };
    },
  };
  return { issueOps, comments, updates, created, sessions };
}

/**
 * A fake Linear that answers the agent operations, records them in order with
 * their time, and refuses an activity id it already holds, as an idempotent
 * API would.
 */
export function agentLinear(script: LinearScript = {}) {
  /** Every GraphQL call, with the access token it carried (so, its workspace). */
  const ops: Array<{ op: string; at: number; variables: Record<string, unknown>; token: string }> =
    [];
  const activities: Array<Activity & { at: number }> = [];
  const issue: IssueModel = {
    id: "issue-1",
    identifier: "ENG-42",
    title: "Fix login redirect",
    branchName: "scott/eng-42-fix-login",
    stateType: "backlog",
    teamKey: "ENG",
    labels: [],
    ...script.issue,
  };
  const fail: Partial<Record<Op, Failure[]>> = { ...script.fail };
  const { issueOps, comments, updates, created, sessions } = issueWorkspace(issue, script);
  const failSession: Record<string, Failure[]> = { ...script.failSession };
  let lose = false;
  const answer = async (failure: Failure, field: string) => {
    if (failure === "success-false") return { body: { data: { [field]: { success: false } } } };
    if (failure === "lost") {
      lose = true;
      return null;
    }
    if ("hold" in failure) {
      await failure.hold;
      return null;
    }
    return {
      status: failure.status,
      headers: (failure.retryAfterS === undefined
        ? {}
        : { "retry-after": String(failure.retryAfterS) }) as Record<string, string>,
      body:
        failure.status === 429
          ? { errors: [{ message: "rate limited", extensions: { code: "RATELIMITED" } }] }
          : {},
    };
  };
  const linear = fakeLinear({
    graphql: async ({ query, variables, token }) => {
      const op = (/(?:query|mutation) (\w+)/.exec(query)?.[1] ?? "unknown") as Op;
      ops.push({ op, at: Date.now(), variables, token });
      const field = {
        AgentActivityCreate: "agentActivityCreate",
        AgentActivity: "agentActivity",
        AgentSessionUpdate: "agentSessionUpdate",
        IssueStart: "issue",
        IssueMove: "issueUpdate",
        IssueRepositorySuggestions: "issueRepositorySuggestions",
        CommentCreate: "commentCreate",
        IssueUpdate: "issueUpdate",
        IssueCreate: "issueCreate",
        AgentSessionCreateOnIssue: "agentSessionCreateOnIssue",
      }[op as string];
      const input = variables.input as Activity | undefined;
      const queued =
        op === "AgentActivityCreate" && input && failSession[input.agentSessionId]?.length
          ? failSession[input.agentSessionId]!.shift()
          : fail[op]?.shift();
      if (queued !== undefined) {
        const reply = await answer(queued, field ?? "unknown");
        if (reply !== null) return reply;
      }
      switch (op) {
        case "AgentActivityCreate": {
          const activity = variables.input as Activity;
          if (activities.some((a) => a.id === activity.id)) {
            return { status: 400, body: { errors: [{ message: "Entity already exists" }] } };
          }
          activities.push({ ...activity, at: Date.now() });
          return { body: { data: { agentActivityCreate: { success: true } } } };
        }
        case "AgentActivity": {
          // As Linear answers an id it does not hold: 200 with an error.
          const found = activities.find((a) => a.id === variables.id);
          return found
            ? { body: { data: { agentActivity: { id: found.id } } } }
            : { body: { errors: [{ message: "Entity not found: AgentActivity" }] } };
        }
        case "AgentSessionUpdate":
          return { body: { data: { agentSessionUpdate: { success: true } } } };
        case "IssueStart":
          return {
            body: {
              data: {
                issue: {
                  id: issue.id,
                  identifier: issue.identifier,
                  title: issue.title,
                  branchName: issue.branchName,
                  state: { id: `state-${issue.stateType}`, type: issue.stateType },
                  labels: { nodes: issue.labels.map((name) => ({ name })) },
                  team: {
                    id: "team-1",
                    key: issue.teamKey,
                    states: {
                      nodes: [
                        { id: "state-review", name: "In Review", position: 3 },
                        { id: "state-progress", name: "In Progress", position: 1 },
                      ],
                    },
                  },
                },
              },
            },
          };
        case "IssueMove":
          issue.stateType = "started";
          return { body: { data: { issueUpdate: { success: true } } } };
        case "IssueRepositorySuggestions":
          return {
            body: {
              data: { issueRepositorySuggestions: { suggestions: script.suggestions ?? [] } },
            },
          };
        default: {
          const handler = issueOps[op];
          return handler
            ? handler(variables, query)
            : { status: 400, body: { errors: [{ message: `unexpected ${op}` }] } };
        }
      }
    },
  });
  const fetch: typeof linear.fetch = async (...args) => {
    const response = await linear.fetch(...args);
    if (lose) {
      lose = false;
      throw new TypeError("fetch failed: the connection dropped");
    }
    return response;
  };
  return {
    ...linear,
    fetch,
    ops,
    activities,
    issue,
    fail,
    failSession,
    opsNamed: (name: Op) => ops.filter((o) => o.op === name),
    comments,
    updates,
    created,
    sessions,
    of: (sessionId: string) => activities.filter((a) => a.agentSessionId === sessionId),
  };
}

/** A thread event; `scope` names its turn, as bb stores it. */
export type EventRow = {
  seq: number;
  type: string;
  data: unknown;
  scope?: { kind: "turn"; turnId: string } | { kind: "thread" };
};

interface ThreadWorld {
  /** Each thread's events; `default` answers threads with no entry. */
  events: Map<string, EventRow[]>;
  status: Map<string, "active" | "idle" | "error">;
  /** Threads bb archived. */
  archived: Set<string>;
  spawns: Array<Record<string, unknown>>;
  /** Pull requests by environment id. */
  prs: Map<string, { number: number; url: string }>;
  prCalls: string[][];
  /** Threads bb already holds, newest first, as an interrupted spawn leaves them. */
  existing: Array<{ id: string; projectId: string; sessionId: string; archived?: boolean }>;
  spawnDelayMs: number;
  /** Optional promise that holds `threads.spawn` until released. */
  holdSpawn?: Promise<void>;
  /** Called as a spawn is provisioning, before it returns. */
  onSpawn?: () => void;
  /** Event reads to fail before they work, per thread. */
  failEventReads: Map<string, number>;
  /** A read of this thread's turns (the mirror's) waits for this promise. */
  holdEvents: Map<string, Promise<void>>;
  eventReads: string[];
  /** Pending interactions by thread, as bb reports them; `list` returns the pending ones. */
  interactions: Map<string, Array<Record<string, unknown> & { id: string; status: string }>>;
  /** `interactions.list` calls. */
  interactionLists: number;
  /** Every `threads.send` and `threads.stop` that took effect, in order. */
  sends: Array<{ threadId: string; mode: string; text: string }>;
  stops: string[];
  /** `threads.send` calls begun, held or not. */
  sendCalls: number;
  /** A send waits for this before it takes effect. */
  holdSends?: Promise<void>;
  /** Sends go to the queue (bb's `queued` delivery) instead of starting a turn. */
  queueSends: boolean;
  /** A read of the thread's last event (`order: "desc"`) waits for this; `latestReads` counts them. */
  holdLatest?: Promise<void>;
  latestReads: number;
  /** Called after a read of the thread's requests, before it returns: bb draining its queue. */
  onRequestsRead?: () => void;
  /** Queued messages by thread. */
  queued: Map<string, Array<{ id: string; content: Array<{ type: "text"; text: string }> }>>;
  /** Calls to fail before they work, by method. */
  failCalls: Map<"send" | "stop", number>;
  /** Calls that take effect, then fail as if their reply were lost, by method. */
  loseReplies: Map<"send" | "stop", number>;
  /** The status `threads.stop` reports. */
  stopStatus: string;
  /** Called as each send is recorded, before it returns. */
  onSend?: (args: { threadId: string; text: string }) => void;
  /** This plugin's metadata on threads, as `getPluginMetadata` answers; spawns record theirs here. */
  metadata: Map<string, Record<string, unknown>>;
  /** `projects.get` waits for this (a slow bb). */
  holdProjectGet?: Promise<void>;
  /** `getPluginMetadata` calls to fail before they work. */
  failMetadataReads: number;
  /** bb's projects for `projects.list`; without it the listing fails, as no fake had one. */
  projects?: Array<{
    id: string;
    name: string;
    gitRemoteUrl: string | null;
    sources: Array<{ hostId: string }>;
  }>;
}

export function threadWorld(partial: Partial<ThreadWorld> = {}): ThreadWorld {
  return {
    events: new Map(),
    status: new Map(),
    archived: new Set(),
    spawns: [],
    prs: new Map(),
    prCalls: [],
    existing: [],
    spawnDelayMs: 0,
    failEventReads: new Map(),
    holdEvents: new Map(),
    eventReads: [],
    interactions: new Map(),
    interactionLists: 0,
    latestReads: 0,
    sends: [],
    stops: [],
    sendCalls: 0,
    queueSends: false,
    queued: new Map(),
    failCalls: new Map(),
    loseReplies: new Map(),
    stopStatus: "idle",
    metadata: new Map(),
    failMetadataReads: 0,
    ...partial,
  };
}

const page = <T>(items: readonly T[], args: { limit?: number; offset?: number }) =>
  items.slice(args.offset ?? 0, (args.offset ?? 0) + Math.min(args.limit ?? 200, 200));

/** Throws once while `counts` holds a count for `method`. */
function maybeFail(counts: Map<"send" | "stop", number>, method: "send" | "stop", why: string) {
  const left = counts.get(method) ?? 0;
  if (left > 0) {
    counts.set(method, left - 1);
    throw new Error(`HTTP 503: ${method} ${why}`);
  }
}

/** Appends an event to a thread, after its last one. */
export function appendEvent(world: ThreadWorld, threadId: string, event: Omit<EventRow, "seq">) {
  const rows = world.events.get(threadId) ?? [];
  const seq = (rows.at(-1)?.seq ?? 0) + 1;
  world.events.set(threadId, [...rows, { ...event, seq }]);
  return seq;
}

/** bb's thread SDK as the plugin uses it, over `world`. */
export function threadSdk(world: ThreadWorld) {
  return {
    threads: {
      spawn: async (args: Record<string, unknown>) => {
        world.spawns.push(args);
        const id = `thr_${world.spawns.length}`;
        world.metadata.set(id, { ...(args.pluginMetadata as Record<string, unknown>) });
        world.onSpawn?.();
        if (world.holdSpawn) await world.holdSpawn;
        if (world.spawnDelayMs > 0) await new Promise((r) => setTimeout(r, world.spawnDelayMs));
        return makeThreadResponse({
          id,
          projectId: args.projectId as string,
          environmentId: `env_${id}`,
          status: "active",
        });
      },
      send: async (args: {
        threadId: string;
        mode: string;
        input: Array<{ type: string; text: string }>;
      }) => {
        world.sendCalls += 1;
        if (world.holdSends) await world.holdSends;
        maybeFail(world.failCalls, "send", "refused for now");
        const text = args.input.map((part) => part.text).join("\n");
        world.sends.push({ threadId: args.threadId, mode: args.mode, text });
        if (world.queueSends) {
          const queue = world.queued.get(args.threadId) ?? [];
          const id = `qmsg_${world.sends.length}`;
          world.queued.set(args.threadId, [...queue, { id, content: [{ type: "text", text }] }]);
        } else {
          // As bb records every send that starts or steers a turn.
          appendEvent(world, args.threadId, {
            type: "client/turn/requested",
            data: { input: args.input },
            scope: { kind: "thread" },
          });
        }
        world.onSend?.({ threadId: args.threadId, text });
        maybeFail(world.loseReplies, "send", "reply lost");
        return { ok: true, delivery: world.queueSends ? "queued" : "sent", messageSequence: null };
      },
      stop: async (args: { threadId: string }) => {
        maybeFail(world.failCalls, "stop", "refused for now");
        world.stops.push(args.threadId);
        // As bb: a stopped thread goes idle, unless it is still stopping.
        if (world.stopStatus !== "stopping") world.status.set(args.threadId, "idle");
        maybeFail(world.loseReplies, "stop", "reply lost");
        return { ok: true, status: world.stopStatus };
      },
      queuedMessages: {
        list: async (args: { threadId: string }) => world.queued.get(args.threadId) ?? [],
        delete: async (args: { threadId: string; queuedMessageId: string }) => {
          const queue = world.queued.get(args.threadId) ?? [];
          world.queued.set(
            args.threadId,
            queue.filter((message) => message.id !== args.queuedMessageId),
          );
          return { ok: true };
        },
      },
      interactions: {
        list: async (args: { threadId: string }) => {
          world.interactionLists += 1;
          return (world.interactions.get(args.threadId) ?? []).filter(
            (i) => i.status === "pending",
          );
        },
      },
      events: {
        list: async (args: {
          threadId: string;
          afterSeq?: string;
          limit?: string;
          order?: string;
          types?: readonly string[];
        }) => {
          world.eventReads.push(args.threadId);
          // As bb 0.51 does.
          if (Number(args.limit ?? 100) > 100) {
            throw new Error("HTTP 400: Thread event limit cannot exceed 100");
          }
          if (args.order === "desc") {
            world.latestReads += 1;
            if (world.holdLatest) await world.holdLatest;
          }
          // Only the mirror's reads (of turns) wait; the inbox's own reads go on.
          const hold = args.types?.includes("turn/started")
            ? world.holdEvents.get(args.threadId)
            : undefined;
          if (hold) await hold;
          const failures = world.failEventReads.get(args.threadId) ?? 0;
          if (failures > 0) {
            world.failEventReads.set(args.threadId, failures - 1);
            throw new Error("HTTP 503: bb is busy");
          }
          const rows = world.events.get(args.threadId) ?? world.events.get("default") ?? [];
          const matching = rows.filter(
            (row) =>
              row.seq > Number(args.afterSeq ?? 0) &&
              (args.types === undefined || args.types.includes(row.type)),
          );
          const ordered = args.order === "desc" ? [...matching].reverse() : matching;
          const result = ordered.slice(0, Number(args.limit ?? 100));
          if (args.types?.includes("client/turn/requested")) world.onRequestsRead?.();
          return result;
        },
      },
      output: async () => ({ output: "fallback output" }),
      get: async (args: { threadId: string }) => ({
        ...makeThreadResponse({
          id: args.threadId,
          status: world.status.get(args.threadId) ?? "active",
          environmentId: `env_${args.threadId}`,
        }),
        ...(world.archived.has(args.threadId) ? { archivedAt: Date.now() } : {}),
      }),
      // Newest first, `archived` selects the archive, paged by limit (at most 200) and offset.
      list: async (args: {
        projectId: string;
        archived?: boolean;
        limit?: number;
        offset?: number;
      }) =>
        page(
          world.existing.filter(
            (thread) =>
              thread.projectId === args.projectId && !!thread.archived === !!args.archived,
          ),
          args,
        ).map((thread) =>
          makeThreadResponse({
            id: thread.id,
            projectId: thread.projectId,
            environmentId: `env_${thread.id}`,
            status: "active",
          }),
        ),
      getPluginMetadata: async (args: { threadId: string }) => {
        if (world.failMetadataReads > 0) {
          world.failMetadataReads -= 1;
          throw new Error("HTTP 503: bb is busy");
        }
        const existing = world.existing.find((thread) => thread.id === args.threadId);
        return (
          world.metadata.get(args.threadId) ??
          (existing ? { linearAgentSessionId: existing.sessionId } : {})
        );
      },
      experimental_listPluginMetadata: async (args: { threadIds: readonly string[] }) => ({
        threads: world.existing
          .filter((thread) => args.threadIds.includes(thread.id))
          .map((thread) => ({
            threadId: thread.id,
            metadata: { linearAgentSessionId: thread.sessionId },
          })),
      }),
    },
    projects: {
      list: async () => {
        if (world.projects === undefined) throw new Error("projects.list is not faked");
        return world.projects;
      },
      get: async (args: { projectId: string }) => ({
        ...(world.holdProjectGet ? await world.holdProjectGet.then(() => ({})) : {}),
        id: args.projectId,
        sources: [
          { id: "src_other", hostId: "host_other", isDefault: false },
          { id: "src_main", hostId: "host_main", isDefault: true },
        ],
      }),
    },
    plugins: {
      callRpc: async (args: { input: { keys: string[] } }) => {
        world.prCalls.push(args.input.keys);
        return Object.fromEntries(
          args.input.keys.map((key) => {
            const pr = world.prs.get(key);
            return [
              key,
              pr
                ? { outcome: "available", pullRequest: { ...pr, title: "Fix login" } }
                : { outcome: "absent" },
            ];
          }),
        );
      },
    },
  };
}

export function createdEvent(
  timestamp: number,
  overrides: {
    sessionId?: string;
    teamKey?: string | null;
    organizationId?: string;
    promptContext?: string;
    guidance?: unknown;
    issue?: false;
  } = {},
) {
  return JSON.stringify({
    type: "AgentSessionEvent",
    action: "created",
    organizationId: overrides.organizationId ?? "org-1",
    oauthClientId: "client-123",
    appUserId: "app-user-1",
    createdAt: new Date(timestamp).toISOString(),
    webhookTimestamp: timestamp,
    webhookId: "webhook-1",
    agentSession: {
      id: overrides.sessionId ?? "session-1",
      createdAt: new Date(timestamp).toISOString(),
      issueId: "issue-1",
      status: "pending",
      url: "https://linear.app/acme/session/abc",
      ...(overrides.issue === false
        ? {}
        : {
            issue: {
              id: "issue-1",
              identifier: "ENG-42",
              title: "Fix login redirect",
              url: "https://linear.app/acme/issue/ENG-42",
              ...(overrides.teamKey === null
                ? {}
                : { team: { id: "team-1", key: overrides.teamKey ?? "ENG", name: "Engineering" } }),
            },
          }),
    },
    promptContext:
      overrides.promptContext ??
      '<issue identifier="ENG-42"><title>Fix login redirect</title><description>Users land on /404.</description></issue>',
    guidance: overrides.guidance ?? [
      {
        body: "Open PRs as drafts.",
        origin: { type: "Team", team: { key: "ENG", name: "Engineering" } },
      },
      { body: "Write tests.", origin: { type: "Organization" } },
    ],
  });
}

/** A command item's started and completed events. */
export function commandEvents(seq: number, command: string, exitCode = 0): EventRow[] {
  const item = { type: "commandExecution", id: `cmd-${seq}`, command };
  return [
    { seq, type: "item/started", data: { item: { ...item, status: "inProgress" } } },
    {
      seq: seq + 1,
      type: "item/completed",
      data: { item: { ...item, status: "completed", exitCode } },
    },
  ];
}

export function turnEvents(
  start: number,
  items: EventRow[],
  reply: string | null,
  status = "completed",
): EventRow[] {
  return [
    { seq: start, type: "turn/started", data: {} },
    ...items,
    ...(reply === null
      ? []
      : [
          {
            seq: start + items.length + 1,
            type: "item/completed",
            data: { item: { type: "agentMessage", id: "msg", text: reply } },
          },
        ]),
    { seq: start + items.length + 2, type: "turn/completed", data: { status } },
  ];
}

const SETTINGS = {
  defaultProject: "proj_default",
  projectMap: "ENG=proj_eng\nOPS=proj_ops",
};

type Loaded = Awaited<ReturnType<typeof loadPlugin>>;
type Store = Loaded["store"];

/** Every service but the Hookdeck tunnel, whatever the plugin version names them. */
export const sessionServices = (harness: Loaded["harness"]) =>
  harness.registrations.services.map((s) => s.name).filter((name) => name !== "hookdeck-tunnel");

export function status(harness: Loaded["harness"]) {
  return readStatusJson(harness, ["--sessions", "50"]);
}

/** Installs org-N directly, as a finished OAuth callback would. */
export function seedWorkspace(store: Store, organizationId: string, now: number) {
  seedInstall(
    store,
    {
      organizationId,
      organizationName: organizationId,
      organizationUrlKey: organizationId,
      accessToken: `access-${organizationId}`,
      refreshToken: `refresh-${organizationId}`,
      expiresAt: now + DAY_MS,
    },
    now,
  );
}

/** Inserts a session row with common defaults for `org-1`. */
export function seedSessionRow(
  store: Store,
  overrides: {
    sessionId: string;
    eventSeq: number;
    webhookTimestamp?: number;
    issueId?: string | null;
    issueIdentifier?: string | null;
    issueTitle?: string | null;
    teamKey?: string | null;
  },
  createdAt = Date.now(),
) {
  store.insertSession(
    {
      sessionId: overrides.sessionId,
      organizationId: "org-1",
      eventSeq: overrides.eventSeq,
      webhookTimestamp: overrides.webhookTimestamp ?? createdAt,
      sessionUrl: null,
      issueId: overrides.issueId ?? null,
      issueIdentifier: overrides.issueIdentifier ?? null,
      issueTitle: overrides.issueTitle ?? null,
      teamKey: overrides.teamKey ?? null,
    },
    createdAt,
  );
}

/** Seeds a session that already runs a thread. */
export function seedRunningSession(
  store: Store,
  options: {
    sessionId: string;
    threadId: string;
    eventSeq: number;
    issueIdentifier?: string | null;
    issueId?: string | null;
    environmentId?: string;
    threadUrl?: string | null;
    ackDueAt?: number | null;
    issueRead?: boolean;
    createdAt?: number;
    patchedAt?: number;
  },
) {
  const createdAt = options.createdAt ?? Date.now();
  const patchedAt = options.patchedAt ?? createdAt;
  seedSessionRow(
    store,
    {
      sessionId: options.sessionId,
      eventSeq: options.eventSeq,
      webhookTimestamp: patchedAt,
      issueId: options.issueId ?? null,
      issueIdentifier: options.issueIdentifier ?? options.sessionId,
      teamKey: "ENG",
    },
    createdAt,
  );
  store.patchSession(
    options.sessionId,
    {
      state: "running",
      threadId: options.threadId,
      ackAt: patchedAt,
      linksSet: true,
      issueChecked: true,
      ...(options.environmentId !== undefined ? { environmentId: options.environmentId } : {}),
      ...(options.threadUrl !== undefined ? { threadUrl: options.threadUrl } : {}),
      ...(options.ackDueAt !== undefined ? { ackDueAt: options.ackDueAt } : {}),
      ...(options.issueRead !== undefined ? { issueRead: options.issueRead } : {}),
    },
    patchedAt,
  );
}

/** Inserts an outbound (`bb linear session start`) session linked to `threadId`. */
export function seedOutboundSession(
  store: Store,
  options: {
    sessionId: string;
    threadId: string;
    sessionUrl?: string | null;
    issueTitle?: string | null;
    threadUrl?: string | null;
    cursorSeq?: number;
    now: number;
  },
) {
  store.insertOutboundSession(
    { sessionId: options.sessionId, sessionUrl: options.sessionUrl ?? null },
    {
      threadId: options.threadId,
      organizationId: "org-1",
      issueId: "issue-1",
      issueIdentifier: "ENG-42",
      issueTitle: options.issueTitle === undefined ? "Fix login redirect" : options.issueTitle,
      teamKey: "ENG",
      projectId: "proj_1",
      environmentId: null,
      threadUrl: options.threadUrl ?? null,
      cursorSeq: options.cursorSeq ?? 0,
      createdAt: options.now,
    },
    options.now,
  );
}

export interface Started {
  loaded: Loaded;
  world: ThreadWorld;
  linear: ReturnType<typeof agentLinear>;
  deliver: (body: string, delivery?: string) => Promise<Response>;
  run: (names?: string[]) => void;
  stop: () => Promise<void>;
}

/** Loads the plugin with org-1 installed; `before` seeds the store before services run. */
export async function startPlugin(
  options: {
    world?: ThreadWorld;
    linear?: ReturnType<typeof agentLinear>;
    settings?: Record<string, string | number>;
    clock?: { now: number };
    appUrl?: string | null;
    beforeLoad?: Parameters<typeof loadPlugin>[0]["beforeLoad"];
    services?: boolean;
    before?: (loaded: Loaded) => void;
  } = {},
): Promise<Started> {
  const world = options.world ?? threadWorld();
  const linear = options.linear ?? agentLinear();
  const loaded = await loadPlugin({
    fetch: linear.fetch,
    clock: options.clock ?? realClock,
    settings: { ...SETTINGS, ...options.settings },
    sdk: threadSdk(world) as never,
    ...(options.appUrl === undefined ? {} : { appUrl: options.appUrl }),
    ...(options.beforeLoad ? { beforeLoad: options.beforeLoad } : {}),
  });
  const now = options.clock?.now ?? Date.now();
  seedWorkspace(loaded.store, "org-1", now);
  options.before?.(loaded);
  const running: Array<ReturnType<Loaded["harness"]["behavior"]["runService"]>> = [];
  const run = (names = sessionServices(loaded.harness)) => {
    for (const name of names) running.push(loaded.harness.behavior.runService(name));
  };
  if (options.services !== false) run();
  const stop = async () => {
    for (const service of running) service.controller.abort();
    await Promise.allSettled(running.map((service) => service.done));
    await loaded.harness.lifecycle.dispose();
  };
  const port = async () => {
    const shown = await waitFor(
      () => status(loaded.harness),
      (s) => s.listener.state === "listening",
    );
    return shown.listener.state === "listening" ? shown.listener.port : 0;
  };
  const deliver = async (body: string, delivery: string = crypto.randomUUID()) =>
    fetch(`http://127.0.0.1:${await port()}/linear/webhook`, {
      method: "POST",
      headers: {
        "content-type": "application/json; charset=utf-8",
        "linear-signature": sign(body),
        "linear-delivery": delivery,
        "linear-event": "AgentSessionEvent",
      },
      body,
    });
  return { loaded, world, linear, deliver, run, stop };
}

/**
 * Registers `afterEach` cleanup for a session test file and returns `start`,
 * `restart` (reload on the same store with services), and `lanes` (steppable
 * single-session harness on a fake clock).
 */
export function useSessionHarness(
  defaults?: Parameters<typeof startPlugin>[0] | (() => Parameters<typeof startPlugin>[0]),
) {
  const cleanups = registerCleanups();
  const start = async (options: Parameters<typeof startPlugin>[0] = {}): Promise<Started> => {
    const base = typeof defaults === "function" ? defaults() : defaults;
    const started = await startPlugin({ ...base, ...options });
    cleanups.push(started.stop);
    return started;
  };
  const restart = async (
    started: Started,
    options: { now?: () => number; beforeServices?: (store: Store) => void } = {},
  ) => {
    const reloaded = await started.loaded.harness.lifecycle.reload(
      linearAgentPlugin({ fetch: started.linear.fetch, now: options.now ?? (() => Date.now()) }),
    );
    const store = openStore(reloaded.bb.storage);
    options.beforeServices?.(store);
    const services = sessionServices(reloaded.harness).map((name) =>
      reloaded.harness.behavior.runService(name),
    );
    cleanups.push(async () => {
      for (const service of services) service.controller.abort();
      await Promise.allSettled(services.map((service) => service.done));
    });
    return { ...reloaded, store };
  };
  const lanes = async (
    script: LinearScript = {},
    world = threadWorld(),
    options: { threadUrl?: string | null } = {},
  ) => {
    const linear = agentLinear(script);
    const started = await start({ services: false, linear, world });
    let t = Date.now();
    const now = () => t;
    const { store } = started.loaded;
    seedRunningSession(store, {
      sessionId: "s",
      threadId: "th",
      eventSeq: 1,
      issueId: "issue-1",
      issueIdentifier: "ENG-42",
      environmentId: "env",
      threadUrl: options.threadUrl === undefined ? "http://bb/threads/th" : options.threadUrl,
      ackDueAt: null,
      issueRead: true,
      createdAt: t,
    });
    const layer = Linear.layer({ store, now, fetch: linear.fetch } as never);
    const mirror = (sdk = threadSdk(world)) =>
      threadMirror({ store, now, sdk: sdk as never, secrets: () => [] });
    return {
      started,
      linear,
      store,
      world,
      now,
      row: () => store.session("s")!,
      advance: (ms: number) => (t += ms),
      /** Moves the clock to `at` when it is later. */
      to: (at: number | null) => {
        if (at !== null) t = Math.max(t, at);
      },
      mirror,
      worker: sessionWorker({ store, now, secrets: () => [], settings: () => ({}) } as never),
      run: <A, E>(effect: Effect.Effect<A, E, Linear>) =>
        Effect.runPromise(effect.pipe(Effect.provide(layer)) as Effect.Effect<A, never>),
    };
  };
  return { cleanups, start, restart, lanes };
}

/** A `prompted` event: a follow-up, an answer, or (with `stop`) a stop. */
export function promptedEvent(
  activityId: string,
  body: string | null,
  options: {
    stop?: boolean;
    sessionId?: string;
    at?: number;
    webhookId?: string;
    userId?: string;
  } = {},
) {
  const at = options.at ?? Date.now();
  return JSON.stringify({
    type: "AgentSessionEvent",
    action: "prompted",
    organizationId: "org-1",
    oauthClientId: "client-123",
    appUserId: "app-user-1",
    createdAt: new Date(at).toISOString(),
    webhookTimestamp: at,
    webhookId: options.webhookId ?? "webhook-1",
    agentSession: { id: options.sessionId ?? "session-1", status: "active" },
    agentActivity: {
      id: activityId,
      agentSessionId: options.sessionId ?? "session-1",
      createdAt: new Date(at).toISOString(),
      ...(body === null ? {} : { body, content: { type: "prompt", body } }),
      ...(options.stop ? { signal: "stop" } : {}),
      user: { id: options.userId ?? "user-1", name: "Jane Doe" },
    },
  });
}

export const idleEvent = (threadId: string, lastAssistantText: string | null = null) =>
  ({
    thread: makeThreadResponse({ id: threadId, status: "idle" }),
    lastAssistantText,
  }) as never;

export const responses = (linear: ReturnType<typeof agentLinear>, sessionId = "session-1") =>
  linear
    .of(sessionId)
    .filter((a) => a.content.type === "response")
    .map((a) => a.content.body);

/** Every activity text posted, for leak checks. */
export const postedText = (linear: ReturnType<typeof agentLinear>) =>
  linear.activities.map((a) => JSON.stringify(a.content)).join("\n");

export function expectNoSecret(text: string, secrets: readonly string[]) {
  for (const secret of secrets) expect(text).not.toContain(secret);
}

/** Every activity but the routing thought, which each new session posts once after its acknowledgement. */
export const notRouting = (activity: Activity) =>
  !String(activity.content.body ?? "").startsWith("Working in");
