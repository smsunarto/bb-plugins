import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { Clock, Context, Effect, Layer } from "effect";
import type { PublishReport } from "../../core/publish-findings.ts";
import { messageOf, PluginApi } from "../plugin-api.ts";
import { SourceStore } from "../source/store.ts";
import { makeRuns } from "./runs.ts";
import { settling } from "./settling.ts";
import { withTurn } from "./turns.ts";
import { pluginFolder, publish, type PublishSource } from "./user-tier.ts";

type LastPublish = { at: number; report: PublishReport } | { at: number; error: string };

/**
 * Publishes the catalog into bb's user tier, one run at a time, each reading
 * the catalog as it is when its turn comes. Instances on the same data dir
 * share the turns, so a reload's boot publish starts only after the old
 * instance's run has ended, or been let go, and the newest catalog lands last.
 */
export const makePublisher = Effect.fnUntraced(function* (
  bb: Pick<BbPluginApi, "server" | "pluginId">,
  source: PublishSource,
  { graceMs }: { graceMs: number },
) {
  const dataDir = bb.server.experimental_dataDir;
  const runs = yield* makeRuns;
  let last: LastPublish | null = null;
  const finished = (outcome: { report: PublishReport } | { error: string }) =>
    Effect.map(Clock.currentTimeMillis, (at) => {
      last = { at, ...outcome };
    });
  return {
    /** Queues a publish and waits for it. */
    run: runs.start(
      withTurn(
        pluginFolder(dataDir, bb.pluginId),
        settling((signal) => publish(dataDir, bb.pluginId, source, signal), {
          graceMs,
          abandoned: Effect.logWarning(
            `publish: a run was still going ${graceMs} ms after the plugin began shutting down; letting it go`,
          ),
        }).pipe(
          Effect.tap((report) => finished({ report })),
          Effect.tapError((error) => finished({ error: messageOf(error) })),
        ),
      ),
    ),
    /** The latest finished publish since this plugin loaded; a stopped one does not count. */
    last: () => last,
    stop: runs.stop,
  };
});

export class Publisher extends Context.Service<
  Publisher,
  Effect.Success<ReturnType<typeof makePublisher>>
>()("agent-instructions/server/Publisher") {
  static readonly layer = (options: { graceMs: number }) =>
    Layer.effect(
      Publisher,
      Effect.gen(function* () {
        const store = yield* SourceStore;
        return yield* makePublisher(yield* PluginApi, store.source, options);
      }),
    );
}
