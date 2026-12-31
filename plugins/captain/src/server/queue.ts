import { Effect } from "effect";
import { OBLIGATION_OVERDUE_MS } from "./store/outcomes.ts";
import { noteItems } from "./notes.ts";
import { type SecretStepState } from "../core/steps.ts";
import { secretStepStates } from "./secret-steps.ts";
import {
  prepareQueue,
  needsUser,
  type AskItem,
  type BlockedItem,
  type BrowserSessionRef,
  type HealthItem,
  type TaskSession,
} from "../core/queue.ts";
import {
  asksTag,
  crewTag,
  type CrewRoster,
  type CrewRosterMember,
  type CrewState,
} from "../contract/rpc.ts";
import { answerLine } from "../core/ask-answer.ts";
import { withImageAddresses } from "../core/item-images.ts";
import { toShipPreview } from "../core/ship.ts";
import { SNOOZE_DEFAULT_MS, snoozeProblem } from "../core/snooze.ts";
import { ANSWER_MAX_ATTEMPTS, refuseReplaced } from "./asks.ts";
import type { CommandDeps } from "./commands/deps.ts";
import {
  crewThreadState,
  isActive,
  joinCrew,
  listCrew,
  readInteractions,
  type CrewThread,
  type ListedThread,
  type Pending,
} from "./crew.ts";
import { errorMessage } from "../core/errors.ts";
import { openSessionsOf, type ThreadSessions } from "./links.ts";
import { ROLE_SPECS } from "../core/roles.ts";
import { parseStoredShipSummary, shipReason } from "./ship-data.ts";
import { crewState } from "./status.ts";
import { actionFields } from "./store/action.ts";
import { NOTICE, visibleMessageSeq, type Defer } from "./store.ts";
import type { CrewRow } from "./issues.ts";
import { TasksError } from "./tasks-client.ts";
import { call, deadlineIn, orFail, readOnce, within, type Deadline, type Work } from "./effects.ts";
import { refusal } from "./output.ts";
import type { Captain } from "./registry.ts";

/**
 * The Needs you banner's reads and writes. What counts as needing the user is
 * decided where `status` decides it: `crewState` for crew, the delivery
 * attempts for answers. Order is the app's, in `core/queue.ts`.
 */

export type QueueDeps = Pick<
  CommandDeps,
  "obligationOverdueMs" | "fork" | "bb" | "store" | "notes" | "registry" | "issues" | "now"
>;

/** bb's own reads for the banner; a hung read must not hold the card. */
export const READ_DEADLINE_MS = 8_000;

type RowsError = {
  message: string;
  /** Tasks is only still loading them. */
  loading: boolean;
};

/**
 * One read of a Captain's unarchived crew, and their Tasks rows once the crew
 * is listed. Each part answers everyone who asks with the same result, and
 * apart from the others, so a caller that needs only the threads, such as the
 * banner's interaction read, does not wait for Tasks.
 */
export type CrewSnapshot = {
  /** Teams this read was refused. Settled with rows even when every team failed. */
  deniedProjects: ReadonlyMap<string, string>;
  threads: Work<ListedThread[]>;
  rows: Work<CrewRow[]>;
  /** Why the rows are empty when Tasks failed them, else null; it settles with `rows`. */
  rowsError: Work<RowsError | null>;
};

/**
 * List the Captain's crew under bb's read deadline, then join their Tasks
 * rows. Tasks only names the rows' tasks, so a Tasks failure keeps every
 * thread with no rows.
 */
function crewSnapshot(deps: Pick<QueueDeps, "bb" | "issues">, captainId: string): CrewSnapshot {
  const deniedProjects = new Map<string, string>();
  const threads = readOnce(listCrew(deps.bb, captainId).pipe(within(READ_DEADLINE_MS)));
  type Read = { rows: CrewRow[]; error: RowsError | null };
  const joinRows = (listed: readonly ListedThread[]): Work<Read> => {
    if (listed.length === 0) return Effect.succeed({ rows: [], error: null });
    const ids = listed.map((thread) => thread.id);
    return deps.issues.read(ids, captainId, deniedProjects).pipe(
      Effect.map((rows): Read => ({ rows, error: null })),
      Effect.catch((error) =>
        Effect.suspend((): Work<Read> => {
          if (!(error instanceof TasksError)) return Effect.fail(error);
          deps.bb.log.warn(`crew read without Tasks: ${error.message}`);
          const loading = deps.issues.stillLoading(captainId, error);
          return Effect.succeed({ rows: [], error: { message: error.message, loading } });
        }),
      ),
    );
  };
  const read = readOnce(Effect.flatMap(threads, joinRows));
  return {
    deniedProjects,
    threads,
    rows: Effect.map(read, ({ rows }) => rows),
    rowsError: Effect.map(read, ({ error }) => error),
  };
}

/** How a crew read ended: `unlisted` when bb did not list the crew, the others by what Tasks said. */
export type CrewReadState = "read" | "loading" | "failed" | "unlisted";

/**
 * One crew read for every RPC that needs it: the banner's `crew` and the
 * Overview's `tasks` carry the same tag, so one change refreshes both
 * at once. A read starts when it is asked for and is shared by the calls that
 * arrive while it runs; once both its parts settle, the next call reads afresh.
 * `changed` drops a read in flight, so a call after a change never gets the
 * read from before it. The Tasks poll can keep its own recovery probe shareable
 * through an invalidation.
 */
export function createCrewReads(
  deps: Pick<QueueDeps, "fork" | "bb" | "issues">,
  onSettled?: (id: string, state: CrewReadState) => void,
) {
  const inFlight = new Map<string, CrewSnapshot>();
  return {
    read(captainId: string): CrewSnapshot {
      const running = inFlight.get(captainId);
      if (running) return running;
      const read = crewSnapshot(deps, captainId);
      inFlight.set(captainId, read);
      const settle = (state: CrewReadState) => {
        // Only the current read can schedule or clear a recovery probe.
        if (inFlight.get(captainId) !== read) return;
        inFlight.delete(captainId);
        onSettled?.(captainId, state);
      };
      deps.fork(
        Effect.match(orFail(read.rowsError), {
          onSuccess: (error) =>
            settle(error === null ? "read" : error.loading ? "loading" : "failed"),
          onFailure: () => settle("unlisted"),
        }),
      );
      return read;
    },
    changed: (captainId: string, keep?: CrewSnapshot) => {
      if (inFlight.get(captainId) !== keep) inFlight.delete(captainId);
    },
  };
}

export type CrewReads = ReturnType<typeof createCrewReads>;

const healthItem = (
  deps: Pick<QueueDeps, "store">,
  key: string,
  fields: Pick<HealthItem, "title" | "detail" | "task" | "since" | "action">,
): HealthItem => ({ kind: "health", key, ...fields, ...deps.store.noticeDefer(key) });

function overdueItems(deps: QueueDeps, captainId: string, now: number) {
  const before = now - (deps.obligationOverdueMs ?? OBLIGATION_OVERDUE_MS);
  return deps.store.surfacedObligations(captainId, before).map((row): HealthItem => ({
    kind: "health",
    key: row.key,
    snoozedUntil: row.snoozedUntil,
    skipOrder: row.skipOrder,
    title: `${row.retriedAt !== null && row.confirmedAt === null ? "Retry unconfirmed" : "Overdue"} ${row.kind} · ${row.label}`,
    detail: "Delivered without a recorded outcome · " + row.id,
    task: row.kind === "report" ? row.label : null,
    since: row.since,
    action:
      row.retriedAt !== null
        ? { kind: "open-thread", threadId: captainId }
        : { kind: "retry-obligation", obligationKind: row.kind, obligationId: row.id },
  }));
}
/** Open asks, and answered ones until the Captain has them: from `data.db` alone. */
export function askItems(
  deps: Pick<QueueDeps, "store">,
  captainId: string,
): (AskItem | HealthItem)[] {
  const captainProjectId = deps.store.captain(captainId)?.homeProjectId ?? null;
  const failed = deps.store.failedItemImages(captainId);
  return deps.store.pendingAsksOf(captainId).flatMap((ask): (AskItem | HealthItem)[] => {
    if (ask.answer !== null && ask.deliveryAttempts >= ANSWER_MAX_ATTEMPTS) {
      // An answer past its send cap: a health row, retried by answering again.
      const key = NOTICE.answerHealth(ask.id);
      return deps.store.noticeDismissed(key)
        ? []
        : [
            healthItem(deps, key, {
              title: "Answer not delivered",
              detail: `${ask.text} · ${answerLine(ask.answer).text} · ${ask.deliveryAttempts} sends failed`,
              task: ask.taskKey,
              since: ask.answeredAt,
              action: { kind: "retry-answer", askId: ask.id },
            }),
          ];
    }
    // A dismissed ask leaves the banner at once; only its wake is still owed.
    if (ask.dismissedAt !== null) return [];
    const shipSummary = ask.kind === "ship" ? parseStoredShipSummary(ask.shipData, ask.head) : null;
    const optional = Object.fromEntries(
      Object.entries({
        optionDetails: ask.optionDetails.some((d) => d !== null) ? ask.optionDetails : null,
        feedback: ask.feedback,
        head: ask.head,
        verdict: ask.verdict,
        shipPath: ask.shipPath,
        ship: shipSummary && toShipPreview(shipSummary),
        messageSeq: visibleMessageSeq(ask.messageSeq),
        captainProjectId,
        steps: ask.steps,
        stepProgress: ask.stepProgress,
      }).filter(([, value]) => value !== null),
    );
    return [
      {
        kind: "ask",
        key: `ask:${ask.id}`,
        id: ask.id,
        askKind: ask.kind,
        text: ask.text,
        // The app shows the facts of a ship ask itself, so its text is the Captain's reason alone.
        detail: withImageAddresses(
          ask.kind === "ship" ? shipReason(ask.detail) : ask.detail,
          captainId,
          failed,
        ),
        options: ask.options,
        task: ask.taskKey,
        ...(ask.issueId ? { issueId: ask.issueId } : {}),
        since: ask.askedAt,
        answer: ask.answer,
        ...optional,
        ...actionFields(ask),
        snoozedUntil: ask.snoozedUntil,
        skipOrder: ask.skipOrder,
      },
    ];
  });
}

/** Runs `parts` side by side; the first failure ends the others. */
const together = { concurrency: "unbounded" } as const;

export type CrewRead = {
  items: (BlockedItem | HealthItem)[];
  sessions: TaskSession[];
  secretSteps: SecretStepState[];
};

/**
 * Crew paused on an interaction, one row per interaction, and the health rows:
 * the Captain thread errored, or a crew report Tasks gave up delivering. Steps
 * 1 to 3 of the status read. Tasks only names the rows' tasks, so a Tasks
 * failure keeps the blocked rows and drops only what Tasks alone knows.
 *
 * With them, the open browser sessions the banner offers on its own: on a
 * blocked crew row, and on an access ask or blocker note whose task's crew
 * thread holds one the Captain did not attach, or one in place of an attached
 * session that has ended. `sessions: false` skips those reads; a function
 * limits them to the tasks it names for the rows read.
 */
export const crewRead = Effect.fnUntraced(function* (
  deps: QueueDeps,
  captainId: string,
  crew: CrewSnapshot,
  options: { sessions: SessionScope } = { sessions: true },
): Effect.fn.Return<CrewRead, Error> {
  const inTime = yield* deadlineIn(READ_DEADLINE_MS);
  const [threads, own] = yield* Effect.all(
    [
      crew.threads,
      call((signal) => deps.bb.sdk.threads.get({ threadId: captainId, signal })).pipe(
        inTime,
        Effect.orElseSucceed(() => null),
      ),
    ],
    together,
  );
  // Interactions need only the threads: they are read while Tasks answers.
  // The Captain's own pending forms are read with the crew's, so a secret
  // request there shows on its banner too. bb's thread read has no pending
  // flag, but a form only waits inside a running turn, so an idle Captain
  // costs no read.
  const [rows, interactions] = yield* Effect.all(
    [
      crew.rows,
      inTime(readInteractions(deps, waitingThreads(deps.store, captainId, threads, own))),
    ],
    together,
  );
  const now = deps.now();
  const members = joinCrew(deps, threads, rows);
  const items: (BlockedItem | HealthItem)[] = [];
  if (own?.status === "error")
    items.push(
      healthItem(deps, NOTICE.captainHealth(captainId, own.updatedAt), {
        title: "Captain thread errored",
        detail: null,
        task: null,
        since: own.updatedAt,
        action: { kind: "retry-thread", threadId: captainId },
      }),
    );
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
    if (state === "blocked")
      items.push(
        ...blockedItems(
          deps,
          member.thread.id,
          { task, role: member.role && ROLE_SPECS[member.role].label },
          interactions.get(member.thread.id) ?? [],
        ),
      );
    const comment = member.rows[0]?.lastNotifyingComment;
    // A stopped thread's lost report still needs the user.
    const lost = comment?.delivery.state === "undeliverable";
    if (lost && (state === "undeliverable" || state === "stopped"))
      items.push(reportHealth(deps, member.thread.id, task, comment));
  }
  for (const row of deps.store.missingEvidence(captainId))
    items.push(
      reportHealth(
        deps,
        row.threadId,
        row.taskKey,
        {
          id: row.commentId!,
          createdAt: new Date(row.createdAt).toISOString(),
          delivery: { reason: row.error },
        },
        true,
      ),
    );
  items.push(...failedImages(deps, captainId));
  // A step still finds its bound request among the hidden rows.
  const shown = [
    ...overdueItems(deps, captainId, now),
    ...items.filter((item) => !deps.store.noticeDismissed(item.key)),
  ];
  const [secretSteps, { needing, sessions }] = yield* Effect.all(
    [
      secretStepStates(deps, captainId, items, inTime),
      collectTaskSessions(deps, captainId, members, shown, options.sessions, now, inTime),
    ],
    together,
  );
  for (const item of shown) {
    if (item.kind !== "blocked") continue;
    const browser = sessions.get(item.threadId)?.best;
    if (browser) item.browser = browser;
  }
  return {
    items: shown,
    sessions: members.flatMap((member) => {
      const session = taskSession(
        member.thread.id,
        member.rows[0]?.task.key ?? null,
        sessions.get(member.thread.id),
        needing,
        member.rows[0]?.task.id,
      );
      return session ?? [];
    }),
    secretSteps,
  };
});

/**
 * The threads whose interactions to read: crew flagged as waiting, and the
 * Captain mid-turn, or idle while an open steps ask has a secret step, which
 * a background `bb secret request` fills (bb's thread read has no pending
 * flag). The store is asked only for an idle Captain, and only whether one
 * such ask exists.
 */
function waitingThreads(
  store: QueueDeps["store"],
  captainId: string,
  threads: readonly ListedThread[],
  own: { status: string } | null,
): string[] {
  const ids = threads.filter((t) => t.hasPendingInteraction).map((t) => t.id);
  return own !== null && (isActive(own.status) || store.hasOpenSecretStep(captainId))
    ? [...ids, captainId]
    : ids;
}

/** One health row for each item on the banner whose text has images that failed to load. */
function failedImages(deps: QueueDeps, captainId: string): HealthItem[] {
  const failed = deps.store.failedItemImages(captainId);
  if (failed.length === 0) return [];
  const shown = new Set<string>();
  const card = (id: string, text: string, detail: string, since: number) => {
    const [first, ...more] = failed.filter((image) => detail.includes(image.id));
    for (const { id: image } of first ? [first, ...more] : []) shown.add(image);
    if (first === undefined) return [];
    return healthItem(deps, NOTICE.imageHealth(id), {
      title: more.length ? `${more.length + 1} images did not load` : "An image did not load",
      detail: `Press Retry on ${more.length ? "them" : "it"} in “${text}”. ${first.error}`,
      // Without its task, as the queue would fold a note about that task under this row.
      task: null,
      since,
      action: null,
    });
  };
  const cards = [
    ...deps.store
      .pendingAsksOf(captainId)
      .filter((ask) => ask.answer === null)
      .flatMap((ask) => card(ask.id, ask.text, ask.detail, ask.askedAt)),
    ...deps.notes
      .onBannerOf(captainId, deps.now())
      .flatMap((note) => card(note.id, note.text, note.detail, note.postedAt)),
  ];
  // A failure no open item shows is of no more use, and would cost this read on every poll.
  for (const { id } of failed)
    if (!shown.has(id)) deps.store.setItemImageError(captainId, id, null);
  return cards;
}

/** A crew report Tasks gave up delivering: a health row that opens the thread. */
const reportHealth = (
  deps: Pick<QueueDeps, "store">,
  threadId: string,
  task: string | null,
  comment: { id: string; createdAt: string; delivery: { reason?: string | null } },
  evidence = false,
): HealthItem =>
  healthItem(deps, evidence ? NOTICE.evidenceHealth(comment.id) : NOTICE.reportHealth(comment.id), {
    title: evidence
      ? `Retry report evidence: ${task}`
      : `Report not delivered${task === null ? "" : `: ${task}`}`,
    detail: comment.delivery.reason ?? null,
    task,
    since: comment.createdAt ? Date.parse(comment.createdAt) : 0,
    action: { kind: "open-thread", threadId },
  });

/** Which crew browser sessions a read asks for: all it can show, none, or those of the tasks named. */
type SessionScope = boolean | ((rows: readonly (BlockedItem | HealthItem)[]) => Set<string>);

type SessionNeed = { bare: boolean; stored: BrowserSessionRef[] };

/** Offer a crew session for a bare request or in place of a closed session on that thread. */
function taskSession(
  threadId: string,
  task: string | null,
  held: ThreadSessions | undefined,
  needing: ReadonlyMap<string, SessionNeed>,
  issueId: string | undefined,
): TaskSession | null {
  if (task === null || held === undefined) return null;
  const need = needing.get(issueId ?? task);
  if (need === undefined) return null;
  const replaces = need.stored
    .filter((ref) => ref.threadId === threadId && !held.open.has(ref.sessionId))
    .map((ref) => ref.sessionId);
  if (!need.bare && replaces.length === 0) return null;
  return {
    task,
    ...(issueId ? { issueId } : {}),
    browser: held.best,
    ...(replaces.length === 0 ? {} : { replaces }),
  };
}

/** Tasks with an open access ask or blocker note, and the open browser sessions their crew holds. */
const collectTaskSessions = Effect.fnUntraced(function* (
  deps: QueueDeps,
  captainId: string,
  members: readonly CrewThread[],
  rows: readonly (BlockedItem | HealthItem)[],
  scope: SessionScope,
  now: number,
  inTime: Deadline,
): Effect.fn.Return<
  { needing: Map<string, SessionNeed>; sessions: Map<string, ThreadSessions> },
  Error
> {
  const needing = new Map<string, SessionNeed>();
  const only = typeof scope === "function" ? scope(rows) : null;
  if (scope === false || only?.size === 0) return { needing, sessions: new Map() };
  const add = (task: string | null | undefined, browser: BrowserSessionRef | null) => {
    if (!task) return;
    const need = needing.get(task) ?? { bare: false, stored: [] };
    if (browser === null) need.bare = true;
    else need.stored.push(browser);
    needing.set(task, need);
  };
  for (const ask of deps.store.pendingAsksOf(captainId))
    if (ask.answer === null && ask.kind === "access" && ask.steps === null)
      add(ask.issueId ?? ask.taskKey, ask.browser);
  for (const note of deps.notes.onBannerOf(captainId, now))
    if (note.kind === "blocker") add(note.issueId ?? note.taskKey, note.browser);
  const threadIds = members
    .filter((m) => {
      const task = m.rows[0]?.task;
      if (only !== null && !(task && only.has(task.key))) return false;
      return (
        (only === null && crewState(m, now) === "blocked") ||
        (task !== undefined && needing.has(task.id))
      );
    })
    .map((member) => member.thread.id);
  return { needing, sessions: yield* inTime(openSessionsOf(deps.bb, threadIds, now)) };
});

/**
 * One row per pending interaction of a thread: a crew thread's, or the
 * Captain's own forms with `role` "Captain". The flag can outlive the
 * interaction for a moment.
 */
function blockedItems(
  deps: Pick<QueueDeps, "store">,
  threadId: string,
  about: { task: string | null; role: string | null },
  pending: readonly Pending[],
  all: readonly Pending[] = pending,
): BlockedItem[] {
  return pending.map((entry): BlockedItem => {
    const key = NOTICE.blocked(entry.id);
    return {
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
      ...(entry.secret === undefined ? {} : { secret: entry.secret }),
      ...(entry.sudo === undefined ? {} : { sudo: entry.sudo }),
      ...(entry.plan === undefined ? {} : { plan: entry.plan }),
    };
  });
}

const ROSTER_STATE_RANK: Readonly<Record<CrewState, number>> = {
  "needs-input": 0,
  errored: 1,
  working: 2,
  stopped: 3,
  idle: 4,
};

/**
 * The Captain's identity and live unarchived crew for the thread header row,
 * ordered by attention priority (needs-input, errored, working, stopped, idle) then most
 * recently updated. Reuses the shared crew read; when Tasks is unavailable,
 * members still render with their thread title, role and live state.
 */
export const crewRoster = Effect.fnUntraced(function* (
  deps: Pick<QueueDeps, "bb" | "store">,
  captain: Pick<Captain, "threadId" | "name">,
  crew: CrewSnapshot,
): Effect.fn.Return<CrewRoster, Error> {
  const [threads, rows] = yield* Effect.all([crew.threads, crew.rows], together);
  const members = joinCrew(deps, threads, rows)
    .map((member): CrewRosterMember => {
      const task = member.rows[0]?.task ?? null;
      const rawTitle = member.thread.title?.trim() ?? "";
      return {
        threadId: member.thread.id,
        title: rawTitle || (task?.title ?? member.thread.id),
        role: member.role && ROLE_SPECS[member.role].label,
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
    },
    members,
  };
});

/**
 * How many items need a Captain's user: its banner's `N waiting`, from the
 * same reads and order, open blocker notes included; answer and result notes
 * only inform and are not counted. 0 for a thread that is not a live Captain.
 * When Tasks or bb fails the crew read, the rows of its last good read that only they know still
 * count; before any good read, what is known alone. Always a number: bb fails a keyed read that
 * leaves a key out, for every Captain in it.
 */
export function createNeedsYouCounts(deps: QueueDeps, readCrew: CrewReads["read"]) {
  const lastCrew = new Map<string, CrewRead>();
  return Effect.fnUntraced(function* (captainId: string): Effect.fn.Return<number, Error> {
    const captain = deps.registry.get(captainId);
    if (!captain) {
      lastCrew.delete(captainId);
      return 0;
    }
    const notes = noteItems(deps, captainId, captain.homeProjectId).filter(needsUser);
    const asks = askItems(deps, captainId);
    // A crew session changes the count only when it splits a plain blocker from another row of its task.
    const plain = new Set(notes.flatMap((n) => (n.task && !n.browser && !n.link ? [n.task] : [])));
    const sessions: SessionScope =
      plain.size > 0 &&
      ((rows) =>
        new Set([...asks, ...rows].flatMap((i) => (i.task && plain.has(i.task) ? [i.task] : []))));
    const count = (crew: CrewRead | undefined) =>
      prepareQueue({ items: asks }, crew, { items: notes }, deps.now()).group().filter(needsUser)
        .length;

    const snapshot = readCrew(captainId);
    const [crew, problem] = yield* Effect.all(
      [crewRead(deps, captainId, snapshot, { sessions }), snapshot.rowsError],
      together,
    ).pipe(
      orFail,
      Effect.catch((error) =>
        Effect.sync(() => {
          deps.bb.log.warn(`needs-you count for ${captainId} without crew: ${errorMessage(error)}`);
          return [undefined, null] as const;
        }),
      ),
    );
    if (crew && !problem) {
      lastCrew.set(captainId, crew);
      return count(crew);
    }
    const last = lastCrew.get(captainId);
    if (!last) return count(crew);
    // Of the last good read, keep what this one could not know. With bb's list in hand that is only
    // the reports Tasks could not deliver: bb and Captain's own store know every other row.
    const kept = last.items.filter(
      (item) =>
        !deps.store.noticeDismissed(item.key) &&
        (!crew || item.key.startsWith(NOTICE.reportHealth(""))),
    );
    return count({ ...(crew ?? last), items: [...(crew?.items ?? []), ...kept] });
  });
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
    const ask = deps.store.ask(key.slice(4));
    if (ask === null || ask.captainId !== captainId)
      throw new Error(`no ask ${key} on ${captainId}`);
    refuseReplaced(ask);
    deps.store.deferAsk(ask.id, patch);
    deps.bb.rpc.experimental_invalidate([asksTag(captainId)]);
    const after = deps.store.ask(ask.id);
    return { snoozedUntil: after?.snoozedUntil ?? null, skipOrder: after?.skipOrder ?? null };
  }
  deps.store.deferNotice(key, now, patch);
  deps.bb.rpc.experimental_invalidate([rowTag(captainId, key)]);
  return deps.store.noticeDefer(key);
}

/**
 * Dismiss on a banner row with no ask: a crew thread's pending interaction or
 * a health row. It only hides the row: nothing is answered, denied or
 * cancelled, and the thread's own form still works. A crew row stays hidden
 * while its interaction id is pending; a new request is a new id and shows.
 * An ask is dismissed through `dismissAsk`, a note through `dismissNote`.
 * Refused, writing nothing, unless the row is this Captain's and showing now.
 */
export const dismissRow = Effect.fnUntraced(function* (
  deps: QueueDeps,
  captainId: string,
  key: string,
  threadId: string | undefined,
): Effect.fn.Return<void, Error> {
  const problem = yield* rowProblem(deps, captainId, key, threadId);
  if (problem !== null) return yield* refusal(problem, "reload the banner");
  deps.store.dismissNotice(key, deps.now());
  deps.bb.rpc.experimental_invalidate([rowTag(captainId, key)]);
});

/**
 * Why this Captain cannot dismiss the row, or null. Each kind is checked
 * where it lives, reading at most the one thread the row names: a crew row's
 * interaction must be pending on the Captain's own thread or a crew thread of
 * its; an answer's health row shows only while that answer failed every send.
 */
const rowProblem = Effect.fnUntraced(function* (
  deps: QueueDeps,
  captainId: string,
  key: string,
  threadId: string | undefined,
): Effect.fn.Return<string | null, Error> {
  const notOurs = `${key} is not on this Captain's banner`;
  const strip = (prefix: string) => (key.startsWith(prefix) ? key.slice(prefix.length) : null);
  const owned = (ok: boolean) => (ok ? null : notOurs);
  const among = (rows: HealthItem[]) => owned(rows.some((row) => row.key === key));
  if (key.startsWith("health:obligation:")) return among(overdueItems(deps, captainId, deps.now()));
  if (key.startsWith("health:image:")) return among(failedImages(deps, captainId));
  const answerId = strip("health:answer:");
  if (answerId !== null) {
    const ask = deps.store.ask(answerId);
    return owned(
      ask?.captainId === captainId &&
        ask.answer !== null &&
        ask.answerDeliveredAt === null &&
        ask.deliveryAttempts >= ANSWER_MAX_ATTEMPTS,
    );
  }
  const evidenceId = strip("health:evidence:");
  if (evidenceId !== null)
    return owned(deps.store.missingEvidence(captainId).some((row) => row.commentId === evidenceId));
  const commentId = strip("health:report:");
  if (commentId !== null) {
    const report = deps.store.reportsByComment([commentId]).get(commentId);
    return owned(report !== undefined && (yield* isCrewOf(deps, captainId, report.threadId)));
  }
  if (key.startsWith("health:")) return owned(key.startsWith(`health:${captainId}:`));
  if (threadId === undefined || !(yield* isCrewOf(deps, captainId, threadId))) return notOurs;
  const pending = yield* readInteractions(deps, [threadId]).pipe(within(READ_DEADLINE_MS));
  const id = key.slice("blocked:".length);
  return (pending.get(threadId) ?? []).some((entry) => entry.id === id)
    ? null
    : `${key} is no longer pending`;
});

/** Whether `threadId` is the Captain's own thread or one of its crew. */
const isCrewOf = Effect.fnUntraced(function* (
  deps: QueueDeps,
  captainId: string,
  threadId: string,
): Effect.fn.Return<boolean> {
  if (threadId === captainId) return true;
  const thread = yield* call((signal) => deps.bb.sdk.threads.get({ threadId, signal })).pipe(
    within(READ_DEADLINE_MS),
    Effect.orElseSucceed(() => null),
  );
  return thread?.parentThreadId === captainId;
});

/** An answer's health row reads from the asks; every other row from the crew read. */
const rowTag = (captainId: string, key: string): string =>
  key.startsWith("health:answer:") ? asksTag(captainId) : crewTag(captainId);
