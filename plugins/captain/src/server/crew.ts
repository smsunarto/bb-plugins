import { z } from "zod";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { CrewState } from "../contract/rpc.ts";
import type { SecretRequestRef, SudoRequestRef } from "../contract/queue.ts";
import { stripUnsafeText } from "../contract/link.ts";
import { PLAN_MAX_BYTES } from "../contract/ask-answer.ts";
import type { CommandDeps } from "./commands/deps.ts";
import { withDeadline } from "./deadline.ts";
import { Refusal, type Blocker } from "./output.ts";
import type { Captain } from "./registry.ts";
import { parseRole, roleOfPreset, type Role } from "./roles.ts";
import { NOTICE, type CrewRole, type CrewRule } from "./store.ts";
import type { CrewRow } from "./issues.ts";
import { TasksError, type TasksTask } from "./tasks-client.ts";

/** Crew thread reads: joins bb child threads with Tasks rows, plugin metadata, and role records. */

export type ListedThread = Awaited<ReturnType<BbPluginApi["sdk"]["threads"]["list"]>>[number];

export type CrewMetadata = {
  captainId: string;
  taskId: string;
  taskKey: string;
  role: Role;
  rung: number | null;
  baseBranch: string | null;
  restarts?: string;
};

export const CREW_TASK_KEY = /^[A-Z][A-Z0-9]*-\d+$/u;

const nonEmptyTrimmed = z.string().trim().min(1);
const optTrimmed = <T>(empty: T) =>
  z
    .unknown()
    .optional()
    .transform((v) => (typeof v === "string" && v.trim() !== "" ? v.trim() : empty));

const crewMetadataSchema = z.object({
  captainId: nonEmptyTrimmed.startsWith("thr_"),
  taskId: nonEmptyTrimmed,
  taskKey: nonEmptyTrimmed.regex(CREW_TASK_KEY),
  role: z.unknown().transform((v) => parseRole(v)),
  rung: z
    .unknown()
    .optional()
    .transform((v) => (typeof v === "number" && Number.isInteger(v) && v >= 1 ? v : null)),
  baseBranch: optTrimmed(null),
  restarts: optTrimmed(undefined),
});

export function parseCrewMetadata(meta: Record<string, unknown> | undefined): CrewMetadata | null {
  const parsed = crewMetadataSchema.safeParse(meta?.["crew"]);
  if (!parsed.success || parsed.data.role === null) return null;
  const { restarts, role, ...rest } = parsed.data;
  return { ...rest, role, ...(restarts === undefined ? {} : { restarts }) };
}

export function crewMetadataPayload(meta: CrewMetadata): { crew: CrewMetadata } {
  const { restarts, ...rest } = meta;
  return { crew: { ...rest, ...(restarts === undefined ? {} : { restarts }) } };
}

export type CrewThread = {
  thread: ListedThread;
  crewRole: CrewRole | null;
  meta: CrewMetadata | null;
  role: Role | null;
  rows: CrewRow[];
  commandSeenAt: number | null;
  held: boolean;
};

const PAGE = 200;
const CREW_READ_DEADLINE_MS = 10_000;

/** Every child of the Captain, live or archived, in pages, each page with a deadline. */
export async function listChildren(
  bb: Pick<BbPluginApi, "sdk">,
  captainId: string,
  archived: boolean,
  signal?: AbortSignal,
): Promise<ListedThread[]> {
  const threads: ListedThread[] = [];
  for (let offset = 0; ; offset += PAGE) {
    signal?.throwIfAborted();
    const page = await withDeadline(
      (sig) =>
        bb.sdk.threads.list({
          parentThreadId: captainId,
          archived,
          includeHidden: true,
          limit: PAGE,
          offset,
          signal: sig,
        }),
      CREW_READ_DEADLINE_MS,
      signal,
    );
    threads.push(...page);
    if (page.length < PAGE) return threads;
  }
}

/** Batch-read Captain's `pluginMetadata.crew` for `threadIds`, ignoring threads stamped for another Captain. */
export async function listCrewMetadata(
  bb: Pick<BbPluginApi, "sdk">,
  captainId: string,
  threadIds: readonly string[],
  signal?: AbortSignal,
): Promise<Map<string, CrewMetadata>> {
  const byThread = new Map<string, CrewMetadata>();
  for (let start = 0; start < threadIds.length; start += PAGE) {
    signal?.throwIfAborted();
    const slice = threadIds.slice(start, start + PAGE);
    const { threads } = await withDeadline(
      (sig) =>
        bb.sdk.threads.experimental_listPluginMetadata({
          threadIds: slice,
          signal: sig,
        }),
      CREW_READ_DEADLINE_MS,
      signal,
    );
    for (const row of threads) {
      const parsed = parseCrewMetadata(row.metadata);
      if (parsed !== null && parsed.captainId === captainId) byThread.set(row.threadId, parsed);
    }
  }
  return byThread;
}

/** Whether a fallback row holds its thread as failed: opened from an agy quota turn, not released. */
function isHeld(fallback: { heldSeq: number | null; holdReleased: boolean } | null): boolean {
  return fallback !== null && fallback.heldSeq !== null && !fallback.holdReleased;
}

/** Join threads with their task rows, Captain metadata, and role. Threads on no task keep empty `rows`. */
export function joinCrew(
  deps: Pick<CommandDeps, "store">,
  threads: readonly ListedThread[],
  rows: readonly CrewRow[],
  metaByThread: ReadonlyMap<string, CrewMetadata> = new Map(),
): CrewThread[] {
  const byThread = new Map<string, CrewRow[]>();
  for (const row of rows) {
    const list = byThread.get(row.threadId) ?? [];
    list.push(row);
    byThread.set(row.threadId, list);
  }
  return threads.map((thread) => {
    const own = (byThread.get(thread.id) ?? []).sort((a, b) =>
      b.attachedAt.localeCompare(a.attachedAt),
    );
    const crewRole = deps.store.crewRole(thread.id);
    const meta = metaByThread.get(thread.id) ?? null;
    const preset = own[0]?.presetName;
    const due = crewRole?.reportDueSince ?? null;
    const fallbackRole = deps.store.hasCrewRow(thread.id)
      ? null
      : (meta?.role ?? (preset === undefined ? null : roleOfPreset(preset)));
    return {
      thread,
      crewRole,
      meta,
      role: crewRole?.role ?? fallbackRole,
      rows: own,
      commandSeenAt: due === null ? null : deps.store.noticeSeenAt(NOTICE.command(thread.id, due)),
      held: isHeld(deps.store.fallback(thread.id)),
    };
  });
}

/** The Captain's live crew: one `threads.list` walk, plus the crew rows and metadata in parallel. */
export async function readCrew(
  deps: Pick<CommandDeps, "bb" | "store" | "issues">,
  captainId: string,
  signal?: AbortSignal,
): Promise<CrewThread[]> {
  const threads = await listChildren(deps.bb, captainId, false, signal);
  const ids = threads.map((thread) => thread.id);
  const [rows, metaByThread] = await Promise.all([
    deps.issues.read(ids, undefined, signal),
    listCrewMetadata(deps.bb, captainId, ids, signal),
  ]);
  return joinCrew(deps, threads, rows, metaByThread);
}

/** Live statuses of a thread still at work on its task, as Tasks names them. */
export const LIVE_STATUSES: ReadonlySet<string> = new Set(["starting", "working", "idle"]);

/**
 * Live crew threads on a task, optionally with one role, latest attached
 * first. A thread a fallback holds is not live; `includeErrored` takes it
 * back as resumable, as it does an errored thread.
 */
export function crewOnTask(
  crew: readonly CrewThread[],
  taskKey: string,
  role?: Role,
  { includeErrored = false }: { includeErrored?: boolean } = {},
): (CrewThread & { row: CrewRow })[] {
  return crew
    .flatMap((member) => {
      const row = member.rows.find((entry) => entry.task.key === taskKey);
      if (row === undefined) return [];
      const resumable =
        includeErrored &&
        ((row.liveStatus === "failed" && member.thread.status === "error") || member.held);
      return (LIVE_STATUSES.has(row.liveStatus) && !member.held) || resumable
        ? [{ ...member, row }]
        : [];
    })
    .filter((member) => role === undefined || member.role === role)
    .sort((a, b) => b.row.attachedAt.localeCompare(a.row.attachedAt));
}

export const TASKS_FIX = "bb plugin list; enable it with bb plugin enable scott-tasks";

/** A Tasks failure as a blocker, for commands that refuse rather than half-act. */
export function tasksBlocker(error: TasksError): Blocker {
  return { reason: error.message, fix: TASKS_FIX };
}

/** Run a Tasks read; a Tasks failure becomes a whole-command refusal. */
export async function tasksOrRefuse<T>(read: () => Promise<T>): Promise<T> {
  try {
    return await read();
  } catch (error) {
    if (error instanceof TasksError) throw new Refusal([tasksBlocker(error)]);
    throw error;
  }
}

/** A task key's project prefix: keys are `<PREFIX>-<number>` and prefixes hold no dash. */
export function taskPrefix(key: string): string {
  return key.slice(0, key.lastIndexOf("-"));
}

/** A text's first non-blank line, trimmed; empty when it has none. */
export const firstLine = (text: string): string =>
  text
    .split("\n")
    .map((line) => line.trim())
    .find((line) => line !== "") ?? "";

/** Record that the Captain dispatched crew on a task; a task may have several owners. */
export function recordDispatched(
  deps: Pick<CommandDeps, "store" | "now">,
  captain: Pick<Captain, "threadId">,
  task: Pick<TasksTask, "id" | "key">,
): void {
  deps.store.recordTaskOwner({
    captainId: captain.threadId,
    taskId: task.id,
    taskKey: task.key,
    source: "dispatched",
    at: deps.now(),
  });
}

/** Record the Captain as owner of a crew thread's tasks when a crew role row is written outside dispatch. */
export function recordCrewTasks(
  deps: Pick<CommandDeps, "store" | "now">,
  captainId: string,
  rows: readonly { task: Pick<TasksTask, "id" | "key"> }[],
): void {
  for (const row of rows) recordDispatched(deps, { threadId: captainId }, row.task);
}

/**
 * Resolve a task key the Captain may act on: it exists and lives in one of the
 * Captain's repos' Tasks projects. Keys are case-insensitive.
 */
export async function resolveTask(
  deps: Pick<CommandDeps, "tasks">,
  captain: Captain,
  address: string,
): Promise<{ task: TasksTask } | { blocker: Blocker }> {
  const key = address.trim().toUpperCase();
  const task = await deps.tasks.getTaskByKey(key);
  if (task === null) {
    return { blocker: { reason: `no task ${key}`, fix: "bb tasks list" } };
  }
  const keys = captain.repos.map((repo) => repo.tasksProjectKey);
  if (!keys.includes(taskPrefix(task.key))) {
    return {
      blocker: {
        reason: `${task.key} is not in this Captain's repos (${keys.join(", ")})`,
        fix: `bb captain repo add <project> --tasks ${taskPrefix(task.key)}`,
      },
    };
  }
  return { task };
}

export async function steer(
  bb: Pick<BbPluginApi, "sdk">,
  threadId: string,
  text: string,
  senderThreadId: string | null,
): Promise<void> {
  await bb.sdk.threads.send({
    threadId,
    input: [{ type: "text", text, mentions: [] }],
    mode: "steer-if-active",
    ...(senderThreadId === null ? {} : { senderThreadId }),
  });
}

export function ruleLine(text: string): string {
  return `- ${text.replace(/\n/gu, "\n  ")}`;
}

export async function steerCrew(
  deps: Pick<CommandDeps, "bb" | "store" | "files">,
  captain: Pick<Captain, "threadId" | "name">,
  threadId: string,
  body: string,
  told?: CrewRule,
): Promise<number> {
  const unseen = deps.store
    .unseenRules(captain.threadId, threadId)
    .filter((rule) => rule.id !== told?.id);
  const text =
    unseen.length === 0
      ? body
      : `${deps.files.read("rules-unseen", {
          captain: JSON.stringify(captain.name),
          rules: unseen.map((rule) => ruleLine(rule.text)).join("\n"),
        })}\n\n---\n\n${body}`;
  await steer(deps.bb, threadId, text, captain.threadId);
  deps.store.markRulesSeen(threadId, Math.max(told?.id ?? 0, ...unseen.map((rule) => rule.id)));
  return unseen.length;
}

export function isActive(status: string): boolean {
  return (
    status === "active" || status === "starting" || status === "pending" || status === "stopping"
  );
}

export function crewThreadState(thread: {
  status: string;
  hasPendingInteraction: boolean;
}): CrewState {
  if (thread.status === "error") return "errored";
  if (thread.hasPendingInteraction) return "needs-input";
  return isActive(thread.status) ? "working" : "idle";
}

type Interaction = Awaited<
  ReturnType<BbPluginApi["sdk"]["threads"]["interactions"]["list"]>
>[number];

export type Pending = {
  id: string;
  kind: string;
  note: string;
  createdAt: number;
  secret?: SecretRequestRef;
  sudo?: SudoRequestRef;
  plan?: string;
};

const SECRET_PLUGINS: ReadonlySet<string> = new Set(["scott-secrets", "secrets"]);
const SECRET_RENDERER = "secret-request";
const SUDO_RENDERER = "sudo-request";
const SUDO_COMMAND_MAX = 400;
const SUDO_HOST_MAX = 200;
const VARIABLE_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/u;
const SECRET_NAMES_MAX = 20;
const SECRET_PURPOSE_MAX = 300;
const SECRET_PATH_MAX = 4_000;

export function secretRequestOf(interaction: unknown): SecretRequestRef | null {
  const data = secretsFormData(interaction, SECRET_RENDERER) as {
    fields?: unknown;
    purpose?: unknown;
    destination?: { path?: unknown } | null;
  } | null;
  if (data === null) return null;
  const fields = Array.isArray(data.fields) ? (data.fields as unknown[]) : [];
  const names = fields
    .map((field) => (field as { name?: unknown } | null)?.name)
    .filter((name): name is string => typeof name === "string" && VARIABLE_NAME.test(name))
    .slice(0, SECRET_NAMES_MAX);
  if (names.length === 0) return null;
  const path = data.destination?.path;
  return {
    names,
    count: fields.length,
    purpose: oneLine(data.purpose, SECRET_PURPOSE_MAX),
    ...(typeof path === "string" && path !== "" && path.length <= SECRET_PATH_MAX ? { path } : {}),
  };
}

export function sudoRequestOf(interaction: unknown): SudoRequestRef | null {
  const data = secretsFormData(interaction, SUDO_RENDERER) as {
    argv?: unknown;
    host?: unknown;
    purpose?: unknown;
  } | null;
  if (data === null || !Array.isArray(data.argv)) return null;
  const command = oneLine(
    (data.argv as unknown[]).filter((arg): arg is string => typeof arg === "string").join(" "),
    SUDO_COMMAND_MAX,
  );
  if (command === null) return null;
  return {
    command,
    host: oneLine(data.host, SUDO_HOST_MAX),
    purpose: oneLine(data.purpose, SECRET_PURPOSE_MAX),
  };
}

export function planReviewOf(interaction: unknown): string | null {
  const { payload } = interaction as {
    payload?: { kind?: unknown; subject?: { kind?: unknown; plan?: unknown } };
  };
  if (payload?.kind !== "approval" || payload.subject?.kind !== "plan") return null;
  const plan = typeof payload.subject.plan === "string" ? payload.subject.plan : "";
  if (plan.trim() === "") return null;
  if (Buffer.byteLength(plan) <= PLAN_MAX_BYTES) return plan;
  const cut = Buffer.from(plan).subarray(0, PLAN_MAX_BYTES).toString("utf8");
  const atLine = cut.lastIndexOf("\n");
  return `${(atLine > 0 ? cut.slice(0, atLine) : cut).replace(/\uFFFD$/u, "")}\n\n*The rest of the plan is in the thread's form.*`;
}

function secretsFormData(interaction: unknown, rendererId: string): unknown {
  const { origin, payload } = interaction as {
    origin?: { kind?: unknown; pluginId?: unknown; rendererId?: unknown };
    payload?: { data?: unknown };
  };
  if (
    origin?.kind !== "plugin" ||
    typeof origin.pluginId !== "string" ||
    !SECRET_PLUGINS.has(origin.pluginId) ||
    origin.rendererId !== rendererId
  ) {
    return null;
  }
  return payload?.data ?? {};
}

function oneLine(value: unknown, max: number): string | null {
  if (typeof value !== "string") return null;
  const line = stripUnsafeText(value, " ").replace(/\s+/gu, " ").trim();
  return line === "" ? null : line.slice(0, max);
}

export const INTERACTIONS_READ_MS = 4_000;

function toPending(interaction: Interaction): Pending {
  const secret = secretRequestOf(interaction);
  const sudo = sudoRequestOf(interaction);
  const plan = planReviewOf(interaction);
  return {
    id: interaction.id,
    kind: (interaction.payload as { kind: string }).kind,
    note: describeInteraction(interaction),
    createdAt: interaction.createdAt,
    ...(secret === null ? {} : { secret }),
    ...(sudo === null ? {} : { sudo }),
    ...(plan === null ? {} : { plan }),
  };
}

export async function readInteractions(
  deps: Pick<CommandDeps, "bb" | "now">,
  threadIds: readonly string[],
  signal?: AbortSignal,
): Promise<Map<string, Pending[]>> {
  const entries = await Promise.all(
    threadIds.map(async (threadId): Promise<[string, Pending[]]> => {
      try {
        const list = await withDeadline(
          (sig) => deps.bb.sdk.threads.interactions.list({ threadId, signal: sig }),
          INTERACTIONS_READ_MS,
          signal,
        );
        return [threadId, list.filter((i) => i.status === "pending").map(toPending)];
      } catch (error) {
        return [
          threadId,
          [
            {
              id: threadId,
              kind: "unknown",
              note: `interactions unreadable: ${(error as Error).message}`,
              createdAt: deps.now(),
            },
          ],
        ];
      }
    }),
  );
  return new Map(entries);
}

/** One short line for a pending interaction, such as `approval: command` or a form's title. */
export function describeInteraction(interaction: Interaction): string {
  const payload = interaction.payload as {
    kind: string;
    title?: unknown;
    subject?: { kind?: unknown };
  };
  if (payload.kind === "approval" && typeof payload.subject?.kind === "string") {
    return `approval: ${payload.subject.kind.replace(/_/gu, " ")}`;
  }
  if (typeof payload.title === "string" && payload.title.trim() !== "") return payload.title.trim();
  return payload.kind.replace(/_/gu, " ");
}
