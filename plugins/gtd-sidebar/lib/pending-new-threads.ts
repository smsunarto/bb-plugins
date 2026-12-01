/**
 * New threads drawn from the send, before bb's list has them.
 *
 * bb's new-thread composer spawns the thread with one server round trip and
 * only then lists it, so the row the user just started shows up a round trip
 * late. The sidebar sees the send through the composer (`useComposers`): its
 * `isSubmitting` turns on. From then until bb lists the thread, a placeholder
 * row stands in for it, drawn the way bb first lists a new thread: starting,
 * with the prompt as its title, on its project's Waiting shelf.
 *
 * Each placeholder stands for one thread, and each listed thread ends at most
 * one placeholder. It ends when:
 *
 * - the thread it is bound to is listed. bb opens the new thread once the
 *   send succeeds, so a thread composer for a thread bb did not list at the
 *   send binds the oldest placeholder still unbound;
 * - a thread bb did not list at the send turns up in the same project, as a
 *   visible root on the same provider, titled with the sent prompt, and no
 *   other placeholder has claimed it. Another client's new thread has another
 *   title;
 * - the send fails (bb puts the submitted draft back in the composer);
 * - or a while after the send stopped without bb listing anything.
 */
import type { PluginSidebarThread } from "@get-bb/plugin-sdk/app";

/** How long after its send stops a placeholder waits for bb's list. */
export const PENDING_THREAD_TTL_MS = 15_000;
/** The title of a placeholder sent without a prompt (attachments only). */
export const UNTITLED_PENDING_THREAD = "New thread";

const PENDING_PREFIX = "gtd-pending:";

export interface PendingNewThread {
  /** The placeholder's row id: never a real thread id. */
  id: string;
  /** The composer that sent it. */
  composerKey: string;
  projectId: string;
  providerId: string | null;
  /** The submitted prompt, as bb titles a new thread until it is named; may be empty. */
  text: string;
  sentAt: number;
  /** Every thread bb listed at the send, so the new one is the one not among them. */
  listedAtSend: ReadonlySet<string>;
  /** When the composer stopped submitting or left the screen; null while it submits. */
  endedAt: number | null;
  /** The thread bb opened for this send, once a composer shows it. */
  threadId: string | null;
}

/** The placeholders, and the threads that already ended one. */
export interface PendingThreads {
  pending: readonly PendingNewThread[];
  /** Threads that ended a placeholder; none ends a second. Cleared once none wait. */
  claimed: ReadonlySet<string>;
}

export const NO_PENDING_THREADS: PendingThreads = { pending: [], claimed: new Set() };

/** What the sidebar keeps of one new-thread composer between renders. */
export interface ComposerTrack {
  /** The draft as last read before a send: what the send submits. */
  text: string;
  projectId: string | null;
  providerId: string | null;
  submitting: boolean;
  /** The text sent, while its send runs. bb puts it back when the send fails. */
  sent: string | null;
}

/** One render's view of a new-thread composer. */
export interface ComposerReading {
  text: string;
  isSubmitting: boolean;
  projectId: string | null;
  providerId: string | null;
  /** Uploaded attachments in the draft. */
  attachmentCount: number;
}

export type ComposerEvent =
  | { kind: "send"; text: string; projectId: string; providerId: string | null }
  | { kind: "end"; failed: boolean }
  | null;

/**
 * Folds one reading into a composer's track, naming a send that starts or
 * ends. A send submits the draft as read just before it, an empty one
 * included: a send of attachments alone still starts a thread.
 */
export function readComposer(
  before: ComposerTrack | undefined,
  reading: ComposerReading,
): { track: ComposerTrack; event: ComposerEvent } {
  const wasSubmitting = before?.submitting === true;
  const track: ComposerTrack = {
    text: reading.isSubmitting ? "" : reading.text,
    projectId: reading.projectId,
    providerId: reading.providerId ?? before?.providerId ?? null,
    submitting: reading.isSubmitting,
    sent: before?.sent ?? null,
  };
  if (reading.isSubmitting && !wasSubmitting) {
    // bb clears the draft as the send starts, so the reading before holds it.
    const text = before === undefined ? reading.text : before.text;
    track.sent = text;
    const projectId = track.projectId;
    const event: ComposerEvent =
      projectId === null ? null : { kind: "send", text, projectId, providerId: track.providerId };
    return { track, event };
  }
  if (!reading.isSubmitting && wasSubmitting) {
    // bb restores the whole draft when a send fails: the text, or for a send
    // without one, the attachments.
    const sent = track.sent;
    const failed =
      sent !== null && reading.text === sent && (sent.trim() !== "" || reading.attachmentCount > 0);
    track.sent = null;
    return { track, event: { kind: "end", failed } };
  }
  return { track, event: null };
}

export function isPendingThreadId(threadId: string): boolean {
  return threadId.startsWith(PENDING_PREFIX);
}

export function pendingThreadId(composerKey: string, sequence: number): string {
  return `${PENDING_PREFIX}${composerKey}:${sequence}`;
}

function normalizedTitle(text: string): string {
  return text.replace(/\s+/g, " ").trim().toLowerCase();
}

/**
 * Whether `title` is the one bb gives a thread started with `text`: the
 * prompt itself, its first line, or its start when bb shortens it.
 */
function titledBySend(title: string, text: string): boolean {
  const sent = normalizedTitle(text);
  if (sent === "") return false;
  const shown = normalizedTitle(title)
    .replace(/(…|\.\.\.)$/, "")
    .trimEnd();
  if (shown === "") return false;
  const firstLine = normalizedTitle(text.trimStart().split("\n", 1)[0] ?? "");
  return shown === sent || shown === firstLine || (shown.length >= 16 && sent.startsWith(shown));
}

/** Whether `thread` is new since the send, and where the send would put it. */
function couldBeSend(pending: PendingNewThread, thread: PluginSidebarThread): boolean {
  return (
    !pending.listedAtSend.has(thread.id) &&
    thread.projectId === pending.projectId &&
    thread.parentThreadId === null &&
    !thread.isHidden &&
    !thread.isArchived &&
    (pending.providerId === null || thread.providerId === pending.providerId)
  );
}

/** The thread that ends this placeholder, among those no other placeholder claimed. */
function arrivalFor(
  pending: PendingNewThread,
  threads: readonly PluginSidebarThread[],
  listing: ReadonlySet<string>,
  claimed: ReadonlySet<string>,
): string | null {
  if (pending.threadId !== null && listing.has(pending.threadId)) return pending.threadId;
  const arrived = threads.find(
    (thread) =>
      !claimed.has(thread.id) &&
      couldBeSend(pending, thread) &&
      titledBySend(thread.displayTitle, pending.text),
  );
  return arrived?.id ?? null;
}

/**
 * The placeholders `threads` has not answered yet. Oldest first, each ends on
 * its own thread, which no later one may take. Returns `state` itself when
 * none ended.
 */
export function reconcilePending(
  state: PendingThreads,
  threads: readonly PluginSidebarThread[],
  now: number,
): PendingThreads {
  if (state.pending.length === 0) {
    return state.claimed.size === 0 ? state : NO_PENDING_THREADS;
  }
  const listing = new Set(threads.map((thread) => thread.id));
  const claimed = new Set(state.claimed);
  const pending = state.pending.filter((entry) => {
    if (entry.endedAt !== null && now - entry.endedAt >= PENDING_THREAD_TTL_MS) return false;
    const arrived = arrivalFor(entry, threads, listing, claimed);
    if (arrived === null) return true;
    claimed.add(arrived);
    return false;
  });
  if (pending.length === state.pending.length) return state;
  return pending.length === 0 ? NO_PENDING_THREADS : { pending, claimed };
}

/**
 * Binds the oldest unbound placeholder to `threadId`, a thread bb opened that
 * it did not list at that send. Returns `state` itself when none takes it.
 */
export function bindPending(state: PendingThreads, threadId: string): PendingThreads {
  if (state.claimed.has(threadId)) return state;
  if (state.pending.some((entry) => entry.threadId === threadId)) return state;
  const index = state.pending.findIndex(
    (entry) => entry.threadId === null && !entry.listedAtSend.has(threadId),
  );
  if (index === -1) return state;
  const pending = state.pending.map((entry, at) => (at === index ? { ...entry, threadId } : entry));
  return { ...state, pending };
}

/** The soonest moment after `now` a placeholder ends on the clock alone, or null. */
export function nextPendingDeadline(
  pending: readonly PendingNewThread[],
  now: number,
): number | null {
  let soonest: number | null = null;
  for (const entry of pending) {
    if (entry.endedAt === null) continue;
    const at = entry.endedAt + PENDING_THREAD_TTL_MS;
    if (at > now && (soonest === null || at < soonest)) soonest = at;
  }
  return soonest;
}

// One placeholder per entry, so memoized rows keep their identity.
const placeholders = new WeakMap<PendingNewThread, PluginSidebarThread>();

function placeholderFor(pending: PendingNewThread): PluginSidebarThread {
  const cached = placeholders.get(pending);
  if (cached !== undefined) return cached;
  const title = pending.text.replace(/\s+/g, " ").trim() || UNTITLED_PENDING_THREAD;
  const thread: PluginSidebarThread = {
    id: pending.id,
    projectId: pending.projectId,
    title: null,
    titleFallback: title,
    displayTitle: title,
    parentThreadId: null,
    lifecycleOwnerThreadId: null,
    parentNotifications: "auto",
    sourceThreadId: null,
    sectionId: null,
    originKind: null,
    originPluginId: null,
    providerId: pending.providerId ?? "",
    status: "starting",
    runtimeStatus: "starting",
    queuedWork: "none",
    hasPendingInteraction: false,
    activity: { workflows: 0, backgroundAgents: 0, backgroundCommands: 0, planMode: 0 },
    indicator: "runtime",
    indicatorLabel: "Starting thread",
    isUnread: false,
    isPinned: false,
    pinnedAt: null,
    pinSortKey: null,
    isArchived: false,
    archivedAt: null,
    href: "",
    isHidden: false,
    environment: null,
    host: null,
    createdAt: pending.sentAt,
    updatedAt: pending.sentAt,
    lastReadAt: pending.sentAt,
    latestAttentionAt: pending.sentAt,
  };
  placeholders.set(pending, thread);
  return thread;
}

/** bb's list with a placeholder for each send it does not list yet. */
export function drawPendingThreads(
  threads: readonly PluginSidebarThread[],
  state: PendingThreads,
  now: number,
): readonly PluginSidebarThread[] {
  const { pending } = reconcilePending(state, threads, now);
  return pending.length === 0 ? threads : [...threads, ...pending.map(placeholderFor)];
}
