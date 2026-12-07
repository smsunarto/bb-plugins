/**
 * The Linear agent operations the session mirror uses, as the app user:
 * activities, session external links, and the issue's start state. Every call
 * goes through `Linear.request`, so tokens, refresh, and errors stay there.
 * Field names follow Linear's published SDL (packages/sdk/src/schema.graphql).
 */
import { createHash } from "node:crypto";
import { Effect, Schema } from "effect";
import type { ActivityContent, PlanEntry } from "./activities.ts";
import { Linear } from "./linear.ts";
import { LinearGraphqlError } from "./linear-http.ts";
import type { Admission } from "./rate-gate.ts";
import { isTransient } from "./steps.ts";

export interface ActivityInput {
  sessionId: string;
  content: ActivityContent;
  ephemeral?: boolean;
  /** A stable key, so a retried post reuses its id (see `activityId`). */
  key: string;
  /** `select` with an elicitation; its options go in `signalMetadata`. */
  signal?: "select";
  signalMetadata?: Record<string, unknown>;
}

/**
 * A UUID v4-shaped id derived from the session and a key. Linear accepts a
 * client-chosen activity `id`; deriving it means a retried post after a lost
 * answer names the same activity instead of creating a second one.
 */
export function activityId(sessionId: string, key: string): string {
  const hex = createHash("sha256").update(`${sessionId}\u0000${key}`).digest("hex");
  const variant = ((Number.parseInt(hex[16] ?? "0", 16) & 0x3) | 0x8).toString(16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

const ACTIVITY_CREATE = `mutation AgentActivityCreate($input: AgentActivityCreateInput!) {
  agentActivityCreate(input: $input) { success }
}`;

const ACTIVITY_GET = `query AgentActivity($id: String!) { agentActivity(id: $id) { id } }`;

const SESSION_UPDATE = `mutation AgentSessionUpdate($id: String!, $input: AgentSessionUpdateInput!) {
  agentSessionUpdate(id: $id, input: $input) { success }
}`;

const ISSUE_START = `query IssueStart($id: String!) {
  issue(id: $id) {
    id
    identifier
    title
    branchName
    state { id type }
    labels(first: 50) { nodes { name } }
    team { id key states(filter: { type: { eq: "started" } }) { nodes { id name position } } }
  }
}`;

const ISSUE_MOVE = `mutation IssueMove($id: String!, $stateId: String!) {
  issueUpdate(id: $id, input: { stateId: $stateId }) { success }
}`;

const Success = (field: string) =>
  Schema.Struct({ [field]: Schema.Struct({ success: Schema.Boolean }) });

/**
 * Runs a mutation and requires `success: true`: Linear answers some refusals
 * with a valid envelope and `success: false`, which must not count as done.
 */
const mutate = (
  organizationId: string,
  field: string,
  operation: { query: string; variables: Record<string, unknown> },
  admission: Admission = {},
) =>
  Linear.use((linear) => linear.request(organizationId, operation, Success(field), admission)).pipe(
    Effect.flatMap((data) =>
      (data as Record<string, { success: boolean }>)[field]?.success === true
        ? Effect.void
        : Effect.fail(
            new LinearGraphqlError({ status: 200, messages: [`${field} answered success: false`] }),
          ),
    ),
  );

export const IssueStart = Schema.Struct({
  issue: Schema.Struct({
    id: Schema.String,
    identifier: Schema.String,
    title: Schema.String,
    branchName: Schema.String,
    state: Schema.Struct({ id: Schema.String, type: Schema.String }),
    labels: Schema.optional(
      Schema.NullOr(Schema.Struct({ nodes: Schema.Array(Schema.Struct({ name: Schema.String })) })),
    ),
    team: Schema.Struct({
      id: Schema.String,
      key: Schema.String,
      states: Schema.Struct({
        nodes: Schema.Array(
          Schema.Struct({ id: Schema.String, name: Schema.String, position: Schema.Number }),
        ),
      }),
    }),
  }),
});
export type IssueStart = typeof IssueStart.Type;

/** The state types an issue leaves for `started` when the agent begins; never later ones. */
const NOT_STARTED = new Set(["backlog", "unstarted"]);

/** The team's first `started` state when the issue is still backlog or unstarted, else null. */
export function startStateFor(issue: IssueStart["issue"]): { id: string; name: string } | null {
  if (!NOT_STARTED.has(issue.state.type)) return null;
  const [first] = [...issue.team.states.nodes].sort((a, b) => a.position - b.position);
  return first === undefined ? null : { id: first.id, name: first.name };
}

/**
 * Whether Linear holds activity `id`. Linear answers an id it does not hold
 * with a GraphQL error, which is "no"; a transient failure fails, so the
 * caller asks again rather than deciding.
 */
const activityExists = (organizationId: string, id: string) =>
  Linear.use((linear) =>
    linear.request(
      organizationId,
      { query: ACTIVITY_GET, variables: { id } },
      Schema.Struct({ agentActivity: Schema.Struct({ id: Schema.String }) }),
      { tokens: 0 },
    ),
  ).pipe(
    Effect.as(true),
    Effect.catch((error) => (isTransient(error) ? Effect.fail(error) : Effect.succeed(false))),
  );

/**
 * Posts an activity once. The id derives from the session and `key`, so a
 * retry after a lost answer names the same activity; when Linear refuses it
 * for good (a duplicate id, as after an answer lost in transit), the activity
 * is looked up, and one Linear already holds counts as posted. The create
 * pays for the lookup too (`tokens: 2`), so a low bucket never lets the
 * duplicate through and starves the lookup that would settle it.
 */
export const postActivity = (organizationId: string, input: ActivityInput) =>
  createActivity(organizationId, input, { tokens: 2 }).pipe(
    Effect.catch((error) =>
      isTransient(error)
        ? Effect.fail(error)
        : activityExists(organizationId, activityId(input.sessionId, input.key)).pipe(
            Effect.flatMap((exists) => (exists ? Effect.void : Effect.fail(error))),
          ),
    ),
  );

/** Posts an activity once, with no lookup on failure: for streamed, best-effort steps. */
export const createActivity = (
  organizationId: string,
  input: ActivityInput,
  admission?: Admission,
) =>
  mutate(
    organizationId,
    "agentActivityCreate",
    {
      query: ACTIVITY_CREATE,
      variables: {
        input: {
          id: activityId(input.sessionId, input.key),
          agentSessionId: input.sessionId,
          content: input.content,
          ...(input.ephemeral ? { ephemeral: true } : {}),
          ...(input.signal ? { signal: input.signal, signalMetadata: input.signalMetadata } : {}),
        },
      },
    },
    admission,
  );

/**
 * Adds links to the session. Always additive (`addedExternalUrls`): a retried
 * or late thread link can never remove the PR link, nor the other way round.
 */
export const addSessionUrls = (
  organizationId: string,
  sessionId: string,
  urls: Array<{ label: string; url: string }>,
) =>
  mutate(organizationId, "agentSessionUpdate", {
    query: SESSION_UPDATE,
    variables: { id: sessionId, input: { addedExternalUrls: urls } },
  });

/** Reads the issue; `tokens: 2` admits the move that may follow with it (rate-gate.ts). */
export const issueStart = (organizationId: string, issueId: string, admission?: Admission) =>
  Linear.use((linear) =>
    linear.request(
      organizationId,
      { query: ISSUE_START, variables: { id: issueId } },
      IssueStart,
      admission,
    ),
  ).pipe(Effect.map((data) => data.issue));

/** Moves the issue; the read before it paid its token. */
export const moveIssue = (organizationId: string, issueId: string, stateId: string) =>
  mutate(
    organizationId,
    "issueUpdate",
    { query: ISSUE_MOVE, variables: { id: issueId, stateId } },
    { tokens: 0 },
  );

const REPOSITORY_SUGGESTIONS = `query IssueRepositorySuggestions($issueId: String!, $agentSessionId: String, $candidates: [CandidateRepository!]!) {
  issueRepositorySuggestions(issueId: $issueId, agentSessionId: $agentSessionId, candidateRepositories: $candidates) {
    suggestions { repositoryFullName hostname confidence }
  }
}`;

const RepositorySuggestions = Schema.Struct({
  issueRepositorySuggestions: Schema.Struct({
    suggestions: Schema.Array(
      Schema.Struct({
        repositoryFullName: Schema.String,
        hostname: Schema.optional(Schema.NullOr(Schema.String)),
        confidence: Schema.Number,
      }),
    ),
  }),
});

/**
 * Asks Linear which of `candidates` the issue belongs in: Linear ranks them
 * with a confidence from 0 to 1 (agent-interaction docs, "Repository
 * suggestions"). Only hosts and `owner/repo` names go out.
 */
export const repositorySuggestions = (
  organizationId: string,
  issueId: string,
  sessionId: string,
  candidates: ReadonlyArray<{ hostname: string; fullName: string }>,
) =>
  Linear.use((linear) =>
    linear.request(
      organizationId,
      {
        query: REPOSITORY_SUGGESTIONS,
        variables: {
          issueId,
          agentSessionId: sessionId,
          candidates: candidates.map((repo) => ({
            hostname: repo.hostname,
            repositoryFullName: repo.fullName,
          })),
        },
      },
      RepositorySuggestions,
    ),
  ).pipe(Effect.map((data) => data.issueRepositorySuggestions.suggestions));

/**
 * Replaces the session's plan with `plan` (null clears it). Best effort:
 * admitted as a streamed post, so it never spends the tokens kept for
 * exactly-once writes (rate-gate.ts).
 */
export const setPlan = (
  organizationId: string,
  sessionId: string,
  plan: readonly PlanEntry[] | null,
) =>
  mutate(
    organizationId,
    "agentSessionUpdate",
    { query: SESSION_UPDATE, variables: { id: sessionId, input: { plan } } },
    { stream: true },
  );
