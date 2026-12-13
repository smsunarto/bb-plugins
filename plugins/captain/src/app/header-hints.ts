import { useLayoutEffect } from "react";
import { experimental_usePluginId as usePluginId } from "@get-bb/plugin-sdk/app";
import { readStoredJson, removeStoredKey, writeStoredJson } from "./collapsed-storage.ts";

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

function rememberHeader(key: string, threadId: string, captainId: string | null) {
  const current = hints(key);
  if ((current.find(([id]) => id === threadId)?.[1] ?? null) === captainId) return;
  const next = current.filter(([id]) => id !== threadId);
  if (captainId) next.push([threadId, captainId]);
  save(key, next);
}

/** Reconcile closed threads from the sidebar's existing membership reads. Missing keys are pending. */
export function pruneHeaders(
  key: string,
  captains: ReadonlySet<string>,
  crewOf: Readonly<Record<string, string | null>>,
) {
  const current = hints(key);
  const next = current.filter(
    ([threadId, owner]) =>
      captains.has(threadId) || (captains.has(owner) && crewOf[threadId] !== null),
  );
  if (next.length === current.length) return;
  save(key, next);
}
