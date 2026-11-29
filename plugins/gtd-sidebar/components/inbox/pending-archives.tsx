import { useEffect, useMemo, useRef, useState } from "react";
import {
  experimental_useThreadActions as useThreadActions,
  type PluginThreadActionTarget,
} from "@get-bb/plugin-sdk/app";
import { useCommittedEvent } from "../../hooks/use-committed-event";
import { ARCHIVE_ACTION_KEY } from "../../lib/thread-action-target";

interface ActionRequest {
  id: number;
  actionKey: string;
  thread: PluginThreadActionTarget;
}

/**
 * Runs a single action from bb's thread-action registry (Archive, Pin/Unpin,
 * Mark read/unread) for a thread outside an open row menu, such as a hover
 * button, swipe gesture, or the command palette. bb's action owns confirmation,
 * split-pane cleanup, optimistic cache writes, and the Undo toast.
 *
 * The registry binds an action to one thread through a hook, and a list must
 * not subscribe every row to it just to act on one. Each request therefore
 * mounts a transient runner that reads the requested action key, starts it
 * once, and unmounts.
 */
export function usePendingThreadActions() {
  const [requests, setRequests] = useState<readonly ActionRequest[]>([]);
  const nextId = useRef(0);
  const runAction = useCommittedEvent((thread: PluginThreadActionTarget, actionKey: string) => {
    const id = ++nextId.current;
    setRequests((current) => [...current, { id, actionKey, thread }]);
  });
  const archive = useCommittedEvent((thread: PluginThreadActionTarget) => {
    runAction(thread, ARCHIVE_ACTION_KEY);
  });
  const finish = useCommittedEvent((id: number) => {
    setRequests((current) => current.filter((request) => request.id !== id));
  });
  const runners = requests.map((request) => (
    <ThreadActionRunner key={request.id} request={request} onDone={finish} />
  ));
  return { archive, runAction, runners };
}

/** Backwards-compatible alias kept for call sites that only archive. */
export const usePendingArchives = usePendingThreadActions;

function ThreadActionRunner({
  request,
  onDone,
}: {
  request: ActionRequest;
  onDone: (id: number) => void;
}) {
  const keys = useMemo(() => [request.actionKey], [request.actionKey]);
  const [entry] = useThreadActions(request.thread, { keys });
  const started = useRef(false);
  useEffect(() => {
    // Once per request: a strict-mode remount keeps the ref.
    if (started.current) return;
    started.current = true;
    // bb's action owns everything after the start, its confirmation and Undo
    // toast included, so the runner leaves as soon as the action is running.
    if (entry !== undefined && entry.action.disabled !== true) void entry.action.run();
    onDone(request.id);
  }, [entry, onDone, request.id]);
  return null;
}
