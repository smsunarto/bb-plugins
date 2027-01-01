// Local (bb-plugins): Agent components, what an agent reports about
// its own work: the handoff, what is waiting, the subagents it ran, and the
// tries of a step that failed before it passed. Drawn from uistacks'
// AI-agent patterns and our thread traces. Each reader turns what an agent
// writes into a checked shape the renderer and the markdown twin share;
// anything unusable is an error the reply shows in place of the block.
import { count, isAction, isBinding, isNode, isObject, positiveInteger } from "../../kit/fields";
import type { Value } from "../../language/types";

export type Read<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: string };

const ok = <T>(value: T): Read<T> => ({ ok: true, value });
const fail = (error: string): Read<never> => ({ ok: false, error });

function record(value: Value | undefined): Readonly<Record<string, Value>> | null {
  return isObject(value) && !isNode(value) && !isAction(value) && !isBinding(value)
    ? (value as Readonly<Record<string, Value>>)
    : null;
}

function text(value: Value | undefined): string | null {
  if (typeof value === "string") return value.trim() === "" ? null : value.trim();
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return null;
}

/** Seconds, fractions kept: a duration or a wait. */
function seconds(value: Value | undefined): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

function list(value: Value | undefined): readonly Value[] {
  return Array.isArray(value) ? value : [];
}

/** Text cut to about 40 characters, for an error that quotes it. */
function clip(value: string): string {
  return value.length > 40 ? `${value.slice(0, 39)}…` : value;
}

/** A supplied value as an error names it: a short string quoted, any other value by its type. */
function shown(value: Value): string {
  if (typeof value === "string") return JSON.stringify(clip(value));
  if (value === null || typeof value === "number" || typeof value === "boolean")
    return String(value);
  if (Array.isArray(value)) return "a list";
  // A node's type only when it reads as a component name; loaded data can put anything there.
  return isNode(value) && /^[A-Z][A-Za-z]{0,30}$/.test(value.type)
    ? `a ${value.type}`
    : "an object";
}

/**
 * One of `values`. Only an omitted field (undefined) is `fallback`; any
 * supplied value outside `values`, null included, is an error naming the
 * field's path and the choices.
 */
function oneOf<T extends string>(
  value: Value | undefined,
  values: readonly T[],
  fallback: T,
  where: string,
): Read<T> {
  if (value === undefined) return ok(fallback);
  if (typeof value === "string" && (values as readonly string[]).includes(value))
    return ok(value as T);
  return fail(
    `${where} must be ${values.slice(0, -1).join(", ")} or ${values[values.length - 1]}, not ${shown(value)}`,
  );
}

/** Seconds as one short span: 4s, 2m 05s, 1h 12m. Text passes through ("about 3m"). */
export function formatSpan(value: number | string | null): string {
  if (value === null) return "";
  if (typeof value === "string") return value;
  const seconds = Math.max(0, Math.round(value));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${String(seconds % 60).padStart(2, "0")}s`;
  return `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, "0")}m`;
}

/** Rows as read, each with a stable key for the list it is drawn in. */
export type Keyed<T> = T & { readonly key: string };
function keyed<T extends object>(rows: readonly T[], prefix: string): Keyed<T>[] {
  return rows.map((row, index) => Object.assign({ key: `${prefix}${index}` }, row));
}

function span(value: Value | undefined): number | string | null {
  return seconds(value) ?? text(value);
}

const plural = (n: number, one: string, many = `${one}s`) =>
  `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;

// ---------------------------------------------------------------------------
// Handoff: what was asked, what was tried, where it stopped, what is open.

export const HANDOFF_STATUS = ["done", "partial", "blocked", "in_progress"] as const;
export type HandoffStatus = (typeof HANDOFF_STATUS)[number];
export const TRY_STATUS = ["done", "partial", "failed", "skipped", "in_progress"] as const;
export type TryStatus = (typeof TRY_STATUS)[number];

export interface Handoff {
  readonly asked: string;
  readonly status: HandoffStatus;
  readonly tried: readonly {
    readonly key: string;
    readonly text: string;
    readonly status: TryStatus;
    readonly note: string | null;
  }[];
  readonly stopped: string | null;
  readonly questions: readonly { readonly key: string; readonly text: string }[];
}

export const HANDOFF_LABEL: Record<HandoffStatus, string> = {
  done: "Done",
  in_progress: "In progress",
  partial: "Partly done",
  blocked: "Blocked",
};
export const TRY_LABEL: Record<TryStatus, string> = {
  done: "Done",
  in_progress: "In progress",
  partial: "Partly",
  failed: "Failed",
  skipped: "Skipped",
};

function workStatus(value: Value | undefined) {
  if (value === "running") return "in_progress";
  return value === "passed" ? "done" : value;
}

export function readHandoff(props: Readonly<Record<string, Value>>): Read<Handoff> {
  const asked = text(props.asked);
  if (asked === null) return fail("Handoff needs `asked`: the request, in a line");
  const status = oneOf(workStatus(props.status), HANDOFF_STATUS, "done", "Handoff `status`");
  if (!status.ok) return status;
  const tried: { text: string; status: TryStatus; note: string | null }[] = [];
  for (const [index, item] of list(props.tried).entries()) {
    const line = text(item);
    if (line !== null) {
      tried.push({ text: line, status: "done", note: null });
      continue;
    }
    const row = record(item);
    const title = row === null ? null : text(row.text ?? row.title);
    if (row === null || title === null) continue;
    const mark = oneOf(
      workStatus(row.status),
      TRY_STATUS,
      "done",
      `Handoff \`tried[${index}].status\``,
    );
    if (!mark.ok) return mark;
    tried.push({ text: title, status: mark.value, note: text(row.note) });
  }
  return ok({
    asked,
    status: status.value,
    tried: keyed(tried, "t"),
    stopped: text(props.stopped),
    questions: keyed(
      list(props.questions).flatMap((item) => {
        const line = text(item);
        return line === null ? [] : [{ text: line }];
      }),
      "q",
    ),
  });
}

const TRY_MARK: Record<TryStatus, string> = {
  in_progress: "▶️",
  done: "✅",
  failed: "❌",
  partial: "🟡",
  skipped: "⏭",
};

export function handoffMarkdown(handoff: Handoff): string {
  const lines = [
    `**Handoff** · ${HANDOFF_LABEL[handoff.status]}`,
    "",
    `- **Asked:** ${handoff.asked}`,
  ];
  if (handoff.tried.length > 0) {
    lines.push("- **Tried:**");
    for (const item of handoff.tried)
      lines.push(
        `  - ${TRY_MARK[item.status]} ${item.text}${item.note === null ? "" : ` — ${item.note}`}`,
      );
  }
  if (handoff.stopped !== null) lines.push(`- **Stopped:** ${handoff.stopped}`);
  if (handoff.questions.length > 0) {
    lines.push("- **Open questions:**");
    handoff.questions.forEach((question, index) => lines.push(`  ${index + 1}. ${question.text}`));
  }
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Agents: the subagents a turn ran, nested, each with its key result.

export const AGENT_STATUS = ["done", "running", "failed", "waiting", "stopped"] as const;
export type AgentStatus = (typeof AGENT_STATUS)[number];

export interface AgentNode {
  /** Its path in the tree ("a0.1"), unique among its siblings and cousins. */
  readonly key: string;
  readonly name: string;
  readonly type: string | null;
  readonly status: AgentStatus;
  /** Who a waiting agent waits on; only `you` makes it the user's. */
  readonly on: WaitOn | null;
  readonly duration: number | string | null;
  readonly steps: number | null;
  readonly result: string | null;
  readonly children: readonly AgentNode[];
}

export const AGENT_LABEL: Record<AgentStatus, string> = {
  done: "Done",
  running: "Running",
  failed: "Failed",
  waiting: "Waiting",
  stopped: "Stopped",
};

/** How deep Agents nests; a deeper agent is an error, so no failure drops out of sight. */
export const AGENT_DEPTH = 4;

function agentStatus(value: Value | undefined) {
  if (value === "pending") return "waiting";
  if (value === "in_progress") return "running";
  return value === "passed" ? "done" : value;
}

/** An agent as read, null for an item with no name, or the first error in its subtree. */
/** `path` is the agent's place in the spec, `agents[0].children[1]`, for errors. */
function readAgent(value: Value, key: string, depth: number, path: string): Read<AgentNode | null> {
  const name = text(value);
  const row: Readonly<Record<string, Value>> | null = name === null ? record(value) : {};
  const title = name ?? (row === null ? null : text(row.name ?? row.title));
  if (row === null || title === null) return ok(null);
  const status = oneOf(agentStatus(row.status), AGENT_STATUS, "done", `Agents \`${path}.status\``);
  if (!status.ok) return status;
  // An owner the data doesn't give stays unknown: never the user by default.
  const on =
    row.on === undefined ? ok(null) : oneOf(row.on, WAIT_ON, "external", `Agents \`${path}.on\``);
  if (!on.ok) return on;
  const kids = list(row.children);
  if (kids.length > 0 && depth + 1 >= AGENT_DEPTH)
    return fail(
      `Agents nests ${AGENT_DEPTH} levels at most; fold the children of \`${path}\` (${JSON.stringify(clip(title))}) into its result`,
    );
  const children: AgentNode[] = [];
  for (const [index, child] of kids.entries()) {
    const read = readAgent(child, `${key}.${index}`, depth + 1, `${path}.children[${index}]`);
    if (!read.ok) return read;
    if (read.value !== null) children.push(read.value);
  }
  return ok({
    key,
    name: title,
    type: text(row.type),
    status: status.value,
    on: on.value,
    duration: span(row.duration),
    steps: count(row.steps),
    result: text(row.result),
    children,
  });
}

export function readAgents(value: Value | undefined): Read<readonly AgentNode[]> {
  const agents: AgentNode[] = [];
  for (const [index, item] of list(value).entries()) {
    const read = readAgent(item, `a${index}`, 0, `agents[${index}]`);
    if (!read.ok) return read;
    if (read.value !== null) agents.push(read.value);
  }
  return agents.length === 0
    ? fail("Agents needs a list: [{name, type?, status, duration?, steps?, result?, children?}]")
    : ok(agents);
}

/** Whether an agent waits on the user: the data names them (`on: "you"`), never a bare wait. */
export const waitsOnYou = (node: AgentNode): boolean =>
  node.status === "waiting" && node.on === "you";

/** Whether the agent or any agent under it waits on the user. */
export const childWaitsOnYou = (node: AgentNode): boolean =>
  waitsOnYou(node) || node.children.some(childWaitsOnYou);

/** A node's own status, raised by the worst of its children: a failed or waiting leaf shows on its parent. */
export function raisedStatus(node: AgentNode): AgentStatus {
  const all = new Set([node.status, ...node.children.map(raisedStatus)]);
  for (const status of ["waiting", "failed", "running"] as const)
    if (all.has(status)) return status;
  return node.status;
}

export function agentTally(
  agents: readonly AgentNode[],
): Record<AgentStatus, number> & { total: number; yours: number } {
  const tally = { done: 0, running: 0, failed: 0, waiting: 0, stopped: 0, total: 0, yours: 0 };
  const visit = (node: AgentNode) => {
    tally[node.status] += 1;
    tally.total += 1;
    if (waitsOnYou(node)) tally.yours += 1;
    node.children.forEach(visit);
  };
  agents.forEach(visit);
  return tally;
}

/** The header's attention facts: who is waiting on the user, other waits, failures. */
export function agentAttention(tally: ReturnType<typeof agentTally>): string[] {
  const others = tally.waiting - tally.yours;
  return [
    ...(tally.yours > 0 ? [`${tally.yours} needs you`] : []),
    ...(others > 0 ? [`${others} waiting`] : []),
    ...(tally.failed > 0 ? [`${tally.failed} failed`] : []),
  ];
}

export function agentsMarkdown(agents: readonly AgentNode[], title: string | null): string {
  const tally = agentTally(agents);
  const lines = [
    [
      `**${title ?? "Subagents"}**`,
      `${tally.total - tally.running - tally.waiting} of ${tally.total} back`,
      ...agentAttention(tally),
    ].join(" · "),
  ];
  const visit = (node: AgentNode, depth: number) => {
    const mark = waitsOnYou(node)
      ? "👉"
      : { done: "✅", running: "🔵", failed: "❌", waiting: "🟡", stopped: "⏹" }[node.status];
    const meta = [
      node.type,
      node.steps === null ? null : plural(node.steps, "step"),
      formatSpan(node.duration),
    ]
      .filter((part) => part !== null && part !== "")
      .join(", ");
    lines.push(
      `${"  ".repeat(depth)}- ${mark} **${node.name}**${meta === "" ? "" : ` (${meta})`}${node.result === null ? "" : ` — ${node.result}`}`,
    );
    node.children.forEach((child) => visit(child, depth + 1));
  };
  agents.forEach((agent) => visit(agent, 0));
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Retries: one operation's attempts, their errors, and the waits between.

export const ATTEMPT_STATUS = ["failed", "passed", "running"] as const;
export type AttemptStatus = (typeof ATTEMPT_STATUS)[number];

export interface Attempt {
  readonly status: AttemptStatus;
  readonly error: string | null;
  readonly duration: number | null;
  readonly waited: number | null;
  readonly at: string | null;
}

export interface Retries {
  readonly title: string | null;
  readonly attempts: readonly Keyed<Attempt>[];
  readonly limit: number | null;
  readonly outcome: "passed" | "failed" | "running";
}

export function readRetries(props: Readonly<Record<string, Value>>): Read<Retries> {
  const attempts: Attempt[] = [];
  for (const [index, item] of list(props.attempts).entries()) {
    const row = record(item);
    if (row === null) continue;
    const status = oneOf(
      row.status === "in_progress" ? "running" : row.status,
      ATTEMPT_STATUS,
      "failed",
      `Retries \`attempts[${index}].status\``,
    );
    if (!status.ok) return status;
    attempts.push({
      status: status.value,
      error: text(row.error),
      duration: seconds(row.duration),
      waited: seconds(row.waited),
      at: text(row.at),
    });
  }
  if (attempts.length === 0)
    return fail(
      "Retries needs attempts: [{status: failed|passed|running, error?, duration?, waited?}]",
    );
  const last = attempts[attempts.length - 1];
  return ok({
    title: text(props.title),
    attempts: keyed(attempts, "r"),
    limit: positiveInteger(props.limit),
    outcome: last.status === "passed" ? "passed" : last.status === "running" ? "running" : "failed",
  });
}

export function retriesHeadline(retries: Retries): string {
  const n = retries.attempts.length;
  const of = retries.limit === null ? "" : ` of ${retries.limit}`;
  if (retries.outcome === "passed") return n === 1 ? "Passed first try" : `Passed on try ${n}${of}`;
  if (retries.outcome === "running") return `Try ${n}${of} running`;
  return `Failed ${plural(n, "time")}${retries.limit !== null && n >= retries.limit ? ", out of tries" : ""}`;
}

export function retriesMarkdown(retries: Retries): string {
  const lines = [`**${retries.title ?? "Retries"}** · ${retriesHeadline(retries)}`];
  retries.attempts.forEach((attempt, index) => {
    const mark = attempt.status === "passed" ? "✅" : attempt.status === "running" ? "🔵" : "❌";
    const when = [attempt.at, formatSpan(attempt.duration)].filter(
      (part) => part !== null && part !== "",
    );
    lines.push(
      `- ${mark} Try ${index + 1}${attempt.waited === null ? "" : `, after waiting ${formatSpan(attempt.waited)}`}${when.map((part) => ` · ${part}`).join("")}${attempt.error === null ? "" : ` — ${attempt.error}`}`,
    );
  });
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Waiting: what is blocked, on whom, and since when — the user's items first.

export const WAIT_ON = ["you", "ci", "thread", "person", "review", "external", "timer"] as const;
export type WaitOn = (typeof WAIT_ON)[number];

export interface WaitItem {
  readonly what: string;
  readonly on: WaitOn;
  readonly who: string;
  /** When the wait began (ms); the row's clock keeps counting from it. */
  readonly since: number | null;
  /** How long it had waited when the reply was written (s), when there is no `since`. */
  readonly waited: number | null;
  readonly note: string | null;
  readonly action: Value | null;
}

export const WAIT_ICON: Record<WaitOn, string> = {
  you: "BellDot",
  ci: "Beaker",
  thread: "Workflow",
  person: "UserRound",
  review: "GitPullRequest",
  external: "Globe",
  timer: "TimeSchedule",
};

const WAIT_WHO: Record<WaitOn, string> = {
  you: "you",
  ci: "CI",
  thread: "a thread",
  person: "someone",
  review: "review",
  external: "a service",
  timer: "a timer",
};

/** One wait as read, null for an item with no `what`, or its error. */
function readWaitItem(item: Value, index: number): Read<WaitItem | null> {
  const row = record(item);
  const what = row === null ? null : text(row.what ?? row.title);
  if (row === null || what === null) return ok(null);
  const on = oneOf(row.on, WAIT_ON, "external", `Waiting \`items[${index}].on\``);
  if (!on.ok) return on;
  const action = row.action;
  if (action !== undefined && !(isNode(action) && action.type === "Button"))
    return fail(`Waiting \`items[${index}].action\` must be a Button(…), not ${shown(action)}`);
  const since = Date.parse(text(row.since) ?? "");
  return ok({
    what,
    on: on.value,
    who: text(row.who) ?? WAIT_WHO[on.value],
    since: Number.isFinite(since) ? since : null,
    waited: seconds(row.waited),
    note: text(row.note),
    action: action ?? null,
  });
}

export function readWaiting(
  value: Value | undefined,
  now: number = Date.now(),
): Read<readonly Keyed<WaitItem>[]> {
  const items: WaitItem[] = [];
  for (const [index, item] of list(value).entries()) {
    const read = readWaitItem(item, index);
    if (!read.ok) return read;
    if (read.value !== null) items.push(read.value);
  }
  if (items.length === 0)
    return fail(
      "Waiting needs a list: [{what, on: you|ci|thread|person|review|external|timer, who?, since?: ISO time | waited?: seconds, note?, action?: Button(…)}]",
    );
  // The user's own items first, then the longest wait.
  const age = (item: WaitItem) => waitedSeconds(item, now) ?? -1;
  return ok(
    keyed(items, "w").sort(
      (a, b) => Number(b.on === "you") - Number(a.on === "you") || age(b) - age(a),
    ),
  );
}

/** How long an item has waited, in seconds: from `since` to now, or as the reply gave it. */
export function waitedSeconds(item: WaitItem, now: number): number | null {
  if (item.since !== null) return Math.max(0, Math.floor((now - item.since) / 1000));
  return item.waited;
}

/** A wait, coarse: 40s, 12m, 3h 05m, 2d. */
export function waitLabel(seconds: number | null): string {
  if (seconds === null) return "";
  if (seconds < 60) return `${Math.floor(seconds)}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ${String(minutes % 60).padStart(2, "0")}m`;
  return `${Math.floor(hours / 24)}d`;
}

/** `action` gives an item's action as text (a Button's label), "" when it has none. */
export function waitingMarkdown(
  items: readonly WaitItem[],
  now: number,
  action: (value: Value) => string = () => "",
): string {
  const yours = items.filter((item) => item.on === "you").length;
  const lines = [`**Waiting on ${items.length}**${yours > 0 ? ` · ${yours} on you` : ""}`];
  for (const item of items) {
    const waited = waitLabel(waitedSeconds(item, now));
    const option = item.action === null ? "" : action(item.action).trim();
    lines.push(
      `- ${item.on === "you" ? "👉 " : ""}**${item.what}** · on ${item.who}${waited === "" ? "" : ` · ${waited}`}${item.note === null ? "" : ` — ${item.note}`}${option === "" ? "" : ` · Option: ${option}`}`,
    );
  }
  return lines.join("\n");
}
