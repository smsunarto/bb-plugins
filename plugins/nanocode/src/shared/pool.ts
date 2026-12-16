// The provider bridge receives an authenticated, host-local BB server URL.
// Only the server plugin may resolve the upstream Account Pooler route.
export const poolPath = "/api/v1/plugins/nanocode/http";
export const poolUrlEnv = "BB_NANOCODE_POOL_URL";
export const poolTicketEnv = "BB_NANOCODE_POOL_TICKET";
export const ticketHeader = "x-nanocode-ticket";
export const threadHeader = "x-nanocode-thread";

export const routes = {
  codex: { path: "/v1/responses", api: "openai-codex-responses", upstream: "/responses" },
  claude: { path: "/v1/messages", api: "anthropic-messages", upstream: "/v1/messages" },
} as const;
export type Family = keyof typeof routes;

export function familyFor(model: string): Family | undefined {
  if (model.startsWith("gpt-")) return "codex";
  if (model.startsWith("claude-")) return "claude";
  return;
}

// Forward only model protocol fields. BB, the local CLI and the hub each
// authenticate their own hop, including on a remote checkout machine.
const requestHeaders = [
  "accept",
  "content-type",
  "anthropic-version",
  "anthropic-beta",
  "openai-beta",
  "thread-id",
  "session-id",
  "x-claude-code-session-id",
  "x-codex-turn-metadata",
  "x-codex-turn-state",
  "x-codex-beta-features",
  "x-codex-exclude",
  "x-codex-exclude-stream-fields",
  "x-openai-internal-codex-responses-lite",
];
const responseHeaders = [
  "content-type",
  "retry-after",
  "request-id",
  "x-request-id",
  "x-codex-turn-state",
];

function select(source: Headers, names: string[]) {
  const headers = new Headers();
  for (const name of names) {
    const value = source.get(name);
    if (value) headers.set(name, value);
  }
  return headers;
}

export function modelHeaders(source: Headers) {
  return select(source, requestHeaders);
}
export function replyHeaders(source: Headers) {
  const headers = select(source, responseHeaders);
  headers.set("cache-control", "no-store");
  return headers;
}
