/**
 * The one place Effect meets the Plugin SDK. bb's handlers enter through
 * `entry`, which bb's unload drains; code that is already inside a handler and
 * still promise-based, such as a CLI command, runs effects with `run`.
 */
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { makePluginRuntime, type PluginRuntime } from "@bb-plugins/effect-bridge";
import { Cause, Context, Effect, Exit, Fiber, FiberSet, Layer } from "effect";

/** Runs one effect for promise-based code and rejects with its original error. */
export type Run = <A, E>(effect: Effect.Effect<A, E>, signal?: AbortSignal) => Promise<A>;

/** Starts work in a fiber that ends with the plugin, for work several callers share. */
export type Fork = <A, E>(effect: Effect.Effect<A, E>) => Fiber.Fiber<A, E>;

/** Fibers no single caller owns: shared reads, coalesced passes and watches. */
export class Shared extends Context.Service<Shared, Fork>()("captain/server/Shared") {
  static readonly layer = Layer.effect(
    Shared,
    Effect.gen(function* () {
      const fibers = yield* FiberSet.make<unknown, unknown>();
      const start = yield* FiberSet.runtime(fibers)<never>();
      return Shared.of((effect) => start(effect));
    }),
  );
}

export type Runtime = {
  /** For RPC handlers and hooks. An unload waits for these; a CLI command uses `run`. */
  entry: PluginRuntime<Shared>["run"];
  service: PluginRuntime<Shared>["service"];
  /** Work nobody waits for; a failure is logged. */
  spawn: PluginRuntime<Shared>["fork"];
  run: Run;
  fork: Fork;
};

/**
 * A command that has begun finishes even when its plugin instance unloads
 * meanwhile, as long as bb lets it, so `run` neither refuses nor interrupts
 * then: half a switch or half a dispatch is worse than a late one, and the
 * locks in `locks.ts` keep the next instance out until it is done.
 */
export const runWith =
  (context: Context.Context<never>): Run =>
  async (effect, signal) => {
    signal?.throwIfAborted();
    const exit = await Effect.runPromiseExitWith(context)(effect, signal ? { signal } : undefined);
    if (Exit.isSuccess(exit)) return exit.value;
    if (signal?.aborted && Cause.hasInterruptsOnly(exit.cause)) throw signal.reason;
    throw Cause.squash(exit.cause);
  };

/** For effects that need no service, in code with a promise-based interface of its own. */
export const run = runWith(Context.empty());

export async function captainRuntime(bb: Pick<BbPluginApi, "log" | "onDispose">): Promise<Runtime> {
  const plugin = await makePluginRuntime(bb, Shared.layer);
  const context = await plugin.run(Effect.context<Shared>());
  return {
    entry: plugin.run,
    service: plugin.service,
    spawn: plugin.fork,
    run: runWith(context),
    fork: Context.get(context, Shared),
  };
}
