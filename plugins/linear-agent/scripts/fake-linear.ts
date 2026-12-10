/**
 * A stand-in for Linear's API on a loopback port, for an end-to-end check on a
 * bb test instance. Point the plugin at it with
 * `bb plugin config linear-agent set linearApiUrl http://127.0.0.1:<port>`.
 *
 *   bun scripts/fake-linear.ts <port> <log.jsonl>
 *
 * It answers the OAuth token endpoint (any code or refresh token gets fresh
 * tokens) and the GraphQL operations the plugin sends, and appends every
 * request to <log.jsonl> as `{at, op, variables}`, so the activity sequence
 * Linear would have received can be read back. Never use real credentials.
 *
 * It also answers what bb threads send through the plugin (phase 5): issue
 * reads, comments, updates, creates and `agentSessionCreateOnIssue`, which
 * answers a new session id `sess-e2e-<run>-<n>`, unique across restarts. The workspace grants its one team.
 *
 * FAKE_LINEAR_TEAM sets the issue's team key (default ENG), and
 * FAKE_LINEAR_CONFIDENCE the confidence of its one repository suggestion
 * (default 0.5, below the plugin's default threshold, so the default project applies).
 */
import { appendFileSync } from "node:fs";
import { createServer } from "node:http";

const [portArg, logPath] = process.argv.slice(2);
const port = Number(portArg);
if (!Number.isInteger(port) || !logPath) {
  console.error("usage: bun scripts/fake-linear.ts <port> <log.jsonl>");
  process.exit(2);
}

let issueState = { id: "state-todo", type: "unstarted" };
const STATES = [
  { id: "state-backlog", name: "Backlog", type: "backlog", color: "#bec2c8" },
  { id: "state-todo", name: "Todo", type: "unstarted", color: "#e2e2e2" },
  // FAKE_LINEAR_PROGRESS_NAME: a long workflow state name, for the card's width checks.
  {
    id: "state-progress",
    name: process.env.FAKE_LINEAR_PROGRESS_NAME ?? "In Progress",
    type: "started",
    color: "#f2c94c",
  },
  { id: "state-review", name: "In Review", type: "started", color: "#0f783c" },
  { id: "state-done", name: "Done", type: "completed", color: "#5e6ad2" },
];
const TEAM = { id: "team-eng", key: process.env.FAKE_LINEAR_TEAM ?? "ENG", name: "Engineering" };
// FAKE_LINEAR_TITLE: a long issue title, for the card's truncation checks.
const ISSUE = {
  id: "issue-e2e",
  identifier: "ENG-42",
  title: process.env.FAKE_LINEAR_TITLE ?? "Fix the login redirect",
};
const URL_BASE = "https://linear.app/e2e/issue";
const state = () => {
  const found = STATES.find((s) => s.id === issueState.id) ?? STATES[1]!;
  return { name: found.name, type: found.type, color: found.color };
};
let sessions = 0;
/** Tells this run's sessions from an earlier run's, which the test instance may still hold. */
const RUN = Date.now().toString(36);
let created = 0;
const comments: Array<{ id: string; body: string }> = [];
const known = (ref: unknown) => ref === ISSUE.id || ref === ISSUE.identifier;
const notFound = { errors: [{ message: "Entity not found: Issue" }] };
let tokens = 0;
/** Activity ids Linear holds: a second create with one is refused, as Linear does. */
const activityIds = new Set<string>();

const json = (body: unknown) => JSON.stringify(body);

function graphql(op: string, variables: Record<string, unknown>): unknown {
  switch (op) {
    case "Identity":
      return {
        data: {
          viewer: { id: "app-user-e2e", name: "bb" },
          organization: { id: "test-org", name: "E2E Workspace", urlKey: "e2e" },
        },
      };
    case "Viewer":
      return { data: { viewer: { id: "app-user-e2e", name: "bb" } } };
    case "AgentActivityCreate": {
      const id = String((variables.input as { id?: string } | undefined)?.id);
      if (activityIds.has(id)) return { errors: [{ message: "Entity already exists" }] };
      activityIds.add(id);
      return { data: { agentActivityCreate: { success: true } } };
    }
    case "AgentActivity":
      return activityIds.has(String(variables.id))
        ? { data: { agentActivity: { id: variables.id } } }
        : { errors: [{ message: "Entity not found: AgentActivity" }] };
    case "AgentSessionUpdate":
      return { data: { agentSessionUpdate: { success: true } } };
    case "IssueStart":
      return {
        data: {
          issue: {
            id: variables.id,
            identifier: "ENG-42",
            title: ISSUE.title,
            branchName: "e2e/eng-42-fix-login",
            state: issueState,
            labels: { nodes: [] },
            team: {
              id: "team-eng",
              key: process.env.FAKE_LINEAR_TEAM ?? "ENG",
              states: {
                nodes: [
                  { id: "state-review", name: "In Review", position: 2 },
                  { id: "state-progress", name: "In Progress", position: 1 },
                ],
              },
            },
          },
        },
      };
    case "IssueRepositorySuggestions": {
      // Every candidate at FAKE_LINEAR_CONFIDENCE (default 0.5: below the
      // default threshold, so the default project applies).
      const confidence = Number(process.env.FAKE_LINEAR_CONFIDENCE ?? 0.5);
      const candidates = (variables.candidates ?? []) as Array<{
        hostname: string;
        repositoryFullName: string;
      }>;
      return {
        data: {
          issueRepositorySuggestions: {
            suggestions: candidates.slice(0, 1).map((repo) => ({
              hostname: repo.hostname,
              repositoryFullName: repo.repositoryFullName,
              confidence,
            })),
          },
        },
      };
    }
    case "IssueMove":
      issueState = { id: String(variables.stateId), type: "started" };
      return { data: { issueUpdate: { success: true } } };
    default:
      return issueOp(op, variables);
  }
}

/** Phase 5's operations (issue-api.ts). */
function issueOp(op: string, variables: Record<string, unknown>): unknown {
  switch (op) {
    case "GrantedTeams":
      return {
        data: { teams: { nodes: [TEAM], pageInfo: { hasNextPage: false, endCursor: null } } },
      };
    case "IssueState":
      if (!known(variables.id)) return notFound;
      return { data: { issue: { ...ISSUE, url: `${URL_BASE}/ENG-42`, state: state() } } };
    case "IssueScope":
      if (!known(variables.id)) return notFound;
      return {
        data: {
          issue: {
            ...ISSUE,
            url: `${URL_BASE}/ENG-42`,
            team: { ...TEAM, states: { nodes: STATES } },
          },
        },
      };
    case "TeamStates":
      return { data: { team: { ...TEAM, states: { nodes: STATES } } } };
    case "TeamLabels":
      return {
        data: {
          issueLabels: { nodes: [{ id: "label-bug", name: "Bug", isGroup: false, team: null }] },
        },
      };
    case "FindUser":
      return { data: { users: { nodes: [] } } };
    case "IssueDetail":
      if (!known(variables.id)) return notFound;
      return {
        data: {
          issue: {
            ...ISSUE,
            description: "Users land on /login again after signing in.",
            url: `${URL_BASE}/ENG-42`,
            priority: 2,
            priorityLabel: "High",
            state: state(),
            assignee: null,
            team: TEAM,
            labels: { nodes: [] },
            parent: null,
            children: { nodes: [], pageInfo: { hasNextPage: false } },
            comments: {
              // Newest first, as Linear answers `first`.
              nodes: comments.toReversed().map((c) => ({
                id: c.id,
                body: c.body,
                createdAt: new Date().toISOString(),
                user: null,
                botActor: { name: "bb" },
                parent: null,
              })),
              pageInfo: { hasNextPage: false },
            },
          },
        },
      };
    case "CommentCreate": {
      const id = `comment-${comments.length + 1}`;
      comments.push({ id, body: String((variables.input as { body?: string }).body) });
      return {
        data: {
          commentCreate: { success: true, comment: { id, url: `${URL_BASE}/ENG-42#${id}` } },
        },
      };
    }
    case "IssueUpdate": {
      const input = variables.input as { stateId?: string };
      const target = STATES.find((s) => s.id === input.stateId);
      if (target) issueState = { id: target.id, type: target.type };
      return {
        data: {
          issueUpdate: {
            success: true,
            issue: {
              identifier: "ENG-42",
              url: `${URL_BASE}/ENG-42`,
              state: { name: state().name },
            },
          },
        },
      };
    }
    case "IssueCreate": {
      created += 1;
      const identifier = `ENG-${100 + created}`;
      const title = String((variables.input as { title?: string }).title);
      return {
        data: {
          issueCreate: {
            success: true,
            issue: { identifier, title, url: `${URL_BASE}/${identifier}` },
          },
        },
      };
    }
    case "AgentSessionCreateOnIssue": {
      sessions += 1;
      const id = `sess-e2e-${RUN}-${sessions}`;
      return {
        data: {
          agentSessionCreateOnIssue: {
            success: true,
            agentSession: { id, url: `${URL_BASE}/ENG-42#agent-session-${id}` },
          },
        },
      };
    }
    default:
      return { errors: [{ message: `fake Linear does not know ${op}` }] };
  }
}

createServer((request, response) => {
  const chunks: Buffer[] = [];
  request.on("data", (chunk: Buffer) => chunks.push(chunk));
  request.on("end", () => {
    const raw = Buffer.concat(chunks).toString("utf8");
    const at = Date.now();
    let body: unknown;
    if (request.url === "/oauth/token") {
      tokens += 1;
      appendFileSync(logPath, `${json({ at, op: "oauth/token" })}\n`);
      body = {
        access_token: `fake-access-${tokens}`,
        refresh_token: `fake-refresh-${tokens}`,
        expires_in: 86_400,
        scope: "read,write,app:assignable,app:mentionable",
      };
    } else if (request.url === "/graphql") {
      const parsed = JSON.parse(raw) as { query: string; variables?: Record<string, unknown> };
      const op = /(?:query|mutation) (\w+)/.exec(parsed.query)?.[1] ?? "unknown";
      appendFileSync(logPath, `${json({ at, op, variables: parsed.variables ?? {} })}\n`);
      body = graphql(op, parsed.variables ?? {});
    } else {
      response.writeHead(404).end();
      return;
    }
    response.writeHead(200, { "content-type": "application/json" }).end(json(body));
  });
}).listen(port, "127.0.0.1", () => console.log(`fake Linear on http://127.0.0.1:${port}`));
