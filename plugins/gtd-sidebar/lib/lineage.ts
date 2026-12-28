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
   * True when the walk reached the top of the family: a thread without a
   * parent, a fork, or one whose parent was deleted. False when a parent has
   * not been read or the links loop.
   */
  reachedRoot: boolean;
  /** The parent the walk stopped at because it has not been read. */
  unreadId: string | null;
}

export function lineageOf(thread: LineageThread, lookup: LineageLookup): Lineage {
  const ancestors: LineageThread[] = [];
  const seen = new Set([thread.id]);
  let parentId = effectiveParentThreadId(thread);
  while (parentId !== null) {
    if (seen.has(parentId)) return { ancestors, reachedRoot: false, unreadId: null };
    seen.add(parentId);
    const parent = lookup(parentId);
    if (parent === undefined) return { ancestors, reachedRoot: false, unreadId: parentId };
    if (parent === null) break;
    ancestors.push(parent);
    parentId = effectiveParentThreadId(parent);
  }
  return { ancestors, reachedRoot: true, unreadId: null };
}

/** The parents still to read before every one of `threads` has its whole lineage, sorted. */
export function unreadAncestorIds(
  threads: readonly LineageThread[],
  lookup: LineageLookup,
): string[] {
  const ids = new Set<string>();
  for (const thread of threads) {
    const { unreadId } = lineageOf(thread, lookup);
    if (unreadId !== null) ids.add(unreadId);
  }
  return [...ids].sort();
}
