import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import {
  experimental_useRpcQuery as useRpcQuery,
  type PluginComposerApi,
} from "@get-bb/plugin-sdk/app";
import { usePickerComposer } from "../composer/composer-handle";
import { isSideChatComposer } from "../composer/side-chat-composer";
import { applySelection } from "../composer/apply-selection";
import { CAPTAIN_PLUGIN_ID, captainProjectsContract } from "../../contract/captain";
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
 * projects, after `attempts`, or when `signal` aborts. Resolves to whether it landed on `next`.
 */
export async function moveOffHiddenProject(
  composer: Pick<PluginComposerApi, "setSelection">,
  next: string,
  isHidden: (projectId: string) => boolean,
  signal: AbortSignal,
  { attempts = MOVE_ATTEMPTS, retryMs = MOVE_RETRY_MS } = {},
): Promise<boolean> {
  for (let attempt = 1; attempt <= attempts; attempt++) {
    // oxlint-disable-next-line no-await-in-loop -- each attempt waits on the one before.
    const { applied } = await applySelection(composer, { projectId: next });
    const landed = applied?.projectId;
    if (landed === next) return true;
    if (signal.aborted || (landed !== undefined && !isHidden(landed))) return false;
    if (attempt < attempts) {
      // oxlint-disable-next-line no-await-in-loop -- the retry is paced on purpose.
      await wait(retryMs, signal);
      if (signal.aborted) return false;
    }
  }
  return false;
}

interface Trip {
  from: string;
  to: string;
  /** Whether it is being taken back. */
  returning?: boolean;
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
  /** A move made on the cached ids alone, until it is taken back or stands. */
  const trip = useRef<Trip>(null);
  /** The last such move to land. The answer may come first, and only a landed one is taken back. */
  const [landed, setLanded] = useState<Trip | null>(null);

  useEffect(() => {
    if (answered) publishHiddenProjectIds(answered);
  }, [answered]);

  useEffect(() => {
    if (projectId === null) return;
    const controller = new AbortController();
    const move = (to: string, off: (id: string) => boolean) =>
      moveOffHiddenProject(composer, to, off, controller.signal);
    const stop = () => controller.abort();
    const next = fallbackProjectId(projectId, hidden);
    if (next !== null) {
      const leaving: Trip | null = answered ? null : { from: projectId, to: next };
      trip.current = leaving;
      void move(next, (id) => hidden.includes(id)).then((there) => {
        if (trip.current === leaving) trip.current = there ? leaving : null;
        if (there) setLanded(leaving);
        return there;
      });
      return stop;
    }
    const last = trip.current;
    const away = last !== null && last === landed && projectId === last.to;
    if (away && answered && !hidden.includes(last.from)) {
      last.returning = true;
      void move(last.from, (id) => id === last.to);
      return stop;
    }
    // The answer agrees with it, it was taken back, or another project was picked since.
    if ((away && answered) || (projectId === last?.from ? last.returning : projectId !== last?.to))
      trip.current = null;
    rememberVisibleProject(projectId);
  }, [composer, projectId, hidden, answered, landed]);
}
