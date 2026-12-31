import { Context, Effect, Layer, Predicate, Schema, Semaphore } from "effect";
import {
  changeStarredModels,
  MAX_STARRED_MODELS,
  STARRED_MODELS_TAG,
  type StarredModel,
  type StarredModelsChange,
} from "../contract/starred-models";
import { Bb } from "./bb";

const STORAGE_KEY = "starred-models";

/** A change would star more models than the list holds; nothing was stored. */
export class TooManyStarredModels extends Schema.TaggedError<TooManyStarredModels>()(
  "TooManyStarredModels",
  { message: Schema.String },
) {}

function isStarredModel(value: unknown): value is StarredModel {
  return (
    Predicate.isObject(value) &&
    Predicate.isString(value.providerId) &&
    Predicate.isString(value.model)
  );
}

/** The starred models, in the plugin's key-value storage. */
export class StarredModels extends Context.Service<
  StarredModels,
  {
    readonly list: Effect.Effect<StarredModel[]>;
    readonly change: (
      change: StarredModelsChange,
    ) => Effect.Effect<StarredModel[], TooManyStarredModels>;
  }
>()("t3-composer/server/StarredModels") {
  static readonly layer = Layer.effect(
    StarredModels,
    Effect.gen(function* () {
      const bb = yield* Bb;
      // Changes run one at a time, so two devices starring at once both keep their star.
      const writes = yield* Semaphore.make(1);

      const list = Effect.promise(() => bb.storage.kv.get<unknown>(STORAGE_KEY)).pipe(
        Effect.map((stored) => (Array.isArray(stored) ? stored.filter(isStarredModel) : [])),
      );

      const change = Effect.fnUntraced(function* (change: StarredModelsChange) {
        const current = yield* list;
        const next = changeStarredModels(current, change);
        if (next === current) return current;
        if (next.length > MAX_STARRED_MODELS)
          return yield* new TooManyStarredModels({
            message: `You can star up to ${MAX_STARRED_MODELS} models.`,
          });
        yield* Effect.promise(() => bb.storage.kv.set(STORAGE_KEY, next));
        bb.rpc.experimental_invalidate([STARRED_MODELS_TAG]);
        return [...next];
      }, writes.withPermits(1));

      return StarredModels.of({ list, change });
    }),
  );
}
