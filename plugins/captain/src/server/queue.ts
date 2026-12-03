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
  sinceTag,
  type ChangeRef,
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
import { ROLE_SPECS, SHIP_READY_REVIEWS } from "./roles.ts";
import { parseStoredShipSummary } from "./ship-data.ts";
import { crewState } from "./status.ts";
import { actionFields } from "./store/action.ts";
import { NOTICE, visibleMessageSeq, type Ask, type Defer } from "./store.ts";
import type { CrewRow } from "./issues.ts";
import { TrackerError } from "./tracker.ts";
import { Refusal } from "./output.ts";

/**
 * The Needs you banner's reads and writes. What counts as needing the user is
 * decided where `status` decides it: `crewState` for crew, the delivery
 * attempts for answers. Order is the app's, in `contract/queue.ts`.
 */

export type QueueDeps = Pick<CommandDeps, "bb" | "store" | "notes" | "registry" | "issues" | "now">;

/** bb's own reads for the banner; a hung read must not hold the card. */
export const READ_DEADLINE_MS = 8_000;

/**
 * A Captain's unarchived crew, and their Tasks rows once the crew is listed.
 * Two promises, so a caller that needs only the threads, such as the banner's
 * interaction read, starts as soon as they are listed rather than waiting for
 * Tasks.
 */
export type CrewSnapshot = {
  threads: Promise<ListedThread[]>;
  rows: Promise<CrewRow[]>;
  /** Why the rows are empty when Tasks failed them, else null; it settles with `rows`. */
  rowsError: Promise<string | null>;
};

/**
 * List the Captain's crew under bb's read deadline, then join their Tasks
 * rows. Tasks only names the rows' tasks, so a Tasks failure keeps every
 * thread with no rows.
 */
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
            if (!(error instanceof TrackerError)) throw error;
            deps.bb.log.warn(`crew read without Tasks: ${error.message}`);
            return { rows: [] as CrewRow[], error: error.message };
          },
        ),
  );
  const rows = read.then((result) => result.rows);
  const rowsError = read.then((result) => result.error);
  // A caller that stops at a failed listing never awaits the rows; the failure is its.
  rows.catch(() => undefined);
  rowsError.catch(() => undefined);
  return { threads, rows, rowsError };
}

/**
 * One crew read for every RPC that needs it: the banner's `crew` and the
 * Overview's `tasks` carry the same tag, so one change refreshes both
 * at once. A read in flight is shared by the calls that arrive while it runs;
 * once both its parts settle, the next call reads afresh. `changed` drops a
 * read in flight, so a call after a change never gets the read from before it.
 * The Tasks poll can keep its own recovery probe shareable through an invalidation.
 */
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
      // The rows settle after the threads, and fail when the listing does.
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

/** Open asks, and answered ones until the Captain has them: from `data.db` alone. */
export function askItems(
  deps: Pick<QueueDeps, "store">,
  captainId: string,
): (AskItem | HealthItem)[] {
  const captainProjectId = deps.store.captain(captainId)?.homeProjectId ?? null;
  return deps.store.pendingAsksOf(captainId).flatMap((ask): (AskItem | HealthItem)[] => {
    if (ask.answer !== null && ask.deliveryAttempts >= ANSWER_MAX_ATTEMPTS) {
      const health = answerHealth(deps, ask, ask.answer);
      return isDismissed(deps, health) ? [] : [health];
    }
    // A dismissed ask leaves the banner at once; only its wake is still owed.
    return ask.dismissedAt === null ? [askItem(ask, captainProjectId)] : [];
  });
}

/** Whether the user dismissed this row: a crew row by its interaction id, a health row by its key. */
function isDismissed(deps: Pick<QueueDeps, "store">, item: BlockedItem | HealthItem): boolean {
  return deps.store.noticeDismissed(item.key);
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

/** An answer past its send cap: a health row, retried by answering again. */
function answerHealth(deps: Pick<QueueDeps, "store">, ask: Ask, answer: string): HealthItem {
  const key = NOTICE.answerHealth(ask.id);
  return {
    kind: "health",
    key,
    title: "Answer not delivered",
    detail: `${ask.text} · ${answerLine(answer).text} · ${ask.deliveryAttempts} sends failed`,
    task: ask.taskKey,
    since: ask.answeredAt,
    action: { kind: "retry-answer", askId: ask.id },
    ...deps.store.noticeDefer(key),
  };
}

/**
 * Crew paused on an interaction, one row per interaction, and the health rows:
 * the Captain thread errored, or a crew report Tasks gave up delivering. Steps
 * 1 to 3 of the status read. Tasks only names the rows' tasks, so a Tasks
 * failure keeps the blocked rows and drops only what Tasks alone knows.
 */
export async function crewItems(
  deps: QueueDeps,
  captainId: string,
  readCrew: (captainId: string) => CrewSnapshot = (id) => readCrewSnapshot(deps, id),
): Promise<(BlockedItem | HealthItem)[]> {
  return (await crewRead(deps, captainId, readCrew, { sessions: false })).items;
}

/**
 * `crewItems`, with the open browser sessions the banner offers on its own:
 * on a blocked crew row, and on an access ask or blocker note whose task's
 * crew thread holds one the Captain did not attach, or one in place of an
 * attached session that has ended. `sessions: false` skips those reads, for
 * callers that only count rows.
 */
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
  // Interactions need only the threads: they are read while Tasks answers.
  // The Captain's own pending forms are read with the crew's, so a secret
  // request there shows on its banner too. bb's thread read has no pending
  // flag, but a form only waits inside a running turn, so an idle Captain
  // costs no read.
  const [rows, interactions] = await Promise.all([
    crew.rows,
    readInteractions(deps, waitingThreads(deps, captainId, own, threads), signal),
  ]);
  const now = deps.now();
  const members = joinCrew(deps, threads, rows);
  const { needing, sessions } = options.sessions
    ? await sessionsToOffer(deps, captainId, members, now, signal)
    : NO_SESSIONS;
  const items: (BlockedItem | HealthItem)[] = [];
  const taskSessions: TaskSession[] = [];
  if (own?.status === "error") items.push(captainErrored(deps, captainId, own.updatedAt));
  // The Captain's own secret and sudo forms; its other prompts are in front of the user already.
  const ownPending = interactions.get(captainId) ?? [];
  const ownForms = ownPending.filter(
    (entry) => entry.secret !== undefined || entry.sudo !== undefined,
  );
  items.push(
    ...blockedItems(deps, captainId, { task: null, role: "Captain" }, ownForms, ownPending),
  );
  for (const member of members) {
    const state = crewState(member, now);
    const task = member.rows[0]?.task.key ?? null;
    const held = sessions.get(member.thread.id);
    const browser = held?.best ?? null;
    if (state === "blocked") {
      const role = member.role === null ? null : ROLE_SPECS[member.role].label;
      const pending = interactions.get(member.thread.id) ?? [];
      items.push(...blockedItems(deps, member.thread.id, { task, role, browser }, pending));
    }
    const offered = taskSession(member.thread.id, task, held, needing);
    if (offered !== null) taskSessions.push(offered);
    const comment = member.rows[0]?.lastNotifyingComment;
    if (state === "undeliverable" && comment) {
      items.push(reportHealth(deps, member.thread.id, task, comment));
    }
  }
  const secretSteps = await secretStepStates(deps, captainId, items, signal);
  // Hidden after the secret steps read, so a step still finds its bound request.
  const shown = items.filter((item) => !isDismissed(deps, item));
  return { items: shown, sessions: taskSessions, secretSteps };
}

const NO_SESSIONS = {
  needing: new Map<string, SessionNeed>(),
  sessions: new Map<string, ThreadSessions>(),
};

/** What the task's items need from its crew's sessions, and the open sessions that crew holds. */
async function sessionsToOffer(
  deps: QueueDeps,
  captainId: string,
  members: readonly CrewThread[],
  now: number,
  signal: AbortSignal,
) {
  const needing = needingSession(deps, captainId, now);
  return { needing, sessions: await crewSessions(deps, members, needing, now, signal) };
}

/**
 * The session a crew thread's task's items get: its open one, for an item
 * with none, or in place of an attached one of this thread that has ended.
 */
function taskSession(
  threadId: string,
  task: string | null,
  held: ThreadSessions | undefined,
  needing: ReadonlyMap<string, SessionNeed>,
): TaskSession | null {
  const need = task === null ? undefined : needing.get(task);
  if (task === null || held === undefined || need === undefined) return null;
  const replaces = need.stored
    .filter((ref) => ref.threadId === threadId && !held.open.has(ref.sessionId))
    .map((ref) => ref.sessionId);
  if (!need.bare && replaces.length === 0) return null;
  return { task, browser: held.best, ...(replaces.length === 0 ? {} : { replaces }) };
}

/** A crew report Tasks gave up delivering: a health row that opens the thread. */
function reportHealth(
  deps: Pick<QueueDeps, "store">,
  threadId: string,
  task: string | null,
  comment: { id: string; createdAt: string; delivery: { reason?: string | null } },
): HealthItem {
  const key = NOTICE.reportHealth(comment.id);
  return {
    kind: "health",
    key,
    title: `Report not delivered${task === null ? "" : `: ${task}`}`,
    detail: comment.delivery.reason ?? null,
    task,
    since: ms(comment.createdAt),
    action: { kind: "open-thread", threadId },
    ...deps.store.noticeDefer(key),
  };
}

/** The open browser sessions of crew that is blocked, or whose task's item may need one. */
function crewSessions(
  deps: Pick<QueueDeps, "bb">,
  members: readonly CrewThread[],
  needing: ReadonlyMap<string, SessionNeed>,
  now: number,
  signal: AbortSignal,
): Promise<Map<string, ThreadSessions>> {
  const candidates = members.filter((member) => {
    const task = member.rows[0]?.task.key ?? null;
    return crewState(member, now) === "blocked" || (task !== null && needing.has(task));
  });
  return openSessionsOf(
    deps.bb,
    candidates.map((member) => member.thread.id),
    now,
    signal,
  );
}

/**
 * What a task's open access asks and blocker notes need from its crew's
 * sessions: `bare` when one names no session, and the sessions the others
 * name, which the crew's read shows open or ended.
 */
type SessionNeed = { bare: boolean; stored: BrowserSessionRef[] };

/** Tasks with an open access ask or blocker note, and the sessions those name. */
function needingSession(
  deps: Pick<QueueDeps, "store" | "notes">,
  captainId: string,
  now: number,
): Map<string, SessionNeed> {
  const tasks = new Map<string, SessionNeed>();
  const add = (task: string | null | undefined, browser: BrowserSessionRef | null) => {
    if (!task) return;
    const need = tasks.get(task) ?? { bare: false, stored: [] };
    if (browser === null) need.bare = true;
    else need.stored.push(browser);
    tasks.set(task, need);
  };
  for (const ask of deps.store.pendingAsksOf(captainId)) {
    // A steps ask shows its steps, never a session: its task needs none for it.
    if (ask.answer === null && ask.kind === "access" && ask.steps === null) {
      add(ask.taskKey, ask.browser);
    }
  }
  for (const note of deps.notes.onBannerOf(captainId, now)) {
    if (note.kind === "blocker") add(note.taskKey, note.browser);
  }
  return tasks;
}

/**
 * The threads whose interactions to read: crew flagged as waiting, and the
 * Captain mid-turn, or idle while an open steps ask has a secret step, which
 * a background `bb secret request` fills (bb's thread read has no pending
 * flag). The store is asked only for an idle Captain, and only whether one
 * such ask exists.
 */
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

/**
 * One row per pending interaction of a thread: a crew thread's, or the
 * Captain's own forms with `role` "Captain". The flag can outlive the
 * interaction for a moment.
 */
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

/** The health row for an errored Captain thread, retried from the banner. */
function captainErrored(
  deps: Pick<QueueDeps, "store">,
  captainId: string,
  updatedAt: number,
): HealthItem {
  const key = NOTICE.captainHealth(captainId, updatedAt);
  return {
    kind: "health",
    key,
    title: "Captain thread errored",
    detail: null,
    task: null,
    since: updatedAt,
    action: { kind: "retry-thread", threadId: captainId },
    ...deps.store.noticeDefer(key),
  };
}

const ROSTER_STATE_RANK: Readonly<Record<CrewState, number>> = {
  "needs-input": 0,
  errored: 1,
  working: 2,
  idle: 3,
};

/**
 * The Captain's identity and live unarchived crew for the thread header row,
 * ordered by attention priority (needs-input, errored, working, idle) then most
 * recently updated. Reuses the shared crew read; when Tasks is unavailable,
 * members still render with their thread title, role and live state.
 */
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

/**
 * How many items need a Captain's user: its banner's `N waiting`, from the
 * same reads and order, open blocker notes included; answer and result notes
 * only inform and are not counted. 0 for a thread that is not a live Captain.
 * When the crew read fails, the asks and blockers alone.
 */
export async function needsYouCount(deps: QueueDeps, captainId: string): Promise<number> {
  if (deps.registry.get(captainId) === null) return 0;
  const asks = askItems(deps, captainId);
  const crew = await crewItems(deps, captainId).catch((error: unknown) => {
    deps.bb.log.warn(`needs-you count for ${captainId} without crew: ${(error as Error).message}`);
    return [];
  });
  // A secret request a steps ask fills shows once, inside the ask.
  const now = deps.now();
  const items = foldClaimedSecrets([...asks, ...crew], now);
  return orderQueue(items, now).length + deps.notes.openBlockerCount(captainId);
}

export type SinceYouLeft = {
  cutoff: number | null;
  done: ChangeRef[];
  ready: ChangeRef[];
  failed: ChangeRef[];
};

/**
 * Transitions after the stored last-seen time: a task whose status became
 * `done`, a task whose review verdict became passed or skipped, and a crew
 * thread first seen failed. One crew read of what changed since then, over
 * every thread this Captain ever ran, so archived crew still count.
 */
export async function sinceYouLeft(deps: QueueDeps, captainId: string): Promise<SinceYouLeft> {
  const cutoff = deps.store.lastSeen(captainId);
  const empty: SinceYouLeft = { cutoff, done: [], ready: [], failed: [] };
  if (cutoff === null) return empty;
  const ids = deps.store.crewRolesOf(captainId).map((crew) => crew.threadId);
  if (ids.length === 0) return empty;
  const rows = await deps.issues.read(ids, new Date(cutoff).toISOString());
  const done = new Map<string, ChangeRef>();
  const ready = new Map<string, ChangeRef>();
  for (const row of rows) {
    const ref = { task: row.task.key, title: row.task.title, threadId: null };
    if (row.task.status === "done" && ms(row.task.statusChangedAt ?? row.task.updatedAt) > cutoff) {
      done.set(row.task.key, ref);
    }
    const review = row.fields.find((field) => field.key === "review");
    if (review && SHIP_READY_REVIEWS.has(review.value) && ms(review.writtenAt) > cutoff) {
      ready.set(row.task.key, ref);
    }
  }
  const failed = ids.flatMap((threadId): ChangeRef[] => {
    const seen = deps.store.noticeSeenAt(NOTICE.failed(threadId));
    if (seen === null || seen <= cutoff) return [];
    const row = rows.find((entry) => entry.threadId === threadId);
    return [{ task: row?.task.key ?? null, title: row?.task.title ?? null, threadId }];
  });
  return { cutoff, done: [...done.values()], ready: [...ready.values()], failed };
}

/**
 * Later hides a row until `until` (an hour when omitted) and a null `until`
 * shows it again; Skip moves it behind every other row. A `until` outside the
 * next year is refused, as is one sent with Skip.
 */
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

/** Move the Since you left cutoff to now. */
export function markSeen(
  deps: Pick<QueueDeps, "bb" | "store" | "now">,
  captainId: string,
  client: string,
): { at: number } {
  const at = deps.now();
  deps.store.setLastSeen(captainId, client, at);
  deps.bb.rpc.experimental_invalidate([sinceTag(captainId)]);
  return { at };
}

/**
 * Dismiss on a banner row with no ask: a crew thread's pending interaction or
 * a health row. It only hides the row: nothing is answered, denied or
 * cancelled, and the thread's own form still works. A crew row stays hidden
 * while its interaction id is pending; a new request is a new id and shows.
 * An ask is dismissed through `dismissAsk`, a note through `dismissNote`.
 * Refused, writing nothing, unless the row is this Captain's and showing now.
 */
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

/**
 * Why this Captain cannot dismiss the row, or null. Each kind is checked
 * where it lives, reading at most the one thread the row names: a crew row's
 * interaction must be pending on the Captain's own thread or a crew thread of
 * its; an answer's health row shows only while that answer failed every send.
 */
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

/** Whether `threadId` is the Captain's own thread or one of its crew. */
async function isCrewOf(deps: QueueDeps, captainId: string, threadId: string): Promise<boolean> {
  if (threadId === captainId) return true;
  const thread = await deps.bb.sdk.threads
    .get({ threadId, signal: AbortSignal.timeout(READ_DEADLINE_MS) })
    .catch(() => null);
  return deps.registry.forParent(thread?.parentThreadId ?? null)?.threadId === captainId;
}

/** An answer's health row reads from the asks; every other row from the crew read. */
function rowTag(captainId: string, key: string): string {
  return key.startsWith("health:answer:") ? asksTag(captainId) : crewTag(captainId);
}
