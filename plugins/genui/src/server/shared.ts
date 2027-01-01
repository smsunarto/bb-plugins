/**
 * Work several callers want once: the first caller starts it in a fiber the
 * plugin owns, and later callers with the same key join it until it ends. A
 * caller that stops waiting stops only its own wait. Unloading the plugin
 * interrupts whatever still runs.
 */
import { Clock, Context, Effect, Fiber, FiberMap, Layer, Option } from "effect";
import { LruMap } from "../core/kit/lru";

export class SharedWork extends Context.Service<
  SharedWork,
  {
    /** Joins the work running under `key`, or starts it. */
    readonly share: <A, E>(key: string, work: Effect.Effect<A, E>) => Effect.Effect<A, E>;
    /** Runs `work` once and keeps its answer. A failure is forgotten, so the next caller tries again. */
    readonly keep: <A, E>(key: string, work: Effect.Effect<A, E>) => Effect.Effect<A, E>;
    /** Waits out the work running under `key`, if any, however it ends. */
    readonly settled: (key: string) => Effect.Effect<void>;
  }
>()("genui/server/SharedWork") {
  static readonly layer = Layer.effect(
    SharedWork,
    Effect.gen(function* () {
      const running = yield* FiberMap.make<string, unknown, unknown>();
      const start = yield* FiberMap.runtime(running)<never>();
      const kept = new Map<string, { readonly value: unknown }>();
      // Looking up and starting is one synchronous step: no second fiber can start between them.
      const share = <A, E>(key: string, work: Effect.Effect<A, E>) =>
        Effect.suspend(() => {
          const current = FiberMap.getUnsafe(running, key);
          const fiber = Option.isSome(current) ? current.value : start(key, work);
          return Fiber.join(fiber as Fiber.Fiber<A, E>);
        });
      const keep = <A, E>(key: string, work: Effect.Effect<A, E>) =>
        Effect.suspend(() => {
          const known = kept.get(key);
          if (known !== undefined) return Effect.succeed(known.value as A);
          return share(
            key,
            Effect.tap(work, (value) => Effect.sync(() => kept.set(key, { value }))),
          );
        });
      const settled = (key: string) =>
        Effect.suspend(() => {
          const current = FiberMap.getUnsafe(running, key);
          return Option.isSome(current) ? Effect.asVoid(Fiber.await(current.value)) : Effect.void;
        });
      return SharedWork.of({ share, keep, settled });
    }),
  );
}

/**
 * Reads whose answers are reused for `ttlMs`, counted from when each was asked
 * for, keeping the `max` keys used last. `read` is given the answer it
 * replaces, to fall back on.
 */
export const recentReads = <A, E>(options: {
  readonly name: string;
  readonly ttlMs: number;
  readonly max: number;
  readonly read: (key: string, last: A | undefined) => Effect.Effect<A, E>;
}): Effect.Effect<(key: string) => Effect.Effect<A, E>, never, SharedWork> =>
  Effect.map(SharedWork, ({ share }) => {
    const answers = new LruMap<string, { readonly at: number; readonly value: A }>(options.max);
    return (key) =>
      Effect.flatMap(Clock.currentTimeMillis, (at) => {
        const held = answers.get(key);
        if (held !== undefined && at - held.at < options.ttlMs) return Effect.succeed(held.value);
        return share(
          `${options.name}:${key}`,
          Effect.tap(options.read(key, held?.value), (value) =>
            Effect.sync(() => answers.set(key, { at, value })),
          ),
        );
      });
  });
