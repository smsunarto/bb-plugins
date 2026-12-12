import { foldClaimedSecrets, type SecretStepState } from "../contract/steps.ts";
import { secretStepStates } from "./secret-steps.ts";
import {
  orderQueue,
  type AskItem,
  type BlockedItem,
  type BrowserSessionRef,
  type HealthItem,
  type TaskSession,
} from "../contract/queue.ts";
import {
  asksTag,
  crewTag,
  type CrewRoster,
  type CrewRosterMember,
  type CrewState,
} from "../contract/rpc.ts";
import { answerLine } from "../contract/ask-answer.ts";
import { toShipPreview } from "../contract/ship.ts";
import { SNOOZE_DEFAULT_MS, snoozeProblem } from "../contract/snooze.ts";
import { ANSWER_MAX_ATTEMPTS } from "./asks.ts";
import type { CommandDeps } from "./commands/deps.ts";
import {
  crewThreadState,
  isActive,
  joinCrew,
  listChildren,
  readInteractions,
  type CrewThread,
  type ListedThread,
  type Pending,
} from "./crew.ts";
import { openSessionsOf, type ThreadSessions } from "./links.ts";
import { ROLE_SPECS } from "./roles.ts";
import { parseStoredShipSummary } from "./ship-data.ts";
import { crewState } from "./status.ts";
import { actionFields } from "./store/action.ts";
import { NOTICE, visibleMessageSeq, type Ask, type Defer } from "./store.ts";
import type { CrewRow } from "./issues.ts";
import { TasksError } from "./tasks-client.ts";
import { Refusal } from "./output.ts";

/** Needs-you banner reads and writes (`crewState` for crew, delivery attempts for answers). */

export type QueueDeps = Pick<CommandDeps, "bb" | "store" | "notes" | "registry" | "issues" | "now">;
export const READ_DEADLINE_MS = 8_000;

export type CrewSnapshot = {
  threads: Promise<ListedThread[]>;
  rows: Promise<CrewRow[]>;
  rowsError: Promise<string | null>;
};

export function readCrewSnapshot(
  deps: Pick<QueueDeps, "bb" | "issues">,
  captainId: string,
): CrewSnapshot {
  const threads = listChildren(deps.bb, captainId, false, AbortSignal.timeout(READ_DEADLINE_MS));
  const read = threads.then((listed) =>
    listed.length === 0
      ? { rows: [] as CrewRow[], error: null }
      : deps.issues.read(listed.map((thread) => thread.id)).then(
          (rows) => ({ rows, error: null }),
          (error: unknown) => {
            if (!(error instanceof TasksError)) throw error;
            deps.bb.log.warn(`crew read without Tasks: ${error.message}`);
            return { rows: [] as CrewRow[], error: error.message };
          },
        ),
  );
  const rows = read.then((result) => result.rows);
  const rowsError = read.then((result) => result.error);
  rows.catch(() => undefined);
  rowsError.catch(() => undefined);
  return { threads, rows, rowsError };
}

export function createCrewReads(deps: Pick<QueueDeps, "bb" | "issues">) {
  const inFlight = new Map<string, CrewSnapshot>();
  return {
    read(captainId: string): CrewSnapshot {
      const running = inFlight.get(captainId);
      if (running !== undefined) return running;
      const read = readCrewSnapshot(deps, captainId);
      inFlight.set(captainId, read);
      const settle = () => {
        if (inFlight.get(captainId) === read) inFlight.delete(captainId);
      };
      read.rows.then(settle, settle);
      return read;
    },
    changed(captainId: string, keep?: CrewSnapshot): void {
      if (inFlight.get(captainId) !== keep) inFlight.delete(captainId);
    },
  };
}

export type CrewReads = ReturnType<typeof createCrewReads>;
const ms = (iso: string | undefined | null): number => (iso ? Date.parse(iso) : 0);

function healthItem(
  deps: Pick<QueueDeps, "store">,
  key: string,
  fields: Omit<HealthItem, "kind" | "key" | "snoozedUntil" | "skipOrder">,
): HealthItem {
  return { kind: "health", key, ...fields, ...deps.store.noticeDefer(key) };
}

export function askItems(
  deps: Pick<QueueDeps, "store">,
  captainId: string,
): (AskItem | HealthItem)[] {
  const captainProjectId = deps.store.captain(captainId)?.homeProjectId ?? null;
  return deps.store.pendingAsksOf(captainId).flatMap((ask): (AskItem | HealthItem)[] => {
    if (ask.answer !== null && ask.deliveryAttempts >= ANSWER_MAX_ATTEMPTS) {
      const health = healthItem(deps, NOTICE.answerHealth(ask.id), {
        title: "Answer not delivered",
        detail: `${ask.text} · ${answerLine(ask.answer).text} · ${ask.deliveryAttempts} sends failed`,
        task: ask.taskKey,
        since: ask.answeredAt,
        action: { kind: "retry-answer", askId: ask.id },
      });
      return deps.store.noticeDismissed(health.key) ? [] : [health];
    }
    return ask.dismissedAt === null ? [askItem(ask, captainProjectId)] : [];
  });
}

function askItem(ask: Ask, captainProjectId: string | null): AskItem {
  const shipSummary = ask.kind === "ship" ? parseStoredShipSummary(ask.shipData, ask.head) : null;
  const ship = shipSummary === null ? null : toShipPreview(shipSummary);
  const messageSeq = visibleMessageSeq(ask.messageSeq);
  return {
    kind: "ask",
    key: `ask:${ask.id}`,
    id: ask.id,
    askKind: ask.kind,
    text: ask.text,
    detail: ask.detail,
    options: ask.options,
    ...(ask.optionDetails.some((detail) => detail !== null)
      ? { optionDetails: ask.optionDetails }
      : {}),
    task: ask.taskKey,
    since: ask.askedAt,
    answer: ask.answer,
    ...(ask.feedback === null ? {} : { feedback: ask.feedback }),
    ...(ask.head === null ? {} : { head: ask.head }),
    ...(ask.verdict === null ? {} : { verdict: ask.verdict }),
    ...(ask.shipPath === null ? {} : { shipPath: ask.shipPath }),
    ...(ship === null ? {} : { ship }),
    ...(messageSeq === null ? {} : { messageSeq }),
    ...(captainProjectId === null || captainProjectId === "" ? {} : { captainProjectId }),
    ...actionFields(ask),
    ...(ask.steps === null ? {} : { steps: ask.steps }),
    ...(ask.stepProgress === null ? {} : { stepProgress: ask.stepProgress }),
    snoozedUntil: ask.snoozedUntil,
    skipOrder: ask.skipOrder,
  };
}

export async function crewItems(
  deps: QueueDeps,
  captainId: string,
  readCrew: (captainId: string) => CrewSnapshot = (id) => readCrewSnapshot(deps, id),
): Promise<(BlockedItem | HealthItem)[]> {
  return (await crewRead(deps, captainId, readCrew, { sessions: false })).items;
}

function collectMemberItems(
  deps: QueueDeps,
  member: CrewThread,
  now: number,
  interactions: ReadonlyMap<string, Pending[]>,
  sessions: ReadonlyMap<string, ThreadSessions>,
  needing: ReadonlyMap<string, SessionNeed>,
  items: (BlockedItem | HealthItem)[],
  taskSessions: TaskSession[],
): void {
  const state = crewState(member, now);
  const task = member.rows[0]?.task.key ?? null;
  const held = sessions.get(member.thread.id);
  if (state === "blocked") {
    const role = member.role === null ? null : ROLE_SPECS[member.role].label;
    const pending = interactions.get(member.thread.id) ?? [];
    items.push(
      ...blockedItems(deps, member.thread.id, { task, role, browser: held?.best ?? null }, pending),
    );
  }
  const need = task === null ? undefined : needing.get(task);
  if (task !== null && held !== undefined && need !== undefined) {
    const replaces = need.stored
      .filter((ref) => ref.threadId === member.thread.id && !held.open.has(ref.sessionId))
      .map((ref) => ref.sessionId);
    if (need.bare || replaces.length > 0) {
      taskSessions.push({
        task,
        browser: held.best,
        ...(replaces.length === 0 ? {} : { replaces }),
      });
    }
  }
  const comment = member.rows[0]?.lastNotifyingComment;
  if (state === "undeliverable" && comment) {
    items.push(
      healthItem(deps, NOTICE.reportHealth(comment.id), {
        title: `Report not delivered${task === null ? "" : `: ${task}`}`,
        detail: comment.delivery.reason ?? null,
        task,
        since: ms(comment.createdAt),
        action: { kind: "open-thread", threadId: member.thread.id },
      }),
    );
  }
}

export async function crewRead(
  deps: QueueDeps,
  captainId: string,
  readCrew: (captainId: string) => CrewSnapshot = (id) => readCrewSnapshot(deps, id),
  options: { sessions: boolean } = { sessions: true },
): Promise<{
  items: (BlockedItem | HealthItem)[];
  sessions: TaskSession[];
  secretSteps: SecretStepState[];
}> {
  const signal = AbortSignal.timeout(READ_DEADLINE_MS);
  const crew = readCrew(captainId);
  const [threads, own] = await Promise.all([
    crew.threads,
    deps.bb.sdk.threads.get({ threadId: captainId, signal }).catch(() => null),
  ]);
  const [rows, interactions] = await Promise.all([
    crew.rows,
    readInteractions(deps, waitingThreads(deps, captainId, own, threads), signal),
  ]);
  const now = deps.now();
  const members = joinCrew(deps, threads, rows);
  const { needing, sessions } = options.sessions
    ? await collectTaskSessions(deps, captainId, members, now, signal)
    : { needing: new Map<string, SessionNeed>(), sessions: new Map<string, ThreadSessions>() };
  const items: (BlockedItem | HealthItem)[] = [];
  const taskSessions: TaskSession[] = [];
  if (own?.status === "error") {
    items.push(
      healthItem(deps, NOTICE.captainHealth(captainId, own.updatedAt), {
        title: "Captain thread errored",
        detail: null,
        task: null,
        since: own.updatedAt,
        action: { kind: "retry-thread", threadId: captainId },
      }),
    );
  }
  const ownPending = interactions.get(captainId) ?? [];
  const ownForms = ownPending.filter((e) => e.secret !== undefined || e.sudo !== undefined);
  items.push(
    ...blockedItems(deps, captainId, { task: null, role: "Captain" }, ownForms, ownPending),
  );
  for (const member of members) {
    collectMemberItems(deps, member, now, interactions, sessions, needing, items, taskSessions);
  }
  const secretSteps = await secretStepStates(deps, captainId, items, signal);
  const shown = items.filter((item) => !deps.store.noticeDismissed(item.key));
  return { items: shown, sessions: taskSessions, secretSteps };
}

type SessionNeed = { bare: boolean; stored: BrowserSessionRef[] };

async function collectTaskSessions(
  deps: QueueDeps,
  captainId: string,
  members: readonly CrewThread[],
  now: number,
  signal: AbortSignal,
) {
  const needing = new Map<string, SessionNeed>();
  const add = (task: string | null | undefined, browser: BrowserSessionRef | null) => {
    if (!task) return;
    const need = needing.get(task) ?? { bare: false, stored: [] };
    if (browser === null) need.bare = true;
    else need.stored.push(browser);
    needing.set(task, need);
  };
  for (const ask of deps.store.pendingAsksOf(captainId)) {
    if (ask.answer === null && ask.kind === "access" && ask.steps === null) {
      add(ask.taskKey, ask.browser);
    }
  }
  for (const note of deps.notes.onBannerOf(captainId, now)) {
    if (note.kind === "blocker") add(note.taskKey, note.browser);
  }
  const threadIds = members
    .filter((member) => {
      const task = member.rows[0]?.task.key ?? null;
      return crewState(member, now) === "blocked" || (task !== null && needing.has(task));
    })
    .map((member) => member.thread.id);
  return { needing, sessions: await openSessionsOf(deps.bb, threadIds, now, signal) };
}

function waitingThreads(
  deps: Pick<QueueDeps, "store">,
  captainId: string,
  own: { status: string } | null,
  threads: readonly ListedThread[],
): string[] {
  const ids = threads.filter((thread) => thread.hasPendingInteraction).map((thread) => thread.id);
  const waits = own !== null && (isActive(own.status) || deps.store.hasOpenSecretStep(captainId));
  return waits ? [...ids, captainId] : ids;
}

function blockedItems(
  deps: Pick<QueueDeps, "store">,
  threadId: string,
  about: { task: string | null; role: string | null; browser?: BrowserSessionRef | null },
  pending: readonly Pending[],
  all: readonly Pending[] = pending,
): BlockedItem[] {
  return pending.map((entry) => {
    const key = NOTICE.blocked(entry.id);
    const item: BlockedItem = {
      kind: "blocked",
      key,
      threadId,
      title: entry.note,
      interactionKind: entry.kind,
      task: about.task,
      role: about.role,
      since: entry.createdAt,
      formIndex: all.indexOf(entry),
      ...deps.store.noticeDefer(key),
    };
    if (entry.secret !== undefined) item.secret = entry.secret;
    if (entry.sudo !== undefined) item.sudo = entry.sudo;
    if (entry.plan !== undefined) item.plan = entry.plan;
    if (about.browser != null) item.browser = about.browser;
    return item;
  });
}

const ROSTER_STATE_RANK: Readonly<Record<CrewState, number>> = {
  "needs-input": 0,
  errored: 1,
  working: 2,
  idle: 3,
};

export async function crewRoster(
  deps: Pick<QueueDeps, "bb" | "store" | "registry" | "issues">,
  captainId: string,
  readCrew: (captainId: string) => CrewSnapshot = (id) => readCrewSnapshot(deps, id),
): Promise<CrewRoster> {
  const captain = deps.registry.get(captainId);
  if (captain === null) throw new Error(`${captainId} is not a live Captain`);
  const snapshot = readCrew(captainId);
  const [threads, rows] = await Promise.all([snapshot.threads, snapshot.rows]);
  const members: CrewRosterMember[] = joinCrew(deps, threads, rows)
    .map((member): CrewRosterMember => {
      const task = member.rows[0]?.task ?? null;
      const rawTitle = member.thread.title?.trim() ?? "";
      return {
        threadId: member.thread.id,
        title: rawTitle !== "" ? rawTitle : (task?.title ?? member.thread.id),
        role: member.role === null ? null : ROLE_SPECS[member.role].label,
        task: task?.key ?? null,
        taskTitle: task?.title ?? null,
        state: crewThreadState(member.thread),
        updatedAt: member.thread.updatedAt,
      };
    })
    .sort(
      (a, b) =>
        ROSTER_STATE_RANK[a.state] - ROSTER_STATE_RANK[b.state] ||
        b.updatedAt - a.updatedAt ||
        a.threadId.localeCompare(b.threadId),
    );
  return {
    captain: {
      threadId: captain.threadId,
      name: captain.name,
      icon: deps.store.captainIcon(captain.threadId),
    },
    members,
  };
}

export async function needsYouCount(deps: QueueDeps, captainId: string): Promise<number> {
  if (deps.registry.get(captainId) === null) return 0;
  const asks = askItems(deps, captainId);
  const crew = await crewItems(deps, captainId).catch((error: unknown) => {
    deps.bb.log.warn(`needs-you count for ${captainId} without crew: ${(error as Error).message}`);
    return [];
  });
  const now = deps.now();
  return (
    orderQueue(foldClaimedSecrets([...asks, ...crew], now), now).length +
    deps.notes.openBlockerCount(captainId)
  );
}

export function deferItem(
  deps: Pick<QueueDeps, "bb" | "store" | "now">,
  captainId: string,
  key: string,
  action: "later" | "skip",
  until?: number | null,
): { snoozedUntil: number | null; skipOrder: number | null } {
  const now = deps.now();
  if (action === "skip" && until !== undefined) throw new Error("skip takes no until");
  if (typeof until === "number") {
    const problem = snoozeProblem(until, now);
    if (problem !== null) throw new Error(`can't snooze ${key}: ${problem}`);
  }
  const patch: Partial<Defer> =
    action === "skip"
      ? { skipOrder: now }
      : { snoozedUntil: until === undefined ? now + SNOOZE_DEFAULT_MS : until };
  if (key.startsWith("ask:")) {
    const ask = deps.store.ask(key.slice("ask:".length));
    if (ask === null || ask.captainId !== captainId)
      throw new Error(`no ask ${key} on ${captainId}`);
    deps.store.deferAsk(ask.id, patch);
    deps.bb.rpc.experimental_invalidate([asksTag(captainId)]);
    const after = deps.store.ask(ask.id);
    return { snoozedUntil: after?.snoozedUntil ?? null, skipOrder: after?.skipOrder ?? null };
  }
  deps.store.deferNotice(key, now, patch);
  deps.bb.rpc.experimental_invalidate([rowTag(captainId, key)]);
  return deps.store.noticeDefer(key);
}

export async function dismissRow(
  deps: QueueDeps,
  captainId: string,
  key: string,
  threadId: string | undefined,
): Promise<void> {
  const problem = await rowProblem(deps, captainId, key, threadId);
  if (problem !== null) throw new Refusal([{ reason: problem, fix: "reload the banner" }]);
  deps.store.dismissNotice(key, deps.now());
  deps.bb.rpc.experimental_invalidate([rowTag(captainId, key)]);
}

async function rowProblem(
  deps: QueueDeps,
  captainId: string,
  key: string,
  threadId: string | undefined,
): Promise<string | null> {
  const notOurs = `${key} is not on this Captain's banner`;
  if (key.startsWith("health:answer:")) {
    const ask = deps.store.ask(key.slice("health:answer:".length));
    const showing =
      ask?.captainId === captainId &&
      ask.answer !== null &&
      ask.answerDeliveredAt === null &&
      ask.deliveryAttempts >= ANSWER_MAX_ATTEMPTS;
    return showing ? null : notOurs;
  }
  if (key.startsWith("health:report:")) {
    const commentId = key.slice("health:report:".length);
    const report = deps.store.reportsByComment([commentId]).get(commentId);
    return report !== undefined && (await isCrewOf(deps, captainId, report.threadId))
      ? null
      : notOurs;
  }
  if (key.startsWith("health:")) return key.startsWith(`health:${captainId}:`) ? null : notOurs;
  if (threadId === undefined || !(await isCrewOf(deps, captainId, threadId))) return notOurs;
  const pending = await readInteractions(deps, [threadId], AbortSignal.timeout(READ_DEADLINE_MS));
  const id = key.slice("blocked:".length);
  return (pending.get(threadId) ?? []).some((entry) => entry.id === id)
    ? null
    : `${key} is no longer pending`;
}

async function isCrewOf(deps: QueueDeps, captainId: string, threadId: string): Promise<boolean> {
  if (threadId === captainId) return true;
  const thread = await deps.bb.sdk.threads
    .get({ threadId, signal: AbortSignal.timeout(READ_DEADLINE_MS) })
    .catch(() => null);
  return thread?.parentThreadId === captainId;
}

const rowTag = (captainId: string, key: string) =>
  key.startsWith("health:answer:") ? asksTag(captainId) : crewTag(captainId);
