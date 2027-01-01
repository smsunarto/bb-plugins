import { Clock, Context, Effect, Layer } from "effect";
import type {
  CatalogChange,
  CatalogListing,
  FileTarget,
  PublishOutcome,
} from "../contract/catalog.ts";
import { editableText } from "../core/edit-rules.ts";
import { publishFindings, type PublishReport } from "../core/publish-findings.ts";
import { deliveredSkills } from "./delivered-skills.ts";
import { attempt, messageOf, PluginApi, Refused, within } from "./plugin-api.ts";
import { Publisher } from "./publish/publisher.ts";
import { SourceStore } from "./source/store.ts";

/** How long the editor waits for bb to list its skills before showing the check as not done. */
const SHADOW_TIMEOUT = "10 seconds";
/** How long a change waits for its publish; a slower publish keeps running in the background. */
const PUBLISH_WAIT = "15 seconds";

const make = Effect.gen(function* () {
  const bb = yield* PluginApi;
  const store = yield* SourceStore;
  const publisher = yield* Publisher;
  const { source } = store;

  const published = (report: PublishReport, at: number): PublishOutcome => ({
    ok: true,
    at,
    report,
    ...publishFindings(report, source.rulesState().rules),
  });

  function lastPublish(): PublishOutcome | null {
    const last = publisher.last();
    if (last === null) return null;
    return "error" in last
      ? { ok: false, at: last.at, error: last.error }
      : published(last.report, last.at);
  }

  /** A publish, or why it did not finish while the caller could wait. */
  const publish = publisher.run.pipe(
    within(PUBLISH_WAIT, "Publishing"),
    Effect.matchEffect({
      onSuccess: (report) => Effect.map(Clock.currentTimeMillis, (at) => published(report, at)),
      onFailure: (error) =>
        Effect.map(Clock.currentTimeMillis, (at): PublishOutcome => ({
          ok: false,
          at,
          error:
            "_tag" in error && error._tag === "TimedOut"
              ? `${error.message}; it continues in the background`
              : messageOf(error),
        })),
    }),
  );

  /** The skills bb delivers from plugins or its built-ins, by name, with their owner. */
  const owners = attempt(() => deliveredSkills(bb)).pipe(
    within(SHADOW_TIMEOUT, "Listing skills"),
    Effect.map((delivered) => delivered.owners),
  );

  return {
    catalog: Effect.map(store.refresh, (): CatalogListing => ({
      ...source.listing(),
      published: lastPublish(),
    })),

    catalogShadows: owners.pipe(
      Effect.map((found) => ({
        checked: true as const,
        shadows: source.publishable().flatMap(({ name }) => {
          const owner = found.get(name);
          return owner === undefined ? [] : [{ name, owner }];
        }),
      })),
      Effect.catch((error) => Effect.succeed({ checked: false as const, error: messageOf(error) })),
    ),

    catalogFile: Effect.fnUntraced(function* (target: FileTarget) {
      const file = yield* attempt(() => source.readFile(target));
      if (file === null && "doc" in target)
        return yield* new Refused({
          message: "This doc is not in the catalog; it may have been deleted.",
        });
      // A missing skill file opens empty, and saving creates it.
      if (file === null) return { content: "", sha256: null, size: 0, executable: false };
      return {
        content: editableText(file.bytes),
        sha256: file.sha256,
        size: file.bytes.length,
        executable: file.executable,
      };
    }),

    /** Applies an edit and publishes it. */
    changeCatalog: Effect.fnUntraced(function* (change: CatalogChange) {
      if (change.op === "createSkill") {
        const name = change.name.trim();
        // A failed check never blocks a new skill.
        const owner = (yield* Effect.orElseSucceed(owners, () => new Map<string, string>())).get(
          name,
        );
        if (owner !== undefined)
          return {
            outcome: "invalid" as const,
            errors: [`${name} would hide the ${name} skill from ${owner}; pick another name`],
          };
      }
      const result = yield* store.change(change);
      return result.outcome === "saved" ? { ...result, published: yield* publish } : result;
    }),

    publishCatalog: Effect.andThen(store.reload, publish),
  };
});

/** The skills and global docs, as the page and the CLI read and edit them. */
export class Catalog extends Context.Service<Catalog, Effect.Success<typeof make>>()(
  "agent-instructions/server/Catalog",
) {
  static readonly layer = Layer.effect(Catalog, make);
}
