/**
 * Turning a bb thread's events into Linear agent activities. Pure: the mirror
 * (mirror.ts) feeds events in and posts what comes out.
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

import { formatLinear, shortPath, truncateMarkdown } from "./format-linear.ts";
import type { FinalActivity, TurnState } from "./session-store.ts";

/** A thread event row as `bb.sdk.threads.events.list` returns it; only these fields are read. */
export interface EventRow {
  seq: number;
  type: string;
  data: unknown;
  /** `{ kind: "turn", turnId }` for an event of a turn. */
  scope?: unknown;
}

export const LIMITS = {
  action: 80,
  parameter: 500,
  result: 2_000,
  thought: 600,
  response: 50_000,
  error: 4_000,
  elicitation: 10_000,
  /** One plan entry's text (Linear accepts 10,000), and entries per plan (Linear accepts 100). */
  planEntry: 500,
  planEntries: 100,
} as const;

const SECRET_PATTERNS: RegExp[] = [
  // Authorization schemes: after an auth-named header or key (Authorization:,
  // Proxy-Authorization:, auth=), or anywhere when the value looks like a
  // credential: for Basic, base64 of 16+ characters with a digit or one of
  // +/=; for Bearer and token, 16+ token characters. Prose such as "basic
  // pagination" or "bearer of bad news" is neither.
  /(\b[A-Za-z0-9_-]*auth[A-Za-z0-9_-]*["']?\s*[:=]\s*["']?)(bearer|basic|token)\s+[A-Za-z0-9._~+/=-]{8,}|\b(basic)\s+(?=[A-Za-z0-9+/=]*[0-9+/=])[A-Za-z0-9+/=]{16,}|\b(bearer|token)\s+[A-Za-z0-9._~+/=-]{16,}/gi,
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
 * Configured values shorter than this are not redacted from outbound text:
 * replacing every two- or three-character match would mangle the text. The
 * secret settings' descriptions say so.
 */
export const MIN_KNOWN_SECRET = 4;

/**
 * Replaces secret-shaped substrings, and every value in `known` (the plugin's
 * own secrets and tokens) of at least MIN_KNOWN_SECRET characters, with
 * [redacted]. Longer values go first, so one that contains a shorter one is
 * replaced whole.
 */
export function redact(text: string, known: readonly string[] = []): string {
  let out = text;
  const exact = known
    .filter((secret) => secret.length >= MIN_KNOWN_SECRET)
    .toSorted((a, b) => b.length - a.length);
  for (const secret of exact) out = out.split(secret).join("[redacted]");
  out = out.replace(
    SECRET_PATTERNS[0]!,
    (_m, key?: string, scheme?: string, basic?: string, bare?: string) =>
      key === undefined ? `${basic ?? bare} [redacted]` : `${key}${scheme} [redacted]`,
  );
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
  return truncateMarkdown(text, max);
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
  bb but sqlite3 playwright agent-browser`.split(/\s+/),
);
/** For these, the first argument says what runs, when it is in the list. */
const SUBCOMMANDS: Record<string, ReadonlySet<string>> = {
  git: new Set(
    "status diff log show add commit checkout switch branch push pull fetch rebase merge stash restore reset worktree clone tag grep rev-parse blame cherry-pick".split(
      " ",
    ),
  ),
  bunx: new Set(["tsc", "oxlint", "oxfmt", "playwright", "vitest"]),
  bb: new Set(["plugin", "thread", "status", "linear", "project", "tasks", "captain"]),
  playwright: new Set(["test", "install", "show-report"]),
  "agent-browser": new Set(["open", "snapshot", "screenshot", "click", "close"]),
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
  if (names.length > 1 && names[0] === "cd") names.shift();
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

function displayPath(item: Record<string, unknown>, path: string, known: readonly string[]) {
  const root = str(item.workspaceRoot) ?? str(item.worktreeRoot) ?? str(item.cwd);
  return shortPath(redact(path, known), root ? redact(root, known) : undefined);
}
function fileChangeSummary(
  item: Record<string, unknown>,
  known: readonly string[],
): Summary | null {
  const changes = Array.isArray(item.changes) ? item.changes.filter(isRecord) : [];
  const paths = changes.map((change) => str(change.path)).filter((path): path is string => !!path);
  if (paths.length === 0) return null;
  const more = paths.length > 5 ? ` (+${paths.length - 5} more)` : "";
  const files = `${paths.length} file${paths.length === 1 ? "" : "s"}`;
  return {
    verb: ["Editing", "Edited"],
    parameter: `${paths
      .slice(0, 5)
      .map((path) => displayPath(item, path, known))
      .join(", ")}${more}`,
    result: `${files} ${str(item.status) === "failed" ? "failed" : "changed"}`,
  };
}

function toolCallSummary(item: Record<string, unknown>, known: readonly string[]): Summary | null {
  const label = isRecord(item.presentation) ? item.presentation.label : null;
  const tool = str(item.tool);
  if (!tool) return null;
  const server = str(item.server);
  return {
    verb: ["Calling", "Called"],
    parameter:
      str(label)?.trim() ||
      (isRecord(label)
        ? str(label[item.status === "completed" ? "completed" : "pending"])
        : null) ||
      redact([server, tool].filter(Boolean).join(" "), known)
        .replace(/^mcp_+/, "")
        .replace(/[_-]+/g, " "),
    result: `${outcome(item)}${duration(item.durationMs)}`,
  };
}

function searchSummary(item: Record<string, unknown>, known: readonly string[]): Summary | null {
  const query = str(item.query);
  if (!query) return null;
  const path = str(item.path);
  return {
    verb: ["Searching", "Searched"],
    parameter: path ? `${query} in ${displayPath(item, path, known)}` : query,
  };
}

const ifPresent = (verb: Summary["verb"], parameter: string | null): Summary | null =>
  parameter ? { verb, parameter } : null;

/** One summariser per item type Linear should see; any other type is left out. */
const SUMMARIES: Record<
  string,
  (item: Record<string, unknown>, known: readonly string[]) => Summary | null
> = {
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
  fileRead: (item, known) =>
    ifPresent(["Reading", "Read"], str(item.path) && displayPath(item, String(item.path), known)),
};

/**
 * The action an item stands for, or null for items Linear does not need to
 * see (messages, plans, user input). `completed` picks the past tense and adds
 * a result.
 */
export function itemAction(
  item: unknown,
  completed: boolean,
  known: readonly string[] = [],
): { action: string; parameter: string; result?: string } | null {
  if (!isRecord(item)) return null;
  const summarise = SUMMARIES[str(item.type) ?? ""];
  const summary = summarise ? summarise(item, known) : null;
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
  | { type: "error"; body: string }
  | { type: "elicitation"; body: string };

/** A streamed thought or step: best effort, never stored. `key` names its event. */
export interface Step {
  key: string;
  content: ActivityContent;
  ephemeral: boolean;
}

/** The root turn as a read of thread events leaves it (session-store.ts). */
export interface TurnRead {
  turnId: string | null;
  turnState: TurnState;
  /** The root turn's last agent message, redacted. */
  turnMessage: string | null;
  turnMessageSeq?: number | null;
}

/** One entry of a session's plan, as Linear's `AgentSessionUpdateInput.plan` takes it. */
export interface PlanEntry {
  content: string;
  status: "pending" | "inProgress" | "completed" | "canceled";
}

/** The newest plan a read found: the event's seq orders it; null `entries` clears the plan. */
export interface PlanRead {
  seq: number;
  entries: PlanEntry[] | null;
}

/** bb's plan step statuses (`planSteps` items, legacy `turn/plan/updated`) as Linear's. */
const PLAN_STATUS: Record<string, PlanEntry["status"]> = {
  pending: "pending",
  active: "inProgress",
  completed: "completed",
  failed: "canceled",
};

/**
 * A plan event as the whole plan Linear gets: bb's `planSteps` item (what
 * Claude's to-dos, Codex's plan and an ACP plan become) or the legacy
 * `turn/plan/updated`. A step without a status is pending; an empty plan
 * clears Linear's. Step text is redacted and clipped like any other text.
 */
export function planEntries(steps: unknown, known: readonly string[]): PlanEntry[] | null {
  const entries = (Array.isArray(steps) ? steps : []).filter(isRecord).flatMap((step) => {
    const text = formatLinear(redact(str(step.step) ?? "", known));
    if (!text) return [];
    return [
      {
        content: clip(text, LIMITS.planEntry),
        status: PLAN_STATUS[str(step.status) ?? "pending"] ?? "pending",
      },
    ];
  });
  return entries.length === 0 ? null : entries.slice(0, LIMITS.planEntries);
}

/** The root turn's plan an event carries, or undefined when it carries none. */
function planOf(event: EventRow, data: Record<string, unknown>, known: readonly string[]) {
  if (event.type === "turn/plan/updated") {
    return nestedMark(data) ? undefined : planEntries(data.plan, known);
  }
  const item = data.item;
  if (event.type !== "item/completed" || !isRecord(item) || item.type !== "planSteps")
    return undefined;
  // A subagent's plan is its own, not the session's.
  return nestedMark(data) || nestedMark(item) ? undefined : planEntries(item.steps, known);
}

/** What one read of thread events found. */
export interface PageRead extends TurnRead {
  /** Latest root turn boundary. Earlier session notes cannot answer a later turn. */
  boundary: number;
  /** The last event read: the root turn's end when the read found one. */
  cursorSeq: number;
  /** The root turn's response or error; the read stops at it. */
  final: FinalActivity | null;
  /** The newest thought or step before that, to stream if the throttle allows. */
  step: Step | null;
  /** The newest plan read, up to the final when there is one. */
  plan: PlanRead | null;
}

export const final = (key: string, content: ActivityContent): FinalActivity => ({
  key,
  body: JSON.stringify(content),
});

export function sessionSummary(
  session: { issueIdentifier: string | null; issueTitle: string | null },
  known: readonly string[],
) {
  const title = formatLinear(redact(session.issueTitle ?? "", known));
  return clip(
    [redact(session.issueIdentifier ?? "", known), title]
      .filter(Boolean)
      .join(": ")
      .replace(/\s+/g, " ")
      .trim() || "bb",
    255,
  );
}
const responseBody = (text: string | null, known: readonly string[]) =>
  clip(formatLinear(redact(text ?? "", known)) || "No further updates from bb.", LIMITS.response);

const errorBody = (text: string | null, known: readonly string[]) =>
  clip(
    formatLinear(
      redact(
        text === "the turn was interrupted"
          ? "The work was interrupted."
          : "bb hit an error. Open the thread in bb for details.",
        known,
      ),
    ),
    LIMITS.error,
  );

/** One item event as the step it streams as, or null for items Linear does not see. */
function itemStep(event: EventRow, item: Record<string, unknown>, known: readonly string[]) {
  const completed = event.type === "item/completed";
  const key = `ev:${event.seq}`;
  if (item.type === "reasoning") {
    const text = completed ? formatLinear(redact(reasoningText(item) ?? "", known)) : "";
    // A thought is replaced by the next activity, so it is ephemeral.
    return !text
      ? null
      : {
          key,
          content: { type: "thought", body: clip(redact(text, known), LIMITS.thought) } as const,
          ephemeral: true,
        };
  }
  const action = itemAction(item, completed, known);
  if (action === null) return null;
  const content: ActivityContent = {
    type: "action",
    action: clip(action.action, LIMITS.action),
    parameter: clip(formatLinear(redact(action.parameter, known)) || "Step", LIMITS.parameter),
    ...(action.result === undefined
      ? {}
      : { result: clip(redact(action.result, known), LIMITS.result) }),
  };
  // A started step is replaced by whatever comes next, normally its completion.
  return {
    key,
    content,
    ephemeral:
      !completed ||
      (outcome(item) === "done" &&
        ["fileRead", "search", "webSearch", "webFetch"].includes(String(item.type))),
  };
}

/** The text a `turn/completed` event's error carries. */
function turnError(data: Record<string, unknown>): string | null {
  return isRecord(data.error) ? str(data.error.message) : null;
}

/** The turn an event belongs to, when bb scoped it to one. */
const scopeTurn = (event: EventRow): string | null =>
  isRecord(event.scope) && event.scope.kind === "turn" ? str(event.scope.turnId) : null;

type TurnNote = (start: number, end: number) => string | null;
const anotherTurn = (scoped: string | null, current: string | null) =>
  scoped !== null && current !== null && scoped !== current;
/** A nested turn (a subagent inside a tool call) marks its events with the tool call. */
const nestedMark = (value: unknown) => isRecord(value) && str(value.parentToolCallId) !== null;

/** Whether an agent message is the root turn's: completed, not nested, not another turn's. */
const rootMessage = (
  event: EventRow,
  data: Record<string, unknown>,
  item: Record<string, unknown>,
  ofOtherTurn: boolean,
) => event.type === "item/completed" && !ofOtherTurn && !nestedMark(data) && !nestedMark(item);

const withMessage = (
  turn: TurnRead,
  seq: number,
  item: Record<string, unknown>,
  known: readonly string[],
  url?: string | null,
) => {
  const raw = str(item.text);
  if (!raw) return turn;
  const text = formatLinear(redact(raw, known), url);
  return {
    ...turn,
    turnMessageSeq: text ? seq : null,
    turnMessage: text ? clip(text, LIMITS.response) : null,
  };
};

/** The root turn's end: its response, or its error unless bb's "thread failed" answered it. */
function rootTurnEnd(
  event: EventRow,
  data: Record<string, unknown>,
  turn: TurnRead,
  known: readonly string[],
  start: number,
  note?: TurnNote,
): { turn: TurnRead; final: FinalActivity | null } {
  const key = `turn:${event.seq}`;
  if (str(data.status) === "completed") {
    // A note is anchored to the last event already seen by its tool call,
    // so it also follows a message at the same sequence.
    const since = Math.max(start, turn.turnMessageSeq ?? 0);
    const body = responseBody(note?.(since, event.seq) ?? turn.turnMessage, known);
    return {
      turn: { ...turn, turnState: "done", turnMessage: null, turnMessageSeq: null },
      final: final(key, { type: "response", body }),
    };
  }
  const ended = { ...turn, turnState: "failed" as const, turnMessage: null, turnMessageSeq: null };
  // `failed` with no turn start since: this turn was answered already.
  if (turn.turnState === "failed") return { turn: ended, final: null };
  const text = str(data.status) === "interrupted" ? "the turn was interrupted" : turnError(data);
  return { turn: ended, final: final(key, { type: "error", body: errorBody(text, known) }) };
}

/**
 * Reads thread events (oldest first) from `from`. Only the root turn answers
 * Linear: a nested turn (`parentToolCallId`, as bb's own turn tracking reads
 * it) never ends the turn nor supplies its message, and an event scoped to
 * another turn than the root's is not the root's. The read stops at the root
 * turn's end, so its response is recorded with the cursor that reached it and
 * nothing after it is read until it is posted. The newest message or
 * session note answers the turn, with a brief acknowledgement if neither exists.
 */
export function readPage(
  events: readonly EventRow[],
  from: TurnRead & { cursorSeq: number; threadUrl?: string | null; note?: TurnNote },
  known: readonly string[],
): PageRead {
  let turn: TurnRead = {
    turnId: from.turnId,
    turnState: from.turnState,
    turnMessage: from.turnMessage,
    turnMessageSeq: from.turnMessageSeq,
  };
  let boundary = 0;
  let cursorSeq = from.cursorSeq;
  let step: Step | null = null;
  let plan: PlanRead | null = null;
  for (const event of events) {
    cursorSeq = Math.max(cursorSeq, Number(event.seq));
    const data = isRecord(event.data) ? event.data : {};
    const scoped = scopeTurn(event);
    const ofOtherTurn = anotherTurn(scoped, turn.turnId);
    plan = rootPlan(event, data, ofOtherTurn, known, plan);
    if (event.type === "turn/started") {
      if (nestedMark(data)) continue;
      boundary = event.seq;
      turn = { turnId: scoped, turnState: "open", turnMessage: null, turnMessageSeq: null };
    } else if (event.type === "turn/completed") {
      if (ofOtherTurn || nestedMark(data)) continue;
      const end = rootTurnEnd(event, data, turn, known, boundary, from.note);
      boundary = event.seq;
      step = null;
      turn = end.turn;
      if (end.final !== null) {
        return { ...turn, boundary, cursorSeq, final: end.final, step: null, plan };
      }
    } else if (isRecord(data.item)) {
      const item = data.item;
      if (item.type !== "agentMessage") step = itemStep(event, item, known) ?? step;
      else if (rootMessage(event, data, item, ofOtherTurn))
        turn = withMessage(turn, event.seq, item, known, from.threadUrl);
    }
  }
  return { ...turn, boundary, cursorSeq, final: null, step, plan };
}

/**
 * The newest root plan once `event` is read: the plan it carries, else
 * `newest`. A plan scoped to another turn (`ofOtherTurn`) or marked nested is
 * not the session's.
 */
function rootPlan(
  event: EventRow,
  data: Record<string, unknown>,
  ofOtherTurn: boolean,
  known: readonly string[],
  newest: PlanRead | null,
): PlanRead | null {
  const entries = ofOtherTurn ? undefined : planOf(event, data, known);
  return entries === undefined ? newest : { seq: Number(event.seq), entries };
}

/** The error that answers a thread bb reports failed outside any turn the mirror read. */
export function failureFinal(cursorSeq: number, text: string | null, known: readonly string[]) {
  return final(`failed:${cursorSeq}`, { type: "error", body: errorBody(text, known) });
}

/** The error that ends a session that could not start (`key` is its end state). */
export function sessionEndFinal(key: string, body: string, known: readonly string[]) {
  return final(key, { type: "error", body: clip(formatLinear(redact(body, known)), LIMITS.error) });
}
