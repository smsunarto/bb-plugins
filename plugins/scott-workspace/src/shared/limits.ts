// How much one write may change, enforced the same way by the server (contract.ts) and checked by the page before it
// applies anything (renderer/src/data.ts). Counting tasks rather than ops keeps one bulk action's limit the same
// whether it sends one op naming 401 tasks or 401 ops naming one each.
import { opDeps, type Op } from "./ops";

/**
 * How many revisions a used client write id is remembered for (server/docs.ts): an id made from a read older than that
 * is refused, and the refusal says so (server/lib.ts ReplayRefused).
 */
export const WRITES_KEPT = 50_000;

/** The most tasks one write may change. */
export const TASK_LIMIT = 400;

/** The most documents one undo may put back: what one tag rename or project delete can reach. */
export const RESTORE_LIMIT = 10_000;

/**
 * The ops as they run: each op naming the same task twice names it once. The limit counts and the server runs this
 * form, so a repeated id costs no more work than it's counted for.
 */
export function distinctOps<T extends Op>(ops: readonly T[]): T[] {
  return ops.map((op) =>
    "ids" in op && Array.isArray(op.ids) ? { ...op, ids: [...new Set(op.ids)] } : op,
  );
}

/** Whether a write is within the limit: at most TASK_LIMIT tasks named, and at most TASK_LIMIT ops of work. */
export const withinTaskLimit = (ops: readonly Op[]): boolean =>
  ops.length <= TASK_LIMIT && tasksTouched(distinctOps(ops)) <= TASK_LIMIT;

/** The distinct tasks a list of ops names. */
export function tasksTouched(ops: readonly Op[]): number {
  const ids = new Set<string>();
  for (const op of ops) {
    for (const id of opDeps(op).tasks) ids.add(id);
    if (op.kind === "createTask") ids.add(op.id ?? `new:${ids.size}`);
  }
  return ids.size;
}
