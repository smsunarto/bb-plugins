// What Changes and Commits first showed in a reply, kept in the plugin's
// database so an old reply keeps meaning what it meant. Keyed by the thread, the reply's
// block (the runtime's `blockKey`) and the request, so a block that streamed
// through `Changes()` before settling on `Changes("uncommitted")` never shows
// one as the other.
import { createHash } from "node:crypto";
import { Context, Effect, Layer } from "effect";
import { z } from "zod";
import { changesViewSchema, commitsViewSchema } from "../../contract/project";
import type {
  ChangesView,
  CommitsView,
  FilePatch,
  ProjectRequest,
} from "../../core/components/project/project";
import { attempt, Bb, CallFailed } from "../bb";
import { Database } from "../database";
import { SharedWork } from "../shared";
import type { ProjectFailed } from "./failure";

/** What one kept view may take, patches included. */
export const SNAPSHOT_BYTES = 240_000;

/** One file's patch larger than this is not kept: it would crowd out every other file's. */
export const PATCH_BYTES = 96_000;

const VERSION = 1;

/** A kept view, with what it is a view of. */
const envelopeOf = <V extends ChangesView | CommitsView>(
  kind: string,
  threadId: string,
  view: z.ZodType<V>,
) =>
  z
    .object({
      v: z.literal(VERSION),
      kind: z.literal(kind),
      threadId: z.literal(threadId),
      view,
    })
    .transform((row) => row.view);

/** Counts a read that begins now, and answers its number: a later read's is higher, in every copy of the plugin. */
const CLAIM = `INSERT INTO snapshots (key, claimed) VALUES (?, 1)
  ON CONFLICT (key) DO UPDATE SET claimed = claimed + 1 RETURNING claimed`;
/** Keeps a read's view, unless a read that began later kept its own first. */
const KEEP = "UPDATE snapshots SET body = ?, kept = ? WHERE key = ? AND (kept IS NULL OR kept < ?)";

export function snapshotKey(threadId: string, blockKey: string, request: ProjectRequest): string {
  const digest = createHash("sha256")
    .update(JSON.stringify([blockKey, request]))
    .digest("base64url")
    .slice(0, 32);
  return `snapshot:${threadId}:${digest}`;
}

/** What a value takes when kept, as counted against SNAPSHOT_BYTES. */
export function bytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value));
}

/**
 * `view` cut to what fits in one kept view: every file's row if they fit
 * (else the first ones, marked truncated), then whole patches in file order
 * while they fit. A file whose patch isn't kept says so when opened.
 */
export function fitChanges(
  view: ChangesView,
  patches: readonly FilePatch[],
  maxBytes = SNAPSHOT_BYTES,
): ChangesView {
  let used = bytes({ ...view, files: [], patches: [] });
  let files = view.files;
  let listTruncated = view.listTruncated;
  let fileBytes = 0;
  for (let index = 0; index < view.files.length; index++) {
    const size = bytes(view.files[index]) + 1;
    if (used + fileBytes + size > maxBytes) {
      files = view.files.slice(0, index);
      listTruncated = true;
      break;
    }
    fileBytes += size;
  }
  used += fileBytes;
  const byPath = new Map(patches.map((patch) => [patch.path, patch]));
  const kept: FilePatch[] = [];
  for (const file of files) {
    const patch = byPath.get(file.path);
    if (patch === undefined) continue;
    const size = bytes(patch) + 1;
    if (size > PATCH_BYTES || used + size > maxBytes) continue;
    kept.push(patch);
    used += size;
  }
  return { ...view, files, listTruncated, patches: kept, livePatches: false, stored: true };
}

/** Reads one kind of view through its kept copy. */
export type KeptView<V> = (request: {
  readonly key: string;
  readonly threadId: string;
  /** Read again and replace what was kept. */
  readonly refresh: boolean;
  readonly live: Effect.Effect<V, ProjectFailed | CallFailed>;
}) => Effect.Effect<V, ProjectFailed | CallFailed>;

export class Snapshots extends Context.Service<
  Snapshots,
  { readonly changes: KeptView<ChangesView>; readonly commits: KeptView<CommitsView> }
>()("genui/server/Snapshots") {
  /**
   * Cold reads of one block share one read. A refresh starts at once, even while
   * a slow read is under way. Of two reads, the one that began last is kept,
   * whichever finishes last, also while a reload has two copies of the plugin
   * running: the number a read claims as it begins is compared in the same
   * statement that writes its view.
   */
  static readonly layer = Layer.effect(
    Snapshots,
    Effect.gen(function* () {
      const { kv } = (yield* Bb).storage;
      const { use } = yield* Database;
      const { share } = yield* SharedWork;
      /** The newest read under way per key, which cold reads join. */
      const newest = new Map<string, number>();
      let started = 0;

      const kept = <V extends ChangesView | CommitsView>(
        kind: string,
        view: z.ZodType<V>,
      ): KeptView<V> => {
        const saved = Effect.fnUntraced(
          function* (key: string, threadId: string) {
            const row = yield* use((db) =>
              db
                .prepare<[string], { body: string | null }>(
                  "SELECT body FROM snapshots WHERE key = ?",
                )
                .get(key),
            );
            const body = row?.body ?? null;
            // Views kept before this table are in bb's key-value rows.
            const envelope = yield* body === null
              ? attempt(() => kv.get(key))
              : Effect.try({ try: (): unknown => JSON.parse(body), catch: CallFailed.from });
            return envelopeOf(kind, threadId, view).safeParse(envelope).data ?? null;
          },
          Effect.orElseSucceed(() => null),
        );
        /** What the database can't do costs the kept copy, not the answer. */
        const unlessBroken = <A>(work: Effect.Effect<A, CallFailed>, otherwise: A) =>
          work.pipe(
            Effect.catch(({ message }) =>
              Effect.as(Effect.logWarning(`could not keep a ${kind} view: ${message}`), otherwise),
            ),
          );
        return ({ key, threadId, refresh, live }) =>
          Effect.suspend(() => {
            const running = newest.get(key);
            const own = running === undefined || refresh ? ++started : running;
            newest.set(key, own);

            const read = Effect.gen(function* () {
              if (!refresh) {
                const view = yield* saved(key, threadId);
                if (view !== null) return view;
              }
              const claim = yield* unlessBroken(
                use((db) => db.prepare<[string], { claimed: number }>(CLAIM).get(key)!.claimed),
                null,
              );
              const fresh = yield* live;
              const body = JSON.stringify({ v: VERSION, kind, threadId, view: fresh });
              const isKept =
                claim !== null &&
                (yield* unlessBroken(
                  use((db) => db.prepare(KEEP).run(body, claim, key, claim).changes === 1),
                  false,
                ));
              return isKept ? fresh : { ...fresh, stored: false };
            });
            return share(
              `snapshot:${key}:${own}`,
              Effect.ensuring(
                read,
                Effect.sync(() => {
                  if (newest.get(key) === own) newest.delete(key);
                }),
              ),
            );
          });
      };

      return Snapshots.of({
        changes: kept("changes", changesViewSchema),
        commits: kept("commits", commitsViewSchema),
      });
    }),
  );
}
