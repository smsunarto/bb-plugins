import { useLayoutEffect, useMemo } from "react";
import { experimental_usePluginId as usePluginId } from "@get-bb/plugin-sdk/app";
import { NO_INPUT, readStoredJson, removeStoredKey, writeStoredJson } from "./collapsed-storage.ts";
import { useCaptainQuery } from "./rpc-hooks.ts";

// Keep the owner so an archived Captain invalidates its crew's hints even
// before their individual crewOf reads resolve. Hints never authorize a read.
type Hint = [threadId: string, captainId: string];

export function useHeaderHintsKey() {
  return `${usePluginId()}:header-hints`;
}

function save(key: string, next: Hint[]) {
  if (next.length) writeStoredJson(key, next);
  else removeStoredKey(key);
}

function hints(key: string): Hint[] {
  return readStoredJson(
    key,
    (raw) =>
      Array.isArray(raw)
        ? raw.filter(
            (entry): entry is Hint =>
              Array.isArray(entry) &&
              entry.length === 2 &&
              typeof entry[0] === "string" &&
              typeof entry[1] === "string",
          )
        : [],
    [],
  );
}

/** Drop the hint before paint as soon as either membership read rules it out. */
export function useHeaderHint(
  threadId: string,
  captains: readonly string[] | undefined,
  captainId: string | null | undefined,
) {
  const key = useHeaderHintsKey();
  const pending = captainId === undefined;
  const owner = pending ? hints(key).find(([id]) => id === threadId)?.[1] : undefined;
  const lostOwner = owner !== undefined && captains !== undefined && !captains.includes(owner);
  useLayoutEffect(() => {
    if (captainId !== undefined || lostOwner) rememberHeader(key, threadId, captainId ?? null);
  }, [key, threadId, captainId, lostOwner]);
  return owner !== undefined && !lostOwner;
}

/** Whether the thread is a live Captain, or was when this browser last knew, until the list is read. */
export function useIsCaptain(
  threadId: string | null,
  captains: readonly string[] | undefined,
): boolean {
  const key = useHeaderHintsKey();
  const missing = captains === undefined;
  const remembered = useMemo(
    () => missing && hints(key).some(([, owner]) => owner === threadId),
    [key, missing, threadId],
  );
  return threadId !== null && (captains?.includes(threadId) ?? remembered);
}

function rememberHeader(key: string, threadId: string, captainId: string | null) {
  const current = hints(key);
  if ((current.find(([id]) => id === threadId)?.[1] ?? null) === captainId) return;
  const next = current.filter(([id]) => id !== threadId);
  if (captainId) next.push([threadId, captainId]);
  save(key, next);
}

/**
 * Reconcile the hints with the sidebar's existing membership reads: each live Captain is
 * remembered, opened here before or not, and threads that left are dropped. Missing keys are pending.
 */
export function reconcileHeaders(
  key: string,
  captains: ReadonlySet<string>,
  crewOf: Readonly<Record<string, string | null>>,
) {
  const current = hints(key);
  const next = current.filter(
    ([threadId, owner]) =>
      captains.has(threadId) || (captains.has(owner) && crewOf[threadId] !== null),
  );
  const known = new Set(next.map(([threadId]) => threadId));
  const added = [...captains].filter((id) => !known.has(id));
  if (next.length === current.length && added.length === 0) return;
  save(key, [...next, ...added.map((id): Hint => [id, id])]);
}

/**
 * Whether a Captain's own tabs show on a thread: only on a live Captain's, by one shared, cached
 * read of the ids. bb closes a panel whose tab is hidden, and takes the first answer for the last,
 * so until the ids are read this answers from what the browser last knew of the thread.
 */
export function useOnCaptain({ threadId }: { threadId: string }): boolean {
  return useIsCaptain(threadId, useCaptainQuery("captains", NO_INPUT).data?.ids);
}
