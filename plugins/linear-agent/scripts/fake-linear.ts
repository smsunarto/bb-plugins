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
            title: "Fix the login redirect",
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
