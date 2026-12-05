/**
 * Turning a bb thread's events into Linear agent activities, and keeping their
 * rate inside Linear's budget. Pure: the mirror (mirror.ts) feeds events in
 * and posts what comes out.
 *
 * Content is a summary, never raw output: a command posts its command line
 * and exit code, a file change its paths, a tool call its name. Redaction of
 * secret-shaped text is a backstop on top of that, not the main defence.
 *
 * Limits: Linear accepts `body` and `result` up to 250,000 characters
 * (AgentActivityCreateInput.content in Linear's SDL). The caps here are far
 * below that so the session stays readable.
 */

/** A thread event row as `bb.sdk.threads.events.list` returns it; only these fields are read. */
export interface EventRow {
  seq: number;
  type: string;
  data: unknown;
}

export const LIMITS = {
  action: 80,
  parameter: 500,
  result: 2_000,
  thought: 2_000,
  response: 50_000,
  error: 4_000,
} as const;

/** One activity the mirror may post. `ephemeral` ones are replaced by Linear's next activity. */
export type Candidate =
  | { kind: "action"; action: string; parameter: string; result?: string; ephemeral: boolean }
  | { kind: "thought"; body: string; ephemeral: true };

const SECRET_PATTERNS: RegExp[] = [
  // Authorization headers and bearer tokens.
  /\b(bearer|basic|token)\s+[A-Za-z0-9._~+/=-]{8,}/gi,
  // Well-known token prefixes: GitHub, Slack, OpenAI/Anthropic, AWS, Linear, Stripe, npm, Google.
  /\b(gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[abposr]-[A-Za-z0-9-]{10,}|sk-[A-Za-z0-9_-]{16,}|AKIA[0-9A-Z]{16}|lin_(?:api|oauth)_[A-Za-z0-9]{16,}|[rs]k_live_[A-Za-z0-9]{16,}|npm_[A-Za-z0-9]{30,}|AIza[0-9A-Za-z_-]{30,})\b/g,
  // KEY=value and "key": "value" where the name says secret.
  /\b([A-Za-z0-9_]*(?:SECRET|TOKEN|PASSWORD|PASSWD|API_?KEY|PRIVATE_?KEY|CREDENTIAL)[A-Za-z0-9_]*)(["']?\s*[=:]\s*)("[^"]*"|'[^']*'|[^\s&"']+)/gi,
  // Credentials in URLs.
  /(https?:\/\/)[^\s/@:]+:[^\s/@]+@/gi,
  // PEM blocks.
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
];

/**
 * Replaces secret-shaped substrings, and every value in `known` (the plugin's
 * own secrets and tokens), with [redacted].
 */
export function redact(text: string, known: readonly string[] = []): string {
  let out = text;
  for (const secret of known) {
    if (secret.length >= 8) out = out.split(secret).join("[redacted]");
  }
  out = out.replace(SECRET_PATTERNS[0]!, (_m, scheme: string) => `${scheme} [redacted]`);
  out = out.replace(SECRET_PATTERNS[1]!, "[redacted]");
  out = out.replace(
    SECRET_PATTERNS[2]!,
    (_m, name: string, sep: string) => `${name}${sep}[redacted]`,
  );
  out = out.replace(SECRET_PATTERNS[3]!, (_m, scheme: string) => `${scheme}[redacted]@`);
  out = out.replace(SECRET_PATTERNS[4]!, "[redacted private key]");
  return out;
}

/** Cuts `text` to `max` characters, marking the cut. */
export function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, Math.max(0, max - 1))}…`;
}

/** One line, so a multi-line command reads as a parameter. */
const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();

/** Drops query and fragment, which may carry tokens. */
function bareUrl(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return url.split(/[?#]/)[0] ?? url;
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const str = (value: unknown): string | null => (typeof value === "string" ? value : null);

function duration(ms: unknown): string {
  return typeof ms === "number" && Number.isFinite(ms) ? ` in ${(ms / 1000).toFixed(1)} s` : "";
}

function outcome(item: Record<string, unknown>): string {
  const status = str(item.status);
  if (status === "failed") return "failed";
  if (status === "interrupted") return "interrupted";
  return "done";
}

interface Summary {
  /** Present and past tense of the verb. */
  verb: readonly [pending: string, done: string];
  parameter: string;
  /** Shown once the step completed. */
  result?: string;
}

const strings = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((part): part is string => typeof part === "string") : [];

function commandSummary(item: Record<string, unknown>): Summary | null {
  const command = oneLine(str(item.command) ?? "");
  if (command === "") return null;
  const exit = typeof item.exitCode === "number" ? `exit ${item.exitCode}` : outcome(item);
  return {
    verb: ["Running", "Ran"],
    parameter: command,
    result: `${exit}${duration(item.durationMs)}`,
  };
}

function fileChangeSummary(item: Record<string, unknown>): Summary | null {
  const changes = Array.isArray(item.changes) ? item.changes.filter(isRecord) : [];
  const paths = changes.map((change) => str(change.path)).filter((path): path is string => !!path);
  if (paths.length === 0) return null;
  const more = paths.length > 5 ? ` (+${paths.length - 5} more)` : "";
  const files = `${paths.length} file${paths.length === 1 ? "" : "s"}`;
  return {
    verb: ["Editing", "Edited"],
    parameter: `${paths.slice(0, 5).join(", ")}${more}`,
    result: `${files} ${str(item.status) === "failed" ? "failed" : "changed"}`,
  };
}

function toolCallSummary(item: Record<string, unknown>): Summary | null {
  const tool = str(item.tool);
  if (!tool) return null;
  const server = str(item.server);
  return {
    verb: ["Calling", "Called"],
    parameter: server ? `${server}.${tool}` : tool,
    result: `${outcome(item)}${duration(item.durationMs)}`,
  };
}

function searchSummary(item: Record<string, unknown>): Summary | null {
  const query = str(item.query);
  if (!query) return null;
  const path = str(item.path);
  return { verb: ["Searching", "Searched"], parameter: path ? `${query} in ${path}` : query };
}

const ifPresent = (verb: Summary["verb"], parameter: string | null): Summary | null =>
  parameter ? { verb, parameter } : null;

/** One summariser per item type Linear should see; any other type is left out. */
const SUMMARIES: Record<string, (item: Record<string, unknown>) => Summary | null> = {
  commandExecution: commandSummary,
  fileChange: fileChangeSummary,
  toolCall: toolCallSummary,
  search: searchSummary,
  webSearch: (item) =>
    ifPresent(["Searching the web", "Searched the web"], strings(item.queries).join("; ")),
  webFetch: (item) => {
    const url = str(item.url);
    return ifPresent(["Fetching", "Fetched"], url && bareUrl(url));
  },
  fileRead: (item) => ifPresent(["Reading", "Read"], str(item.path)),
};

/**
 * The action an item stands for, or null for items Linear does not need to
 * see (messages, plans, user input). `completed` picks the past tense and adds
 * a result.
 */
export function itemAction(
  item: unknown,
  completed: boolean,
): { action: string; parameter: string; result?: string } | null {
  if (!isRecord(item)) return null;
  const summarise = SUMMARIES[str(item.type) ?? ""];
  const summary = summarise ? summarise(item) : null;
  if (summary === null) return null;
  return {
    action: completed ? summary.verb[1] : summary.verb[0],
    parameter: summary.parameter,
    ...(completed && summary.result !== undefined ? { result: summary.result } : {}),
  };
}

/** The reasoning text of a completed reasoning item: its summary, else its content. */
function reasoningText(item: Record<string, unknown>): string | null {
  const summary = strings(item.summary).join("\n").trim();
  const text = summary || strings(item.content).join("\n").trim();
  return text === "" ? null : text;
}

/** Maps thread event rows to candidates, in order. `known` is redacted from every string. */
export function candidatesFrom(rows: readonly EventRow[], known: readonly string[]): Candidate[] {
  const out: Candidate[] = [];
  for (const row of rows) {
    if (row.type !== "item/started" && row.type !== "item/completed") continue;
    const item = isRecord(row.data) ? row.data.item : undefined;
    if (!isRecord(item)) continue;
    const completed = row.type === "item/completed";
    if (item.type === "reasoning") {
      if (!completed) continue;
      const text = reasoningText(item);
      if (text !== null) {
        out.push({
          kind: "thought",
          body: clip(redact(text, known), LIMITS.thought),
          ephemeral: true,
        });
      }
      continue;
    }
    const action = itemAction(item, completed);
    if (action === null) continue;
    out.push({
      kind: "action",
      action: clip(action.action, LIMITS.action),
      parameter: clip(redact(action.parameter, known), LIMITS.parameter),
      ...(action.result === undefined
        ? {}
        : { result: clip(redact(action.result, known), LIMITS.result) }),
      // A started action is replaced by whatever comes next, normally its completion.
      ephemeral: !completed,
    });
  }
  return out;
}

/**
 * Folds everything pending into at most one activity. Completed actions are
 * kept: one posts as itself, several as one action listing them. With none,
 * the newest ephemeral candidate (an action in progress or a thought) posts,
 * since Linear would replace the older ones anyway.
 */
export function coalesce(pending: readonly Candidate[]): Candidate | null {
  const done = pending.filter(
    (candidate): candidate is Extract<Candidate, { kind: "action" }> =>
      candidate.kind === "action" && !candidate.ephemeral,
  );
  if (done.length === 1) return done[0]!;
  if (done.length > 1) {
    const lines = done.map(
      (step) =>
        `- ${step.action} \`${step.parameter.replace(/`/g, "'")}\`${step.result ? ` → ${step.result}` : ""}`,
    );
    return {
      kind: "action",
      action: `Ran ${done.length} steps`,
      parameter: clip(done.map((step) => step.parameter).join("; "), LIMITS.parameter),
      result: clip(lines.join("\n"), LIMITS.result),
      ephemeral: false,
    };
  }
  return pending.at(-1) ?? null;
}

/**
 * What one streamed post sends now, and what stays pending for the next.
 *
 * - Finished steps post now. Thoughts and running steps that came after the
 *   last of them stay pending: they are newer than anything posted.
 * - bb finishes a reasoning item at the moment the next step starts, so that
 *   step's ephemeral action would replace the thought before Linear ever
 *   showed it. The thought posts first and the step waits one interval; if
 *   the step finishes meanwhile, its permanent action posts instead.
 */
export function nextPost(pending: readonly Candidate[]): {
  post: Candidate | null;
  keep: Candidate[];
} {
  const lastDone = pending.findLastIndex(
    (candidate) => candidate.kind === "action" && !candidate.ephemeral,
  );
  if (lastDone >= 0) {
    return { post: coalesce(pending.slice(0, lastDone + 1)), keep: pending.slice(lastDone + 1) };
  }
  const post = coalesce(pending);
  if (post?.kind === "action" && post.ephemeral) {
    const thought = pending.findLast((candidate) => candidate.kind === "thought");
    if (thought !== undefined) return { post: thought, keep: [post] };
  }
  return { post, keep: [] };
}

/**
 * The streaming budget for one Linear workspace. Linear allows an OAuth app
 * 5,000 requests an hour per app user, and every session in a workspace acts
 * as the same app user, so the bucket is per workspace.
 *
 * - `ratePerHour` refills it: 3,000/h for streamed thoughts and actions,
 *   leaving 2,000/h for acknowledgements, responses, errors, links, issue
 *   updates and token refreshes.
 * - Acknowledgements, responses and errors never wait, but they spend tokens,
 *   so a burst of them slows streaming down rather than overrunning Linear.
 * - A 429 blocks the workspace until its `Retry-After`.
 */
export class Budget {
  private tokens: number;
  private updatedAt: number;
  private blockedUntil = 0;
  private readonly ratePerHour: number;
  private readonly burst: number;

  constructor(ratePerHour: number, burst: number, now: number) {
    this.ratePerHour = ratePerHour;
    this.burst = burst;
    this.tokens = burst;
    this.updatedAt = now;
  }

  private refill(now: number): void {
    const elapsed = Math.max(0, now - this.updatedAt);
    this.tokens = Math.min(this.burst, this.tokens + (elapsed * this.ratePerHour) / 3_600_000);
    this.updatedAt = now;
  }

  /** Spends a token for a streamed post when one is free and Linear has not blocked us. */
  tryTake(now: number): boolean {
    if (now < this.blockedUntil) return false;
    this.refill(now);
    if (this.tokens < 1) return false;
    this.tokens -= 1;
    return true;
  }

  /** Spends a token for a post that does not wait; the balance may go negative. */
  charge(now: number): void {
    this.refill(now);
    this.tokens -= 1;
  }

  block(until: number): void {
    this.blockedUntil = Math.max(this.blockedUntil, until);
  }

  blockedAt(now: number): number | null {
    return now < this.blockedUntil ? this.blockedUntil : null;
  }
}

/** Streamed posts per workspace and hour, and the burst a quiet workspace may spend at once. */
export const STREAM_RATE_PER_HOUR = 3_000;
export const STREAM_BURST = 20;
/** The gap between two streamed posts of one session. */
export const SESSION_INTERVAL_MS = 5_000;
