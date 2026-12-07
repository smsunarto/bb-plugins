/**
 * Sends one signed, fresh AgentSessionEvent to a running webhook listener with
 * curl, as Linear would. The body is signed exactly as sent (`--data-binary`).
 *
 *   LINEAR_WEBHOOK_SECRET=<test secret> bun scripts/send-test-webhook.ts <url> [created]
 *   LINEAR_WEBHOOK_SECRET=<test secret> LINEAR_SESSION_ID=<id> \
 *     bun scripts/send-test-webhook.ts <url> prompted <message | --stop>
 *
 * <url> is the full webhook URL, e.g. http://127.0.0.1:38950/linear/webhook.
 * The session is on issue ENG-42 of team ENG, in the workspace `test-org`
 * (LINEAR_ORG_ID overrides it), which is the one scripts/fake-linear.ts installs.
 * `created` starts a new session (LINEAR_SESSION_ID names it, else a random
 * id); `prompted` sends a follow-up, or with `--stop` a stop, into
 * the session LINEAR_SESSION_ID.
 * The secret comes from the environment so it stays out of argv and history;
 * use a test secret, never the real one.
 */
import { spawnSync } from "node:child_process";
import { createHmac, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const [url, action = "created", ...words] = process.argv.slice(2);
const secret = process.env.LINEAR_WEBHOOK_SECRET;
if (!url || !secret) {
  console.error(
    "usage: LINEAR_WEBHOOK_SECRET=<secret> bun scripts/send-test-webhook.ts <url> [action]",
  );
  process.exit(2);
}

const now = Date.now();
const sessionId = process.env.LINEAR_SESSION_ID ?? `test-session-${randomUUID().slice(0, 8)}`;
const stop = words.includes("--stop");
const message = words.filter((word) => word !== "--stop").join(" ");
const prompted = {
  agentActivity: {
    id: randomUUID(),
    agentSessionId: sessionId,
    createdAt: new Date(now).toISOString(),
    ...(message ? { body: message, content: { type: "prompt", body: message } } : {}),
    ...(stop ? { signal: "stop" } : {}),
    user: { id: "user-e2e", name: "E2E User" },
  },
};
const body = JSON.stringify({
  type: "AgentSessionEvent",
  action,
  createdAt: new Date(now).toISOString(),
  organizationId: process.env.LINEAR_ORG_ID ?? "test-org",
  oauthClientId: "test-client",
  appUserId: "test-app-user",
  webhookTimestamp: now,
  webhookId: "test-webhook",
  ...(action === "prompted" ? prompted : {}),
  agentSession: {
    id: sessionId,
    status: "pending",
    issueId: "issue-eng-42",
    url: "https://linear.app/test/agent-session/e2e",
    issue: {
      id: "issue-eng-42",
      identifier: "ENG-42",
      title: "Fix the login redirect",
      url: "https://linear.app/test/issue/ENG-42",
      team: { id: "team-eng", key: process.env.LINEAR_TEAM_KEY ?? "ENG", name: "Engineering" },
    },
  },
  promptContext: `<issue identifier="ENG-42"><title>Fix the login redirect</title><description>${process.env.LINEAR_ISSUE_DESCRIPTION ?? "Simulated delivery."}</description><team name="Engineering"/></issue>`,
  guidance: [{ body: "Open pull requests as drafts.", origin: { type: "Organization" } }],
});
const signature = createHmac("sha256", secret).update(body).digest("hex");

const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "linear-webhook-"));
try {
  const file = join(dir, "body.json");
  writeFileSync(file, body);
  const result = spawnSync(
    "curl",
    [
      "-sS",
      "-w",
      "\nHTTP %{http_code}\n",
      "-X",
      "POST",
      "-H",
      "content-type: application/json; charset=utf-8",
      "-H",
      `linear-delivery: ${randomUUID()}`,
      "-H",
      "linear-event: AgentSessionEvent",
      "-H",
      `linear-signature: ${signature}`,
      "-H",
      `linear-timestamp: ${now}`,
      "--data-binary",
      `@${file}`,
      url,
    ],
    { stdio: "inherit" },
  );
  process.exitCode = result.status ?? 1;
} finally {
  rmSync(dir, { recursive: true, force: true });
}
