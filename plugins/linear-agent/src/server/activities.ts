/**
 * Turning a bb thread's events into Linear agent activities, and keeping their
 * rate inside Linear's budget. Pure: the mirror (mirror.ts) feeds events in
 * and posts what comes out.
 *
 * Content is a summary, never raw output: a command posts the names of the
 * programs it runs (from an allowlist, never its arguments) and its exit
 * code, a file change its paths, a tool call its name. Redaction of
 * secret-shaped text is a backstop on top of that, not the main defence.
 *
 * Limits: Linear accepts `body` and `result` up to 250,000 characters
 * (AgentActivityCreateInput.content in Linear's SDL). The caps here are far
 * below that so the session stays readable.
 */

import type { OutboxInsert, OutboxRow, TurnState } from "./session-store.ts";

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

/**
 * Commands post by name only, from this table: anything else is "a command".
 * Arguments never post, since a credential can sit in any of them (`curl -u
 * user:pass`, `mysql -pSECRET`, `TOKEN=x cmd`, a cookie header).
 */
const COMMANDS = new Set(
  `git gh bun bunx npm npx pnpm yarn node deno tsc vitest jest pytest python python3 pip pip3 uv
  cargo rustc go make just docker kubectl terraform ls cat head tail wc sed awk rg grep find fd
  sort uniq diff jq mkdir rm mv cp touch chmod ln echo printf pwd cd test true false sleep env
  which curl wget tar unzip oxlint oxfmt eslint prettier biome ruff black mypy swift xcodebuild
  bb but`.split(/\s+/),
);
/** For these, the first argument says what runs, when it is in the list. */
const SUBCOMMANDS: Record<string, ReadonlySet<string>> = {
  git: new Set(
    "status diff log show add commit checkout switch branch push pull fetch rebase merge stash restore reset worktree clone tag grep rev-parse blame cherry-pick".split(
      " ",
    ),
  ),
  gh: new Set(["pr", "issue", "run", "repo", "release", "workflow"]),
  bun: new Set(["test", "run", "install", "add", "remove", "build", "x"]),
  npm: new Set(["test", "run", "install", "ci", "exec", "publish"]),
  pnpm: new Set(["test", "run", "install", "add", "exec", "build"]),
  yarn: new Set(["test", "run", "install", "add", "build"]),
  cargo: new Set(["build", "test", "run", "check", "fmt", "clippy"]),
  go: new Set(["build", "test", "run", "vet", "mod", "fmt"]),
  uv: new Set(["run", "sync", "pip", "add"]),
  docker: new Set(["build", "run", "ps", "compose", "logs"]),
  but: new Set(["status", "diff", "commit", "push", "pull", "branch"]),
};
const SHELLS = new Set(["bash", "sh", "zsh"]);

/** `/bin/bash -lc 'script'` → `script`, one level deep; otherwise null. */
function shellScript(words: readonly string[], raw: string): string | null {
  const shell = words[0]?.split("/").pop() ?? "";
  if (!SHELLS.has(shell)) return null;
  const flag = words.findIndex((word, index) => index > 0 && /^-[a-z]*c$/.test(word));
  if (flag < 0) return null;
  const after = raw.slice(raw.indexOf(words[flag]!) + words[flag]!.length).trim();
  const quoted = /^(['"])([\s\S]*)\1$/.exec(after);
  return quoted ? quoted[2]! : after;
}

/** One simple command, by the table: `git checkout`, `curl`, or null when unknown. */
function commandName(segment: string): string | null {
  const words = segment.trim().split(/\s+/).filter(Boolean);
  // Leading `NAME=value` assignments are skipped, never shown.
  let index = 0;
  while (index < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[index]!)) index += 1;
  if (words[index] === "sudo") index += 1;
  const name = words[index]?.split("/").pop() ?? "";
  if (!COMMANDS.has(name)) return null;
  const sub = words[index + 1];
  return sub !== undefined && SUBCOMMANDS[name]?.has(sub) ? `${name} ${sub}` : name;
}

/** The commands a command line runs, by name only, at most three. */
export function commandLabel(command: string): string {
  const words = command.trim().split(/\s+/);
  const script = shellScript(words, command.trim()) ?? command;
  const names: string[] = [];
  for (const segment of script.split(/&&|\|\||;|\||\n/)) {
    if (segment.trim() === "") continue;
    const name = commandName(segment) ?? "a command";
    if (names.at(-1) !== name) names.push(name);
  }
  if (names.length === 0) return "a command";
  return names.length > 3 ? `${names.slice(0, 3).join(", ")} …` : names.join(", ");
}

function commandSummary(item: Record<string, unknown>): Summary | null {
  const command = str(item.command) ?? "";
  if (command.trim() === "") return null;
  const exit = typeof item.exitCode === "number" ? `exit ${item.exitCode}` : outcome(item);
  return {
    verb: ["Running", "Ran"],
    parameter: commandLabel(command),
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

export type ActivityContent =
  | { type: "thought"; body: string }
  | { type: "action"; action: string; parameter: string; result?: string }
  | { type: "response"; body: string }
  | { type: "error"; body: string };

/** The thread state a page of events starts from and leaves behind (session-store.ts). */
export interface TurnRead {
  turnState: TurnState;
  /** The current turn's last agent message, redacted. */
  turnMessage: string | null;
}

/** What a page of thread events adds to the outbox, and the turn state after it. */
export interface PageRead extends TurnRead {
  rows: OutboxInsert[];
}

const row = (sourceKey: string, content: ActivityContent, ephemeral: boolean): OutboxInsert => ({
  sourceKey,
  kind: content.type,
  ephemeral,
  content: JSON.stringify(content),
});

const responseBody = (text: string | null, known: readonly string[]) =>
  clip(
    redact(text?.trim() || "bb finished this turn without a final message.", known),
    LIMITS.response,
  );

const errorBody = (text: string | null, known: readonly string[]) =>
  clip(redact(`bb's thread stopped with an error${text ? `: ${text}` : "."}`, known), LIMITS.error);

/** One item event as the outbox row it becomes, or null for items Linear does not see. */
function itemRow(event: EventRow, item: Record<string, unknown>, known: readonly string[]) {
  const completed = event.type === "item/completed";
  const key = `ev:${event.seq}`;
  if (item.type === "reasoning") {
    const text = completed ? reasoningText(item) : null;
    // A thought is replaced by the next activity, so it is ephemeral.
    return text === null
      ? null
      : row(key, { type: "thought", body: clip(redact(text, known), LIMITS.thought) }, true);
  }
  const action = itemAction(item, completed);
  if (action === null) return null;
  const content: ActivityContent = {
    type: "action",
    action: clip(action.action, LIMITS.action),
    parameter: clip(redact(action.parameter, known), LIMITS.parameter),
    ...(action.result === undefined
      ? {}
      : { result: clip(redact(action.result, known), LIMITS.result) }),
  };
  // A started step is replaced by whatever comes next, normally its completion.
  return row(key, content, !completed);
}

/** The text a `turn/completed` event's error carries. */
function turnError(data: unknown): string | null {
  if (!isRecord(data) || !isRecord(data.error)) return null;
  return str(data.error.message);
}

interface ReadContext {
  known: readonly string[];
  fallbackOutput: string | null;
}

/** One event's effect: the turn after it, and the outbox row it adds, if any. */
type EventReader = (
  event: EventRow,
  data: Record<string, unknown>,
  turn: TurnRead,
  context: ReadContext,
) => { turn: TurnRead; row?: OutboxInsert | null };

/** A turn's end: its response, or its error unless bb's "thread failed" already gave one. */
const turnCompleted: EventReader = (event, data, turn, { known, fallbackOutput }) => {
  const key = `turn:${event.seq}`;
  if (str(data.status) === "completed") {
    const body = responseBody(turn.turnMessage ?? fallbackOutput, known);
    return {
      turn: { turnState: "done", turnMessage: null },
      row: row(key, { type: "response", body }, false),
    };
  }
  // `failed` with no turn start since: this turn was answered already.
  if (turn.turnState === "failed") return { turn: { turnState: "failed", turnMessage: null } };
  const text = str(data.status) === "interrupted" ? "the turn was interrupted" : turnError(data);
  return {
    turn: { turnState: "failed", turnMessage: null },
    row: row(key, { type: "error", body: errorBody(text, known) }, false),
  };
};

/** An item: an agent message is remembered for the turn's end; a step or thought is a row. */
const itemEvent: EventReader = (event, data, turn, { known }) => {
  const item = data.item;
  if (!isRecord(item)) return { turn };
  if (item.type !== "agentMessage") return { turn, row: itemRow(event, item, known) };
  const text = event.type === "item/completed" ? str(item.text) : null;
  return text
    ? { turn: { ...turn, turnMessage: clip(redact(text, known), LIMITS.response) } }
    : { turn };
};

const READERS: Record<string, EventReader> = {
  "turn/started": () => ({ turn: { turnState: "open", turnMessage: null } }),
  "turn/completed": turnCompleted,
  "item/started": itemEvent,
  "item/completed": itemEvent,
};

/**
 * Reads one page of thread events (oldest first) into outbox rows. A turn's
 * end becomes its `response` (the turn's last agent message, else
 * `fallbackOutput`) or its `error`, keyed by the `turn/completed` event, so
 * it is written once with the cursor that passed it.
 */
export function readPage(
  events: readonly EventRow[],
  from: TurnRead,
  known: readonly string[],
  fallbackOutput: string | null = null,
): PageRead {
  const rows: OutboxInsert[] = [];
  let turn: TurnRead = { turnState: from.turnState, turnMessage: from.turnMessage };
  for (const event of events) {
    const reader = READERS[event.type];
    if (reader === undefined) continue;
    const out = reader(event, isRecord(event.data) ? event.data : {}, turn, {
      known,
      fallbackOutput,
    });
    turn = out.turn;
    if (out.row) rows.push(out.row);
  }
  return { rows, ...turn };
}

/** Whether `events` end a turn that has no agent message to answer with. */
export function needsFallbackOutput(events: readonly EventRow[], from: TurnRead): boolean {
  let message = from.turnMessage !== null;
  for (const event of events) {
    const data = isRecord(event.data) ? event.data : {};
    if (event.type === "turn/started") message = false;
    else if (
      event.type === "item/completed" &&
      isRecord(data.item) &&
      data.item.type === "agentMessage"
    ) {
      message = message || !!str(data.item.text);
    } else if (event.type === "turn/completed" && str(data.status) === "completed" && !message) {
      return true;
    }
  }
  return false;
}

/** An `error` the session itself posts: it could not start, or started too late. */
export function sessionErrorRow(sourceKey: string, body: string, known: readonly string[]) {
  return row(sourceKey, { type: "error", body: clip(redact(body, known), LIMITS.error) }, false);
}

/** The error row for a thread bb reports failed outside any turn the pump read. */
export function failureRow(cursorSeq: number, text: string | null, known: readonly string[]) {
  return row(`failed:${cursorSeq}`, { type: "error", body: errorBody(text, known) }, false);
}

const contentOf = (outbox: OutboxRow) => JSON.parse(outbox.content) as ActivityContent;
const isFinished = (outbox: OutboxRow) => outbox.kind === "action" && !outbox.ephemeral;
const isFinal = (outbox: OutboxRow) => outbox.kind === "response" || outbox.kind === "error";

/**
 * The activity a claimed group posts as: one row as itself; several finished
 * steps as one action listing them.
 */
export function postContent(rows: readonly OutboxRow[]): {
  content: ActivityContent;
  ephemeral: boolean;
} {
  if (rows.length === 1) return { content: contentOf(rows[0]!), ephemeral: rows[0]!.ephemeral };
  const steps = rows.map(contentOf).filter((content) => content.type === "action");
  const lines = steps.map(
    (step) =>
      `- ${step.action} \`${step.parameter.replace(/`/g, "'")}\`${step.result ? ` → ${step.result}` : ""}`,
  );
  return {
    content: {
      type: "action",
      action: `Ran ${steps.length} steps`,
      parameter: clip(steps.map((step) => step.parameter).join("; "), LIMITS.parameter),
      result: clip(lines.join("\n"), LIMITS.result),
    },
    ephemeral: false,
  };
}

/** What the poster does next with a session's outbox. */
export type PostPlan =
  | { kind: "idle" }
  | { kind: "wait"; until: number }
  /** Rows a crash or a failure left claimed: send them again under the same key. */
  | { kind: "resend"; postKey: string; rows: OutboxRow[]; stream: boolean }
  | { kind: "post"; postKey: string; claim: OutboxRow[]; drop: OutboxRow[]; stream: boolean };

const plan = (claim: OutboxRow[], drop: OutboxRow[], stream: boolean): PostPlan => ({
  kind: "post",
  postKey: `o:${claim[0]!.id}`,
  claim,
  drop,
  stream,
});

/**
 * Picks the next post from a session's outbox, oldest rows first.
 *
 * - A turn's end flushes at once: the finished steps before it as one action,
 *   then the response or error. Thoughts and running steps before it go.
 * - Otherwise one post per SESSION_INTERVAL_MS: the finished steps so far as
 *   one action, else the newest thought or running step (Linear would replace
 *   the older ones anyway).
 * - bb finishes a reasoning item at the moment the next step starts, so that
 *   step would replace the thought before Linear ever showed it: the thought
 *   posts first and the step waits one interval.
 */
export function planPost(outbox: readonly OutboxRow[], now: number, lastPostAt: number): PostPlan {
  const claimed = outbox.filter((entry) => entry.postKey !== null);
  if (claimed.length > 0) {
    const postKey = claimed[0]!.postKey!;
    const rows = claimed.filter((entry) => entry.postKey === postKey);
    return {
      kind: "resend",
      postKey,
      rows,
      stream: !rows.some(isFinal) && rows.every((r) => r.ephemeral),
    };
  }
  if (outbox.length === 0) return { kind: "idle" };
  const final = outbox.findIndex(isFinal);
  if (final >= 0) {
    const before = outbox.slice(0, final);
    const steps = before.filter(isFinished);
    const stale = before.filter((entry) => !isFinished(entry));
    return steps.length > 0 ? plan(steps, stale, false) : plan([outbox[final]!], stale, false);
  }
  if (now < lastPostAt + SESSION_INTERVAL_MS)
    return { kind: "wait", until: lastPostAt + SESSION_INTERVAL_MS };
  const lastDone = outbox.findLastIndex(isFinished);
  if (lastDone >= 0) {
    const upTo = outbox.slice(0, lastDone + 1);
    return plan(
      upTo.filter(isFinished),
      upTo.filter((entry) => !isFinished(entry)),
      true,
    );
  }
  const newest = outbox.at(-1)!;
  const thought = outbox.findLast((entry) => entry.kind === "thought");
  if (newest.kind === "action" && thought !== undefined) {
    return plan(
      [thought],
      outbox.filter((entry) => entry !== thought && entry !== newest),
      true,
    );
  }
  return plan([newest], outbox.slice(0, -1), true);
}

/** The gap between two streamed posts of one session. */
export const SESSION_INTERVAL_MS = 5_000;
