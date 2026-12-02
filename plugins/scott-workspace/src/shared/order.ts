// The one order documents fall into when nothing else separates them: oldest first, then by id. The store reads tables
// in this order (Docs.all), and every merge and list sort ends on it, so two windows that reached the same documents by
// different paths (a snapshot, a run of changes, an undo) list ties the same way.

/** Compares two documents by creation time, then id. */
export const byCreation = (
  a: { _creationTime: number; _id: string },
  b: { _creationTime: number; _id: string },
): number => a._creationTime - b._creationTime || (a._id < b._id ? -1 : a._id > b._id ? 1 : 0);

/** Tags and projects: by their place, then by creation. */
export const byOrder = <T extends { order: number; _creationTime: number; _id: string }>(
  a: T,
  b: T,
): number => a.order - b.order || byCreation(a, b);
