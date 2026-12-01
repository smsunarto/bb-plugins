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
 * A placeholder ends when a thread bb did not list at the send turns up in
 * the same project, as a visible root on the same provider; when the send
 * fails (bb puts the submitted text back in the composer); or a while after
 * the send stopped without bb listing anything.
 */
import type { PluginSidebarThread } from "@get-bb/plugin-sdk/app";

/** How long after its send stops a placeholder waits for bb's list. */
export const PENDING_THREAD_TTL_MS = 15_000;

const PENDING_PREFIX = "gtd-pending:";

export interface PendingNewThread {
  /** The placeholder's row id: never a real thread id. */
  id: string;
  /** The composer that sent it. */
  composerKey: string;
  projectId: string;
  providerId: string | null;
  /** The submitted prompt, as bb titles a new thread until it is named. */
  text: string;
  sentAt: number;
  /** Every thread bb listed at the send, so the new one is the one not among them. */
  listedAtSend: ReadonlySet<string>;
  /** When the composer stopped submitting or left the screen; null while it submits. */
  endedAt: number | null;
}

/** What the sidebar keeps of one new-thread composer between renders. */
export interface ComposerTrack {
  /** The last non-empty draft: bb clears the draft a render before it reports the send. */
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
}

export type ComposerEvent =
  | { kind: "send"; text: string; projectId: string; providerId: string | null }
  | { kind: "end"; failed: boolean }
  | null;

/** Folds one reading into a composer's track, naming a send that starts or ends. */
export function readComposer(
  before: ComposerTrack | undefined,
  reading: ComposerReading,
): { track: ComposerTrack; event: ComposerEvent } {
  const text = reading.text.trim() === "" ? (before?.text ?? "") : reading.text;
  const track: ComposerTrack = {
    text,
    projectId: reading.projectId,
    providerId: reading.providerId ?? before?.providerId ?? null,
    submitting: reading.isSubmitting,
    sent: before?.sent ?? null,
  };
  const wasSubmitting = before?.submitting === true;
  if (reading.isSubmitting && !wasSubmitting) {
    track.sent = text;
    // The prompt belongs to this send; a later send must not reuse it.
    track.text = "";
    const projectId = track.projectId;
    const event: ComposerEvent =
      projectId === null || text.trim() === ""
        ? null
        : { kind: "send", text, projectId, providerId: track.providerId };
    return { track, event };
  }
  if (!reading.isSubmitting && wasSubmitting) {
    const failed = track.sent !== null && reading.text === track.sent;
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

/** The thread bb listed for this send, if it has. */
export function arrivedThread(
  pending: PendingNewThread,
  threads: readonly PluginSidebarThread[],
): PluginSidebarThread | undefined {
  return threads.find(
    (thread) =>
      !pending.listedAtSend.has(thread.id) &&
      thread.projectId === pending.projectId &&
      thread.parentThreadId === null &&
      !thread.isHidden &&
      !thread.isArchived &&
      (pending.providerId === null || thread.providerId === pending.providerId),
  );
}

export function isPendingLive(
  pending: PendingNewThread,
  threads: readonly PluginSidebarThread[],
  now: number,
): boolean {
  if (pending.endedAt !== null && now - pending.endedAt >= PENDING_THREAD_TTL_MS) return false;
  return arrivedThread(pending, threads) === undefined;
}

/** The placeholders still waiting; returns `pending` itself when none ended. */
export function prunePending(
  pending: readonly PendingNewThread[],
  threads: readonly PluginSidebarThread[],
  now: number,
): readonly PendingNewThread[] {
  const live = pending.filter((entry) => isPendingLive(entry, threads, now));
  return live.length === pending.length ? pending : live;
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
  const title = pending.text.replace(/\s+/g, " ").trim();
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
  pending: readonly PendingNewThread[],
  now: number,
): readonly PluginSidebarThread[] {
  const live = pending.filter((entry) => isPendingLive(entry, threads, now));
  return live.length === 0 ? threads : [...threads, ...live.map(placeholderFor)];
}
