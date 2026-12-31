import { makePluginRuntime, type PluginRuntimeHost } from "@bb-plugins/effect-bridge";
import { Effect, type Context, type Layer } from "effect";
import { onTestFinished } from "vite-plus/test";
import { surfaced } from "../plugin-api.ts";

/** A service as a plain object of promises: each effect becomes a function that runs it. */
type Promised<S> = {
  [K in keyof S]: S[K] extends Effect.Effect<infer A, infer _E, infer _R>
    ? () => Promise<A>
    : S[K] extends (...args: infer Args) => Effect.Effect<infer A, infer _E, infer _R>
      ? (...args: Args) => Promise<A>
      : S[K];
};

const quiet = () => undefined;
const QUIET: PluginRuntimeHost["log"] = { debug: quiet, info: quiet, warn: quiet, error: quiet };

/** Runs one service of `layer` the way the entry does, until the test ends or `dispose` runs. */
export async function openService<Id extends R, S extends object, R, E>(
  service: Context.Service<Id, S>,
  layer: Layer.Layer<R, E>,
  log: Partial<PluginRuntimeHost["log"]> = {},
): Promise<Promised<S> & { dispose: () => Promise<void> }> {
  let close = async () => {};
  const runtime = await makePluginRuntime(
    { log: { ...QUIET, ...log }, onDispose: (hook) => (close = async () => hook()) },
    layer,
    { drainMs: 0 },
  );
  onTestFinished(() => close());
  const run = (effect: Effect.Effect<unknown, unknown>) => runtime.run(surfaced(effect));
  const members = Object.entries(await runtime.run(service)).map(([name, member]) => [
    name,
    Effect.isEffect(member)
      ? () => run(member as Effect.Effect<unknown, unknown>)
      : typeof member === "function"
        ? (...args: unknown[]) => {
            const result: unknown = member(...args);
            return Effect.isEffect(result)
              ? run(result as Effect.Effect<unknown, unknown>)
              : result;
          }
        : member,
  ]);
  return { ...Object.fromEntries(members), dispose: () => close() };
}
