import { useEffect, useRef, useSyncExternalStore } from "react";
import {
  experimental_useRpcQuery as useRpcQuery,
  type PluginComposerApi,
} from "@get-bb/plugin-sdk/app";
import { usePickerComposer } from "../composer-handle";
import { isSideChatComposer } from "../side-chat-composer";
import { applySelection } from "../composer-settings/apply-selection";
import { CAPTAIN_PLUGIN_ID, captainProjectsContract } from "./contract";
import {
  fallbackProjectId,
  hiddenProjectIds,
  publishHiddenProjectIds,
  rememberVisibleProject,
  subscribeHiddenProjectIds,
} from "./hidden-projects";

const NO_INPUT = {};
/** BB refuses a project change while an upload, attachment copy or submit is in flight. */
export const MOVE_ATTEMPTS = 6;
export const MOVE_RETRY_MS = 500;

function wait(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
  });
}

/**
 * Moves a new-thread composer to `next`, retrying a refusal a few times: BB answers a refused
 * project change with the selection unchanged. Stops when the composer leaves the hidden
 * projects, after `attempts`, or when `signal` aborts.
 */
export async function moveOffHiddenProject(
  composer: Pick<PluginComposerApi, "setSelection">,
  next: string,
  isHidden: (projectId: string) => boolean,
  signal: AbortSignal,
  { attempts = MOVE_ATTEMPTS, retryMs = MOVE_RETRY_MS } = {},
): Promise<void> {
  for (let attempt = 1; attempt <= attempts; attempt++) {
    // oxlint-disable-next-line no-await-in-loop -- each attempt waits on the one before.
    const { applied } = await applySelection(composer, { projectId: next });
    if (signal.aborted) return;
    const landed = applied?.projectId;
    if (landed !== undefined && !isHidden(landed)) return;
    if (attempt < attempts) {
      // oxlint-disable-next-line no-await-in-loop -- the retry is paced on purpose.
      await wait(retryMs, signal);
      if (signal.aborted) return;
    }
  }
}

/**
 * In a new-thread composer, reads the Captains projects from the Captain plugin, publishes
 * them for the project picker's content script, and moves the composer off one when it lands
 * there: picked by hand, remembered by BB from an earlier thread, or opened from its route.
 * The ids cached from the last answer apply before Captain answers; a failed read keeps them.
 * A project only those cached ids hid gets the composer back once the answer leaves it out,
 * unless another was picked since. A move goes through `setSelection`, so BB also remembers it.
 */
export function useCaptainProjectGuard(): void {
  const composer = usePickerComposer();
  // A side chat stays in its parent thread's project, a Captain's included.
  const newThread = composer.scope.kind === "new-thread" && !isSideChatComposer(composer);
  const projectId = newThread ? (composer.selection?.projectId ?? null) : null;
  const query = useRpcQuery({
    contract: captainProjectsContract,
    pluginId: CAPTAIN_PLUGIN_ID,
    method: "homeProjects",
    input: NO_INPUT,
    enabled: newThread,
  });
  const answered = query.data?.projectIds;
  const cached = useSyncExternalStore(subscribeHiddenProjectIds, hiddenProjectIds);
  const hidden = answered ?? cached;
  /** The project left on the cached ids alone, and the one moved to. */
  const left = useRef<{ from: string; to: string }>(null);

  useEffect(() => {
    if (answered) publishHiddenProjectIds(answered);
  }, [answered]);

  useEffect(() => {
    if (projectId === null) return;
    const controller = new AbortController();
    const move = (to: string, off: (id: string) => boolean) => {
      void moveOffHiddenProject(composer, to, off, controller.signal);
      return () => controller.abort();
    };
    const next = fallbackProjectId(projectId, hidden);
    if (next !== null) {
      left.current = answered ? null : { from: projectId, to: next };
      return move(next, (id) => hidden.includes(id));
    }
    const { from, to } = left.current ?? {};
    if (projectId !== to && projectId !== from) left.current = null;
    else if (from && answered && projectId === to) {
      if (!hidden.includes(from)) return move(from, (id) => id === to);
      left.current = null;
    }
    rememberVisibleProject(projectId);
  }, [composer, projectId, hidden, answered]);
}
