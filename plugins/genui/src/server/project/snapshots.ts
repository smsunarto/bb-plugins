// What Changes and Commits first showed in a reply, kept in plugin storage so
// an old reply keeps meaning what it meant. Keyed by the thread, the reply's
// block (the runtime's `blockKey`) and the request, so a block that streamed
// through `Changes()` before settling on `Changes("uncommitted")` never shows
// one as the other.
import { createHash } from "node:crypto";
import { Clock, Context, Effect, Layer } from "effect";
import { z } from "zod";
import { changesViewSchema, commitsViewSchema } from "../../contract/project";
import type {
  ChangesView,
  CommitsView,
  FilePatch,
  ProjectRequest,
} from "../../core/components/project/project";
import { attempt, Bb, type CallFailed } from "../bb";
import { SharedWork } from "../shared";
import type { ProjectFailed } from "./failure";

/** BB's kv rows hold at most 256 KB; leave room for the envelope. */
export const SNAPSHOT_BYTES = 240_000;

/** One file's patch larger than this is not kept: it would crowd out every other file's. */
export const PATCH_BYTES = 96_000;

const VERSION = 1;

/** A stored row. Rows written before `asOf` say when their view was read instead. */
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
      /** When the read behind the view began: of two reads, the later one is kept. */
      asOf: z.number().optional(),
      view,
    })
    .transform((row) => ({ view: row.view, asOf: row.asOf ?? row.view.takenAt }));

export function snapshotKey(threadId: string, blockKey: string, request: ProjectRequest): string {
  const digest = createHash("sha256")
    .update(JSON.stringify([blockKey, request]))
    .digest("base64url")
    .slice(0, 32);
  return `snapshot:${threadId}:${digest}`;
}

/** What a value takes in storage, as counted against SNAPSHOT_BYTES. */
export function bytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value));
}

/**
 * `view` cut to what fits in one storage row: every file's row if they fit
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
   * Cold reads of one block share one read. A refresh takes over at once, even
   * from a read still under way, whose view is then shown but not kept. While a
   * reload has two copies of the plugin running, the copy whose read began last
   * wins, whichever finishes last: storage has no compare-and-set, so each
   * looks at the row just before it writes.
   */
  static readonly layer = Layer.effect(
    Snapshots,
    Effect.gen(function* () {
      const { kv } = (yield* Bb).storage;
      const { share, settled } = yield* SharedWork;
      /** The read that may keep its view, per key, while one runs. */
      const owners = new Map<string, number>();
      let issued = 0;

      const kept = <V extends ChangesView | CommitsView>(
        kind: string,
        view: z.ZodType<V>,
      ): KeptView<V> => {
        const saved = (key: string, threadId: string) =>
          attempt(() => kv.get(key)).pipe(
            Effect.map((row) => envelopeOf(kind, threadId, view).safeParse(row).data ?? null),
            Effect.orElseSucceed(() => null),
          );
        return ({ key, threadId, refresh, live }) =>
          Effect.suspend(() => {
            const running = owners.get(key);
            const own = running === undefined || refresh ? ++issued : running;
            owners.set(key, own);
            const owned = () => owners.get(key) === own;
            const writing = `snapshot-write:${key}`;

            const read = Effect.gen(function* () {
              if (!refresh) {
                yield* settled(writing);
                const row = yield* saved(key, threadId);
                if (row !== null) return row.view;
              }
              const asOf = yield* Clock.currentTimeMillis;
              const fresh = yield* live;
              // Another read's write already under way has to end before this one can replace it.
              yield* settled(writing);
              const row = owned() ? yield* saved(key, threadId) : null;
              if (!owned() || (row !== null && row.asOf > asOf)) return { ...fresh, stored: false };
              yield* share(
                writing,
                attempt(() => kv.set(key, { v: VERSION, kind, threadId, asOf, view: fresh })),
              );
              return fresh;
            });
            return share(
              `snapshot:${key}:${own}`,
              Effect.ensuring(
                read,
                Effect.sync(() => {
                  if (owned()) owners.delete(key);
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
