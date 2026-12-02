/**
 * New threads drawn from the send, before bb's list has them.
 *
 * bb's new-thread composer spawns the thread with one server round trip and
 * only then lists it, so the row the user just started shows up a round trip
 * late. The sidebar sees the send through the composer (`useComposers`): its
 * `isSubmitting` turns on. From then a placeholder row stands in for it,
 * drawn the way bb first lists a new thread: starting, with the prompt as its
 * title (or "New thread" for a send of attachments alone), on its project's
 * Waiting shelf.
 *
 * A placeholder is matched to its thread only by id: the thread bb opens for
 * the send, one it did not list at the send. It ends when:
 *
 * - bb lists that thread;
 * - the send fails (bb puts the submitted draft back in the composer);
 * - or the send ends without bb opening a thread, which leaves no id to wait
 *   for.
 */
import type { PluginSidebarThread } from "@get-bb/plugin-sdk/app";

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
  /** Every thread bb listed at the send, so the one bb opens for it is not among them. */
  listedAtSend: ReadonlySet<string>;
  /** True while the composer submits. */
  sending: boolean;
  /** The thread bb opened for this send; null until it does. */
  threadId: string | null;
}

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

/** The placeholders whose thread bb does not list yet; returns `pending` itself when none ended. */
export function prunePending(
  pending: readonly PendingNewThread[],
  threads: readonly PluginSidebarThread[],
): readonly PendingNewThread[] {
  if (!pending.some((entry) => entry.threadId !== null)) return pending;
  const listed = new Set(threads.map((thread) => thread.id));
  const live = pending.filter((entry) => entry.threadId === null || !listed.has(entry.threadId));
  return live.length === pending.length ? pending : live;
}

/**
 * Binds `threadId`, a thread bb just opened, to the oldest placeholder still
 * waiting for its id, if bb did not list it at that send. Returns `pending`
 * itself when none takes it.
 */
export function bindOpened(
  pending: readonly PendingNewThread[],
  threadId: string,
): readonly PendingNewThread[] {
  if (pending.some((entry) => entry.threadId === threadId)) return pending;
  const index = pending.findIndex(
    (entry) => entry.threadId === null && !entry.listedAtSend.has(threadId),
  );
  if (index === -1) return pending;
  return pending.map((entry, at) => (at === index ? { ...entry, threadId } : entry));
}

/**
 * A composer's send ended. A failed send leaves nothing to wait for; so does
 * one bb opened no thread for, since there is no id to match.
 */
export function endSend(
  pending: readonly PendingNewThread[],
  composerKey: string,
  failed: boolean,
): readonly PendingNewThread[] {
  return pending.flatMap((entry) => {
    if (entry.composerKey !== composerKey || !entry.sending) return [entry];
    if (failed || entry.threadId === null) return [];
    return [{ ...entry, sending: false }];
  });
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
  pending: readonly PendingNewThread[],
): readonly PluginSidebarThread[] {
  const live = prunePending(pending, threads);
  return live.length === 0 ? threads : [...threads, ...live.map(placeholderFor)];
}
