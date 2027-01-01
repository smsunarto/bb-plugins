/**
 * Turns at a folder that publishing writes to: one publish at a time, across
 * every instance of this plugin in the process. bb loads a reload's new
 * instance before it disposes the old one, and imports a fresh copy of this
 * module to do it, so the turns live on `globalThis`; a semaphore, in a
 * runtime or in module scope, would let the two instances overlap.
 */
import { Effect } from "effect";

/** Other versions of this plugin read the same key: keep it a bare `Map<folder, Promise>`. */
const PUBLISH_CHAINS = Symbol.for("bb-plugins.agent-instructions.publish-chains");
type PublishChains = Map<string, Promise<unknown>>;

function publishChains(): PublishChains {
  const scope = globalThis as { [PUBLISH_CHAINS]?: PublishChains };
  return (scope[PUBLISH_CHAINS] ??= new Map());
}

const ignore = () => undefined;

/**
 * Queues behind every turn already taken on `folder`. The turn ends for those
 * behind it only once the ones ahead have ended too, so ending a turn that
 * never came up lets nobody jump the queue.
 */
function takeTurn(folder: string): { ahead: Promise<unknown>; end: () => void } {
  const chains = publishChains();
  // Another version's promise may reject; its turn has ended all the same.
  const ahead = Promise.resolve(chains.get(folder)).then(ignore, ignore);
  const { promise: ended, resolve: end } = Promise.withResolvers<void>();
  const tail = ahead.then(() => ended);
  chains.set(folder, tail);
  void tail.then(() => {
    if (chains.get(folder) === tail) chains.delete(folder);
    return undefined;
  });
  return { ahead, end };
}

/** Runs `use` alone on `folder`. Interrupting it while it waits gives up its turn. */
export const withTurn = <A, E, R>(
  folder: string,
  use: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> =>
  Effect.acquireUseRelease(
    Effect.sync(() => takeTurn(folder)),
    // The wait belongs here: `acquire` cannot be interrupted.
    ({ ahead }) =>
      Effect.andThen(
        Effect.promise(() => ahead),
        use,
      ),
    ({ end }) => Effect.sync(end),
  );

/** Test seam: resolves once every turn taken on `folder` so far, by any instance, has ended. */
export const turnsEnded = async (folder: string): Promise<void> => {
  await publishChains().get(folder);
};
