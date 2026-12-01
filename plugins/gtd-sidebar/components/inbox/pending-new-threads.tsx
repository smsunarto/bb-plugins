import { useEffect, useMemo, useRef, useState } from "react";
import { useComposers, type PluginSidebarThread } from "@get-bb/plugin-sdk/app";
import { useCommittedEvent } from "../../hooks/use-committed-event";
import {
  drawPendingThreads,
  nextPendingDeadline,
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
 * bb's list; the result adds a placeholder for each send bb does not list
 * yet. Render `watcher` once: it reads the composers.
 */
export function usePendingNewThreads(threads: readonly PluginSidebarThread[]) {
  const [stored, setPending] = useState<readonly PendingNewThread[]>([]);
  // Steps at each send event and each deadline, so a placeholder ends on time.
  const [now, setNow] = useState(() => Date.now());
  const sequence = useRef(0);
  // A send bb has listed is over for good: dropped in the render that sees
  // its thread, so settling or deleting that thread never brings it back.
  const pending = prunePending(stored, threads, now);
  if (pending !== stored) setPending(pending);

  useEffect(() => {
    const deadline = nextPendingDeadline(pending, now);
    if (deadline === null) return;
    const timer = setTimeout(() => setNow(Date.now()), Math.max(0, deadline - Date.now()));
    return () => clearTimeout(timer);
  }, [pending, now]);

  const onSend = useCommittedEvent((send: NewThreadSend) => {
    const at = Date.now();
    const entry: PendingNewThread = {
      id: pendingThreadId(send.composerKey, ++sequence.current),
      composerKey: send.composerKey,
      projectId: send.projectId,
      providerId: send.providerId,
      text: send.text,
      sentAt: at,
      listedAtSend: new Set(threads.map((thread) => thread.id)),
      endedAt: null,
    };
    setNow(at);
    setPending((current) => [...prunePending(current, threads, at), entry]);
  });
  const onEnd = useCommittedEvent((composerKey: string, failed: boolean) => {
    const at = Date.now();
    setNow(at);
    setPending((current) =>
      prunePending(current, threads, at).flatMap((entry) => {
        if (entry.composerKey !== composerKey || entry.endedAt !== null) return [entry];
        // A failed send leaves no thread to wait for.
        return failed ? [] : [{ ...entry, endedAt: at }];
      }),
    );
  });

  const drawn = useMemo(() => drawPendingThreads(threads, pending, now), [threads, pending, now]);
  const watcher = <NewThreadSendWatcher onSend={onSend} onEnd={onEnd} />;
  return { threads: drawn, watcher };
}

/**
 * Reports each new-thread composer's send as it starts and ends. It renders
 * nothing, and re-renders with every keystroke in any composer, which is why
 * it is its own component: the list itself only hears about sends.
 */
function NewThreadSendWatcher({
  onSend,
  onEnd,
}: {
  onSend: (send: NewThreadSend) => void;
  onEnd: (composerKey: string, failed: boolean) => void;
}) {
  const composers = useComposers();
  const tracks = useRef(new Map<string, ComposerTrack>());
  // Every render: a composer's handle stays the same object while its draft
  // and submit state change under it.
  useEffect(() => {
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
