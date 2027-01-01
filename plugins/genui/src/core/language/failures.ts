// How evaluation fails: in one component, for the whole UI, or not yet.
import type { Pos } from "./diagnostics";

export abstract class EvalFailure extends Error {
  constructor(
    readonly pos: Pos,
    message: string,
  ) {
    super(message);
  }
}

/** A problem local to one component: it becomes an Error node, siblings still render. */
export class RuntimeError extends EvalFailure {}

/** A resource limit: evaluation stops. */
export class LimitError extends EvalFailure {}

/**
 * A `Load` whose file is still being read. It travels like a RuntimeError, so
 * whatever used the value waits too, but the component becomes a Loading
 * placeholder instead of an Error, and it is no diagnostic.
 */
export class LoadPending extends RuntimeError {
  constructor(
    pos: Pos,
    readonly path: string,
  ) {
    super(pos, `Loading ${path}…`);
  }
}
