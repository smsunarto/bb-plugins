import { useEffect, useMemo, useRef, useState } from "react";
import { useComposers, type PluginSidebarThread } from "@get-bb/plugin-sdk/app";
import { useCommittedEvent } from "../../hooks/use-committed-event";
import {
  bindOpened,
  drawPendingThreads,
  endSend,
  pendingThreadId,
  prunePending,
  readComposer,
  type ComposerTrack,
  type PendingNewThread,
} from "../../lib/pending-new-threads";

interface NewThreadSend {
  composerKey: string;
  projectId: string;
  providerId: string | null;
  text: string;
}

/**
 * New threads drawn from the send (lib/pending-new-threads). `threads` is
 * bb's list and `activeThreadId` the thread bb has open; the result adds a
 * placeholder for each send bb does not list yet. Render `watcher` once: it
 * reads the composers.
 */
export function usePendingNewThreads(
  threads: readonly PluginSidebarThread[],
  activeThreadId: string | null,
) {
  const [stored, setPending] = useState<readonly PendingNewThread[]>([]);
  const sequence = useRef(0);
  // A send bb has listed is over for good: dropped in the render that sees
  // its thread, so settling or deleting that thread never brings it back.
  const pending = prunePending(stored, threads);
  if (pending !== stored) setPending(pending);

  const onSend = useCommittedEvent((send: NewThreadSend) => {
    const entry: PendingNewThread = {
      id: pendingThreadId(send.composerKey, ++sequence.current),
      composerKey: send.composerKey,
      projectId: send.projectId,
      providerId: send.providerId,
      text: send.text,
      sentAt: Date.now(),
      listedAtSend: new Set(threads.map((thread) => thread.id)),
      sending: true,
      threadId: null,
    };
    setPending((current) => [...current, entry]);
  });
  const onEnd = useCommittedEvent((composerKey: string, failed: boolean) => {
    setPending((current) => endSend(current, composerKey, failed));
  });
  const onOpened = useCommittedEvent((threadId: string) => {
    setPending((current) => bindOpened(current, threadId));
  });

  const drawn = useMemo(() => drawPendingThreads(threads, pending), [threads, pending]);
  const watcher = (
    <NewThreadSendWatcher
      activeThreadId={activeThreadId}
      onSend={onSend}
      onEnd={onEnd}
      onOpened={onOpened}
    />
  );
  return { threads: drawn, watcher };
}

/**
 * Reports each new-thread composer's send as it starts and ends, and each
 * thread bb opens. It renders nothing, and re-renders with every keystroke in
 * any composer, which is why it is its own component: the list itself only
 * hears about sends.
 */
function NewThreadSendWatcher({
  activeThreadId,
  onSend,
  onEnd,
  onOpened,
}: {
  activeThreadId: string | null;
  onSend: (send: NewThreadSend) => void;
  onEnd: (composerKey: string, failed: boolean) => void;
  onOpened: (threadId: string) => void;
}) {
  const composers = useComposers();
  const tracks = useRef(new Map<string, ComposerTrack>());
  const opened = useRef(activeThreadId);
  // Every render: a composer's handle stays the same object while its draft
  // and submit state change under it.
  useEffect(() => {
    // The thread bb opened binds first: bb leaves the new-thread composer as
    // it opens the thread, and that send's end must find its id.
    if (activeThreadId !== opened.current) {
      opened.current = activeThreadId;
      if (activeThreadId !== null) onOpened(activeThreadId);
    }
    const onScreen = new Set<string>();
    for (const composer of composers) {
      if (composer.scope.kind !== "new-thread") continue;
      const composerKey = composer.key;
      onScreen.add(composerKey);
      const { track, event } = readComposer(tracks.current.get(composerKey), {
        text: composer.text,
        isSubmitting: composer.isSubmitting,
        projectId: composer.selection?.projectId ?? composer.scope.projectId,
        providerId: composer.selection?.providerId ?? null,
        attachmentCount: composer.attachmentCount ?? 0,
      });
      tracks.current.set(composerKey, track);
      if (event?.kind === "send") onSend({ composerKey, ...event });
      else if (event?.kind === "end") onEnd(composerKey, event.failed);
    }
    for (const [composerKey, track] of tracks.current) {
      if (onScreen.has(composerKey)) continue;
      // bb leaves the composer for the new thread once the send succeeds.
      if (track.submitting) onEnd(composerKey, false);
      tracks.current.delete(composerKey);
    }
  });
  return null;
}
