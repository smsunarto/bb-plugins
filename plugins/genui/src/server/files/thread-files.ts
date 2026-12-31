// The files a spec references with Load(path) and Snippet(path), and the
// images Image(path) shows, so the model points at files instead of retyping
// them. Only the thread's own workspace, its thread storage and the host's
// /tmp (where agents and their tools write screenshots and reports) are
// readable: a spec is model output and must not reach arbitrary files on the
// host.
import path from "node:path";
import { Context, Effect, Layer } from "effect";
import type { LoadedImage } from "../../contract/files";
import type { LoadedData } from "../../core/language";
import {
  isSettingUp,
  SETTING_UP,
  workEnvironment,
} from "../../core/components/project/work-environment";
import { THREAD_STORAGE_PREFIX } from "../../core/reply/file-target";
import { answerWithin, attempt, Bb, type CallFailed } from "../bb";
import { SharedWork } from "../shared";
import { contains, loadData, LoadFailed, loadImage, refuse, type FileReader } from "./read";

export interface Root {
  readonly path: string;
  readonly hostId: string;
}

/** One way to read a requested file: the root BB confines the read to, and the full path in it. */
export interface Place {
  readonly root: Root;
  readonly target: string;
}

/** A thread's checkout, as bb has it now. */
interface Checkout {
  /** Its own environment, or for a bb harness thread its first ready work environment. */
  readonly workspace: Root | null;
  /** The only host whose /tmp may be read: the thread's own environment's, never a work environment's. */
  readonly tempHost: string | null;
  /** Why there is no checkout to read: bb's read failed, or bb is still creating it. */
  readonly failure: LoadFailed | null;
}
const NO_CHECKOUT: Checkout = { workspace: null, tempHost: null, failure: null };

/** Where a requested path is inside the thread's workspace or storage, best first, and where else to look. */
export interface ThreadPlaces {
  readonly places: readonly Place[];
  /** The checkout's host, or the thread storage's when bb names no checkout. */
  readonly tempHost: string | null;
  /** Why the workspace has no place to offer, when a path that needs it found none. */
  readonly failure: LoadFailed | null;
}

/**
 * "$BB_THREAD_STORAGE/…" is the thread storage the agent writes artifacts to;
 * other relative paths are workspace paths; absolute paths must sit inside one
 * of the two.
 */
function placesIn(workspace: Root | null, storage: Root | null, requested: string): Place[] {
  const stored = requested.startsWith(THREAD_STORAGE_PREFIX);
  const relative = stored ? requested.slice(THREAD_STORAGE_PREFIX.length) : requested;
  const candidates = stored
    ? [storage]
    : path.isAbsolute(requested)
      ? [storage, workspace]
      : [workspace];
  return candidates.flatMap((root) => {
    if (root === null) return [];
    const target = path.resolve(root.path, relative);
    return contains(root.path, target) ? [{ root, target }] : [];
  });
}

/**
 * The host's /tmp, where agents and their tools write screenshots and
 * reports. BB refuses a root that is a symlink, and macOS's /tmp is one (to
 * /private/tmp), so a /tmp path is read through /private/tmp first and as
 * written second (Linux, where /private/tmp doesn't exist).
 */
function tempPlaces(target: string, hostId: string): Place[] {
  if (contains("/private/tmp", target)) return [{ root: { path: "/private/tmp", hostId }, target }];
  if (!contains("/tmp", target)) return [];
  return [
    { root: { path: "/private/tmp", hostId }, target: path.join("/private", target) },
    { root: { path: "/tmp", hostId }, target },
  ];
}

function rootOf(environment: { path?: unknown; hostId?: unknown } | null | undefined): Root | null {
  return typeof environment?.path === "string" && typeof environment.hostId === "string"
    ? { path: environment.path, hostId: environment.hostId }
    : null;
}

/** How long bb may take to say where a thread's files are. */
export const LOCATE_TIMEOUT = "15 seconds";

export class ThreadFiles extends Context.Service<
  ThreadFiles,
  {
    /** The thread's own places for a path. Fails when bb can't say where the thread's checkout is. */
    readonly locate: (
      threadId: string,
      requested: string,
    ) => Effect.Effect<ThreadPlaces, CallFailed>;
    /** One Load(path) target, parsed by extension, or with `raw` (Snippet) as its text unparsed. */
    readonly data: (
      threadId: string,
      requested: string,
      options?: { raw?: boolean },
    ) => Effect.Effect<LoadedData>;
    /** One Image(path) file as a data URL. */
    readonly image: (threadId: string, requested: string) => Effect.Effect<LoadedImage>;
  }
>()("genui/server/ThreadFiles") {
  static readonly layer = Layer.effect(
    ThreadFiles,
    Effect.gen(function* () {
      const bb = yield* Bb;
      const { share } = yield* SharedWork;

      // A block can ask for many files at once. Share only overlapping
      // lookups, never yesterday's location: a thread can move.
      const storageRoot = (threadId: string) =>
        share(
          `storage-root:${threadId}`,
          attempt((signal) => bb.sdk.threads.storageLocation({ threadId, signal })).pipe(
            answerWithin(LOCATE_TIMEOUT),
            Effect.map(({ storageRootPath, hostId }): Root | null => ({
              path: storageRootPath,
              hostId,
            })),
            Effect.catch(() => Effect.succeed(null)),
          ),
        );

      const readCheckout = Effect.fnUntraced(function* (threadId: string) {
        const thread = yield* attempt((signal) =>
          bb.sdk.threads.get({ threadId, include: "environment", signal }),
        );
        const environment = "environment" in thread ? thread.environment : null;
        // While bb creates it, its path may be known and hold nothing yet.
        const settingUp = isSettingUp(environment?.status);
        const own = rootOf(environment);
        const tempHost = own?.hostId ?? null;
        if (own !== null && !settingUp) return { workspace: own, tempHost, failure: null };
        // A bb harness thread has no environment of its own: its checkout is its first ready work environment.
        const working = yield* attempt((signal) => workEnvironment(bb.sdk, thread, signal));
        const failure =
          working.status === "failed"
            ? new LoadFailed({
                message: `BB couldn't read the environment this thread works in: ${working.message}`,
                pending: false,
              })
            : settingUp || working.status === "pending"
              ? new LoadFailed({ message: SETTING_UP, pending: true })
              : null;
        const workspace = working.status === "found" ? rootOf(working.environment) : null;
        return { workspace, tempHost, failure };
      });
      const checkoutOf = (threadId: string): Effect.Effect<Checkout, CallFailed> =>
        share(`checkout-root:${threadId}`, answerWithin(LOCATE_TIMEOUT)(readCheckout(threadId)));

      const locate = Effect.fnUntraced(function* (threadId: string, requested: string) {
        const stored = requested.startsWith(THREAD_STORAGE_PREFIX);
        // Only absolute paths need both locations to decide which root owns the file.
        const [checkout, storage] = yield* Effect.all(
          [
            stored ? Effect.succeed(NO_CHECKOUT) : checkoutOf(threadId),
            stored || path.isAbsolute(requested) ? storageRoot(threadId) : Effect.succeed(null),
          ],
          { concurrency: "unbounded" },
        );
        const places = placesIn(checkout.workspace, storage, requested);
        return {
          places,
          tempHost: checkout.tempHost ?? storage?.hostId ?? null,
          failure: places.length === 0 ? checkout.failure : null,
        };
      });

      const readPlace = Effect.fnUntraced(function* ({ root, target }: Place, maxBytes: number) {
        const file = yield* attempt(() =>
          bb.sdk.files.read({ path: target, rootPath: root.path, hostId: root.hostId }),
        ).pipe(
          Effect.catch(({ code, message }) => refuse(code === 404 ? "file not found" : message)),
        );
        if (!("content" in file)) return yield* refuse("the file could not be read");
        if (file.sizeBytes > maxBytes)
          return yield* refuse(`${file.sizeBytes} bytes is over the ${maxBytes}-byte limit`);
        return { content: file.content, encoding: file.contentEncoding };
      });

      const reader =
        (threadId: string): FileReader =>
        (requested, maxBytes) =>
          Effect.gen(function* () {
            const { places, tempHost, failure } = yield* locate(threadId, requested).pipe(
              Effect.catch(({ message }) => refuse(message)),
            );
            const [place, fallback] =
              places.length > 0
                ? places.slice(0, 1)
                : path.isAbsolute(requested) && tempHost !== null
                  ? tempPlaces(path.resolve(requested), tempHost)
                  : [];
            if (place === undefined)
              return yield* (
                failure ??
                refuse(
                  "only files in this thread's workspace, its thread storage or /tmp can be loaded. Copy the artifact into $BB_THREAD_STORAGE on the thread's host and reference $BB_THREAD_STORAGE/<filename>; files on other machines must be transferred first",
                )
              );
            const read = readPlace(place, maxBytes);
            // The first place's failure is the one worth reporting.
            return yield* fallback === undefined
              ? read
              : read.pipe(
                  Effect.catch((first) =>
                    Effect.mapError(readPlace(fallback, maxBytes), () => first),
                  ),
                );
          });

      return ThreadFiles.of({
        locate,
        data: (threadId, requested, options) => loadData(reader(threadId), requested, options),
        image: (threadId, requested) => loadImage(reader(threadId), requested),
      });
    }),
  );
}
