/**
 * Where a thread came from: the walk up bb's parent links.
 *
 * Settled asks it two questions, whose work a thread is and which row it
 * nests under, and both can hinge on a parent the list does not hold: one
 * archived long ago, hidden, or deleted. The walk says how far it got, so a
 * caller can tell a family's real root from a parent nobody has read yet.
 */
import type { PluginSidebarThread } from "@get-bb/plugin-sdk";
import { effectiveParentThreadId } from "./inbox.ts";

export type LineageThread = Pick<
  PluginSidebarThread,
  "id" | "parentThreadId" | "originKind" | "originPluginId"
>;

/** A thread by id: null when bb has no such thread, undefined when it has not been read. */
export type LineageLookup = (threadId: string) => LineageThread | null | undefined;

export interface Lineage {
  /** The thread's readable ancestors, parent first. */
  ancestors: readonly LineageThread[];
  /**
   * The parent the walk could not get past: one not read yet, or one that
   * loops back. Null when it reached the top of the family: a thread without
   * a parent, a fork, or one whose parent was deleted.
   */
  stoppedAt: string | null;
}

export function lineageOf(thread: LineageThread, lookup: LineageLookup): Lineage {
  const ancestors: LineageThread[] = [];
  const seen = new Set([thread.id]);
  let parentId = effectiveParentThreadId(thread);
  while (parentId !== null && !seen.has(parentId)) {
    const parent = lookup(parentId);
    if (parent === undefined) break;
    seen.add(parentId);
    if (parent !== null) ancestors.push(parent);
    parentId = parent && effectiveParentThreadId(parent);
  }
  return { ancestors, stoppedAt: parentId };
}

/** The parents still to read before every one of `threads` has its whole lineage, sorted. */
export function unreadAncestorIds(
  threads: readonly LineageThread[],
  lookup: LineageLookup,
): string[] {
  const stops = threads.map((thread) => lineageOf(thread, lookup).stoppedAt);
  return [...new Set(stops)]
    .filter((id): id is string => id !== null && lookup(id) === undefined)
    .sort();
}
