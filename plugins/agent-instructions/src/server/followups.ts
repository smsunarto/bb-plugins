import { Context, Effect, FiberHandle, FiberSet, Layer } from "effect";
import { publishFindings } from "../core/publish-findings.ts";
import { messageOf, PluginApi } from "./plugin-api.ts";
import { DevinPublisher } from "./publish/devin.ts";
import { Publisher } from "./publish/publisher.ts";
import { PublishStopped } from "./publish/user-tier.ts";
import { SourceStore, type SourceChangeEvent } from "./source/store.ts";
import { MirrorSync } from "./sync/mirror-sync.ts";

/** Lets a burst of edits here, such as typing in a rule, reach the other machines as one. */
const LOCAL_SYNC_DEBOUNCE = "1500 millis";

const make = Effect.gen(function* () {
  const bb = yield* PluginApi;
  const store = yield* SourceStore;
  const publisher = yield* Publisher;
  const devin = yield* DevinPublisher;
  const sync = yield* MirrorSync;
  const fork = yield* FiberSet.makeRuntime<never>();
  const debounce = yield* FiberHandle.makeRuntime<never>();

  /** Publishes the catalog and only logs what comes of it. */
  const publish = publisher.run.pipe(
    Effect.flatMap((report) => {
      const { problems, warnings } = publishFindings(report, store.source.rulesState().rules);
      return Effect.forEach(
        [...problems, ...warnings],
        (finding) => Effect.logWarning(`publish: ${finding}`),
        { discard: true },
      );
    }),
    Effect.catch((error) =>
      // Unloading stopped it on purpose; the next instance publishes.
      error instanceof PublishStopped
        ? Effect.void
        : Effect.logError(`publishing the catalog failed: ${messageOf(error)}`),
    ),
  );

  function follow(event: SourceChangeEvent): void {
    const { catalogChanged, rulesChanged, revision, rulesRevision } = event;
    if (catalogChanged || rulesChanged)
      bb.realtime.publish("sourceChanged", { revision, rulesRevision });
    if (store.source.blocked() !== null) return;
    if (catalogChanged || rulesChanged) fork(devin.run);
    if (event.reason === "local") {
      // Whoever made the edit publishes it and waits for that.
      debounce(Effect.andThen(Effect.sleep(LOCAL_SYNC_DEBOUNCE), sync.syncAll()));
      return;
    }
    if (catalogChanged) fork(publish);
    fork(sync.syncAll({ except: event.originHostId }));
  }
  store.onChange(follow);

  return {
    /** Publishes everywhere this server publishes to, and waits. Never fails. */
    publishAll: Effect.all([publish, devin.run], { concurrency: "unbounded", discard: true }),
  };
});

/** What each change in the source folder sets off: open pages, publishing, and the mirrors. */
export class Followups extends Context.Service<Followups, Effect.Success<typeof make>>()(
  "agent-instructions/server/Followups",
) {
  static readonly layer = Layer.effect(Followups, make);
}
