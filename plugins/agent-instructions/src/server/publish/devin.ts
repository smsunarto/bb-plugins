import { Context, Effect, Layer } from "effect";
import { join, resolve } from "node:path";
import { composeDevinAgentsMd } from "../../core/devin-text.ts";
import { linkDevin } from "../../files/devin-links.ts";
import { Hosts } from "../hosts.ts";
import { messageOf } from "../plugin-api.ts";
import { SourceStore } from "../source/store.ts";
import { makeRuns } from "./runs.ts";
import { settling } from "./settling.ts";
import { withTurn } from "./turns.ts";
import { PublishStopped } from "./user-tier.ts";

type Options = {
  /** Null turns Devin publishing off, and then the catalog is never read for it. */
  devinDir: string | null;
  graceMs: number;
};

const make = Effect.fnUntraced(function* ({ devinDir, graceMs }: Options) {
  const store = yield* SourceStore;
  const hosts = yield* Hosts;
  const runs = yield* makeRuns;

  const publish = (folder: string) =>
    Effect.gen(function* () {
      const hostId = yield* hosts.primaryId;
      const report = yield* settling(
        (signal) =>
          linkDevin({
            sourceSkillsDir: join(store.source.sourceDir, "skills"),
            ownDir: join(store.source.pluginDir, "devin"),
            devinDir: folder,
            agentsMd: composeDevinAgentsMd(
              store.source.docs(),
              store.source.rulesState().rules,
              hostId,
            ),
            skills: store.source.publishable().map((skill) => skill.name),
            signal,
          }),
        {
          graceMs,
          abandoned: Effect.logWarning(
            "dispose: the Devin publish was still running at the deadline; letting it go",
          ),
        },
      );
      if (report.status === "synced" && report.conflicts.length > 0)
        yield* Effect.logWarning(
          `devin sync: left alone entries this plugin did not make: ${report.conflicts.join(", ")}`,
        );
    });

  return {
    /** Publishes and waits. A failure is only logged, so it never fails bb's own publishing. */
    run:
      devinDir === null
        ? Effect.void
        : Effect.suspend(() =>
            store.source.blocked() === null
              ? runs.start(withTurn(resolve(devinDir), publish(devinDir)))
              : Effect.void,
          ).pipe(
            Effect.catch((error) =>
              error instanceof PublishStopped
                ? Effect.void
                : Effect.logWarning(`devin sync: publishing failed: ${messageOf(error)}`),
            ),
          ),
    stop: runs.stop,
  };
});

/**
 * Publishes this server's share of the catalog into its own Devin config. The
 * other machines get theirs from the mirror sync. An older version of this
 * plugin takes no turn here, so a first reload onto this one can overlap it once.
 */
export class DevinPublisher extends Context.Service<
  DevinPublisher,
  Effect.Success<ReturnType<typeof make>>
>()("agent-instructions/server/DevinPublisher") {
  static readonly layer = (options: Options) => Layer.effect(DevinPublisher, make(options));
}
