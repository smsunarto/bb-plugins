import { Context, Effect, FiberHandle, Layer } from "effect";
import { z } from "zod";
import { isNotFound } from "../core/not-found.ts";
import { attempt, messageOf, PluginApi } from "./plugin-api.ts";
import { SourceStore } from "./source/store.ts";
import { Targets } from "./targets.ts";

const KNOWN_KEY = "known-targets";
const namesById = z.record(z.string(), z.string());
const knownSchema = z.object({ hosts: namesById, projects: namesById });
type Key = "hosts" | "projects";

const KINDS = { hosts: "machine", projects: "project" } as const;

const make = Effect.gen(function* () {
  const bb = yield* PluginApi;
  const store = yield* SourceStore;
  const targets = yield* Targets;
  const checking = yield* FiberHandle.make<void, never>();

  const remove = Effect.fnUntraced(function* (key: Key, id: string, name: string) {
    const reason = `Its only ${KINDS[key]}, ${name}, was removed`;
    const deleted = yield* store.removeTarget(key, id, reason);
    if (deleted.length > 0)
      yield* Effect.logInfo(
        `${name} was removed, so ${deleted.length} rule(s) went to Recently deleted`,
      );
  });

  const isGone = (key: Key, id: string): Effect.Effect<boolean> =>
    attempt<unknown>(() =>
      key === "hosts" ? bb.sdk.hosts.get({ hostId: id }) : bb.sdk.projects.get({ projectId: id }),
    ).pipe(
      Effect.as(false),
      Effect.catch(({ cause }) => Effect.succeed(isNotFound(cause))),
    );

  const check = Effect.gen(function* () {
    if (store.source.blocked() !== null) return;
    const before = knownSchema.safeParse(yield* attempt(() => bb.storage.kv.get(KNOWN_KEY)))
      .data ?? { hosts: {}, projects: {} };
    const now = yield* targets.list;
    const next = { hosts: { ...before.hosts }, projects: { ...before.projects } };
    for (const key of ["hosts", "projects"] as const) {
      const listed = new Set(now[key].map(({ id }) => id));
      for (const [id, name] of Object.entries(before[key])) {
        if (listed.has(id) || !(yield* isGone(key, id))) continue;
        yield* remove(key, id, name);
        delete next[key][id];
      }
      for (const { id, name } of now[key]) next[key][id] = name;
    }
    if (JSON.stringify(next) !== JSON.stringify(before))
      yield* attempt(() => bb.storage.kv.set(KNOWN_KEY, next));
  });

  return {
    /** Starts comparing the names seen earlier with bb's lists, unless a check is under way. */
    check: check.pipe(
      Effect.catch((error) =>
        Effect.logWarning(`could not check for removed machines: ${messageOf(error)}`),
      ),
      (logged) => FiberHandle.run(checking, logged, { onlyIfMissing: true }),
      Effect.asVoid,
    ),

    /** bb said that it removed a machine. */
    hostRemoved: ({ id, name }: { id: string; name: string }) =>
      remove("hosts", id, name).pipe(
        Effect.catch((error) =>
          Effect.logWarning(`could not take ${name} out of the rules: ${messageOf(error)}`),
        ),
      ),
  };
});

/**
 * Takes removed machines and projects out of the rules. bb announces a removed machine; for a
 * project, and for either while this plugin was off, the names seen earlier are compared with
 * bb's lists. Only an id seen before that bb now answers 404 for counts as removed, so an
 * outage, or an id from another bb, never changes a rule.
 */
export class RemovedTargets extends Context.Service<RemovedTargets, Effect.Success<typeof make>>()(
  "agent-instructions/server/RemovedTargets",
) {
  static readonly layer = Layer.effect(RemovedTargets, make);
}
