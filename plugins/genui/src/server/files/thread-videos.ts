// A thread's videos. The page streams one through a preview lease BB issues
// for the folder it is in; the agent's check asks the machine that has the
// file. Only the thread's workspace and storage: a preview must never expose
// all of /tmp.
import path from "node:path";
import { Clock, Context, Effect, Layer } from "effect";
import type { LoadedVideo } from "../../contract/files";
import { videoContract, type VideoCheck } from "../../contract/video-host";
import { answerWithin, attempt, Bb } from "../bb";
import { SharedWork } from "../shared";
import { loadFailure, LoadFailed, refuse } from "./read";
import { LOCATE_TIMEOUT, ThreadFiles, type Root } from "./thread-files";

interface Lease {
  readonly baseUrl: string;
  readonly expiresAtMs: number;
}
/** A lease this close to its end is replaced, so a clip never starts on one about to lapse. */
const RENEW_MARGIN_MS = 60_000;
const MAX_LEASES = 128;
const HOST_TIMEOUT_MS = 15_000;

/** The folder BB may serve and the video's path in it. */
interface ThreadVideo {
  readonly root: Root;
  readonly file: string;
}

const findVideo = Effect.fnUntraced(function* (
  { locate }: ThreadFiles["Service"],
  threadId: string,
  requested: string,
): Effect.fn.Return<ThreadVideo, LoadFailed> {
  if (!/\.(mp4|webm|mov|ogv)$/i.test(requested))
    return yield* refuse("Video needs an mp4, webm, mov or ogv file; H.264 MP4 is recommended.");
  if (/^[a-z][a-z\d+.-]*:/i.test(requested) || requested.includes("\\") || requested.includes("\0"))
    return yield* refuse("Download remote clips into $BB_THREAD_STORAGE and use that file path.");
  const { places, failure } = yield* locate(threadId, requested).pipe(
    Effect.catch(({ message }) => refuse(message)),
  );
  if (places.length > 0) {
    const [{ root, target }] = places;
    return { root, file: path.relative(root.path, target) };
  }
  // bb couldn't read the thread's checkout, or is still creating it: say that, not that the path is out of bounds.
  return yield* (
    failure ??
    refuse(
      "Video must be in this thread's workspace or storage. Copy the clip into $BB_THREAD_STORAGE on its host.",
    )
  );
});

/** Streams a thread's videos to the page. */
export class VideoPreviews extends Context.Service<
  VideoPreviews,
  { readonly open: (threadId: string, requested: string) => Effect.Effect<LoadedVideo> }
>()("genui/server/VideoPreviews") {
  static readonly layer = Layer.effect(
    VideoPreviews,
    Effect.gen(function* () {
      const bb = yield* Bb;
      const files = yield* ThreadFiles;
      const { share } = yield* SharedWork;
      // Scoped to this load of the plugin: a reload can't reuse leases an old server issued.
      const leases = new Map<string, Lease>();

      const leaseFor = ({ hostId, path: rootPath }: Root) => {
        const key = JSON.stringify([hostId, rootPath]);
        // Every clip of one frame joins a single renewal, including a failed one.
        const renew = share(
          `video-lease:${key}`,
          attempt((signal) => bb.sdk.files.createPreview({ hostId, rootPath, signal })).pipe(
            answerWithin(LOCATE_TIMEOUT),
            Effect.tap((lease) =>
              Effect.sync(() => {
                leases.set(key, lease);
                if (leases.size > MAX_LEASES) leases.delete(leases.keys().next().value!);
              }),
            ),
          ),
        );
        return Effect.flatMap(Clock.currentTimeMillis, (now) => {
          const held = leases.get(key);
          return held !== undefined && held.expiresAtMs - now >= RENEW_MARGIN_MS
            ? Effect.succeed(held)
            : renew;
        });
      };

      return VideoPreviews.of({
        open: (threadId, requested) =>
          Effect.gen(function* () {
            const { root, file } = yield* findVideo(files, threadId, requested);
            const lease = yield* leaseFor(root).pipe(
              Effect.catch(({ message }) => refuse(message)),
            );
            const url = `${lease.baseUrl}/${file.split(path.sep).map(encodeURIComponent).join("/")}`;
            return { ok: true, url, expiresAtMs: lease.expiresAtMs, owned: false } as const;
          }).pipe(Effect.catch((cause) => Effect.succeed(loadFailure(cause)))),
      });
    }),
  );
}

/** Checks a thread's videos on the machine that has them: preview addresses need a user session. */
export class VideoChecks extends Context.Service<
  VideoChecks,
  { readonly check: (threadId: string, requested: string) => Effect.Effect<VideoCheck> }
>()("genui/server/VideoChecks") {
  static readonly layer = Layer.effect(
    VideoChecks,
    Effect.gen(function* () {
      const bb = yield* Bb;
      const files = yield* ThreadFiles;
      const host = bb.hosts.experimental_client({ contract: videoContract });
      return VideoChecks.of({
        check: (threadId, requested) =>
          Effect.gen(function* () {
            const { root, file } = yield* findVideo(files, threadId, requested);
            return yield* attempt(() =>
              host.call(
                "checkVideo",
                { rootPath: root.path, file },
                { hostId: root.hostId, timeoutMs: HOST_TIMEOUT_MS },
              ),
            );
          }).pipe(
            Effect.catch(({ message }) => Effect.succeed({ ok: false as const, error: message })),
          ),
      });
    }),
  );
}
