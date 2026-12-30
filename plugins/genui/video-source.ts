import path from "node:path";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { videoContract, type VideoCheck } from "./video-contract";
import type { LoadFailure } from "./core/data";
import { threadRoots, type ThreadRoots } from "./data-source";
import { THREAD_STORAGE_PREFIX } from "./core/file-target";

type Lease = { baseUrl: string; expiresAtMs: number };
type VideoUrl = { ok: true; url: string; expiresAtMs: number; owned: false } | LoadFailure;
// Scoped to a plugin instance; reloads cannot reuse leases issued by an old server.
const caches = new WeakMap<BbPluginApi, Map<string, Lease | Promise<Lease>>>();
const RENEW_MARGIN_MS = 60_000;

/** Resolve only the thread's workspace/storage. A preview must never expose all of /tmp. */
async function resolveThreadVideo(
  bb: BbPluginApi,
  threadId: string,
  requested: string,
): Promise<{ ok: true; root: NonNullable<ThreadRoots["workspace"]>; file: string } | LoadFailure> {
  try {
    if (!/\.(mp4|webm|mov|ogv)$/i.test(requested))
      return {
        ok: false,
        error: "Video needs an mp4, webm, mov or ogv file; H.264 MP4 is recommended.",
      };
    if (
      /^[a-z][a-z\d+.-]*:/i.test(requested) ||
      requested.includes("\\") ||
      requested.includes("\0")
    ) {
      return {
        ok: false,
        error: "Download remote clips into $BB_THREAD_STORAGE and use that file path.",
      };
    }
    const roots = await threadRoots(bb, threadId, requested);
    const isStorage = requested.startsWith(THREAD_STORAGE_PREFIX);
    const absolute = path.isAbsolute(requested);
    const candidates = isStorage
      ? [roots.storage]
      : absolute
        ? [roots.storage, roots.workspace]
        : [roots.workspace];
    const relative = isStorage ? requested.slice(THREAD_STORAGE_PREFIX.length) : requested;
    const found = candidates.flatMap((root) => {
      if (root === null) return [];
      const target = path.resolve(root.path, relative);
      const file = path.relative(root.path, target);
      if (!file || file === ".." || file.startsWith(`..${path.sep}`) || path.isAbsolute(file))
        return [];
      return [{ root, file }];
    })[0];
    // bb couldn't read the thread's checkout, or is still creating it: say that, not that the path is out of bounds.
    if (!found && !isStorage && roots.workspaceFailure !== null) return roots.workspaceFailure;
    if (!found)
      return {
        ok: false,
        error:
          "Video must be in this thread's workspace or storage. Copy the clip into $BB_THREAD_STORAGE on its host.",
      };
    return { ok: true, ...found };
  } catch (cause) {
    return { ok: false, error: cause instanceof Error ? cause.message : String(cause) };
  }
}

export async function previewThreadVideo(
  bb: BbPluginApi,
  threadId: string,
  requested: string,
): Promise<VideoUrl> {
  const source = await resolveThreadVideo(bb, threadId, requested);
  if (!source.ok) return source;
  try {
    const { root, file } = source;
    let cache = caches.get(bb);
    if (!cache) {
      cache = new Map();
      caches.set(bb, cache);
    }
    const key = JSON.stringify([root.hostId, root.path]);
    const existing = cache.get(key);
    let lease: Lease;
    // Replace an expiring lease before yielding, so every clip in the same
    // frame joins one renewal (including a failed one).
    if (
      existing &&
      (!("expiresAtMs" in existing) || existing.expiresAtMs - Date.now() >= RENEW_MARGIN_MS)
    ) {
      lease = await existing;
    } else {
      const fresh = bb.sdk.files.createPreview({
        hostId: root.hostId,
        rootPath: root.path,
        signal: AbortSignal.timeout(15_000),
      });
      cache.set(key, fresh);
      if (cache.size > 128) cache.delete(cache.keys().next().value!);
      try {
        lease = await fresh;
        if (cache.get(key) === fresh) cache.set(key, lease);
      } catch (cause) {
        if (cache.get(key) === fresh) cache.delete(key);
        throw cause;
      }
    }
    return {
      ok: true,
      url: `${lease.baseUrl}/${file.split(path.sep).map(encodeURIComponent).join("/")}`,
      expiresAtMs: lease.expiresAtMs,
      owned: false,
    };
  } catch (cause) {
    return { ok: false, error: cause instanceof Error ? cause.message : String(cause) };
  }
}

/** Browser preview URLs require a user session. Validate directly on the owning host. */
export function createVideoChecker(bb: BbPluginApi) {
  const host = bb.hosts.experimental_client({ contract: videoContract });
  return async (threadId: string, requested: string): Promise<VideoCheck> => {
    const source = await resolveThreadVideo(bb, threadId, requested);
    if (!source.ok) return source;
    const { root, file } = source;
    try {
      return await host.call(
        "checkVideo",
        { rootPath: root.path, file },
        { hostId: root.hostId, timeoutMs: 15_000 },
      );
    } catch (cause) {
      return { ok: false, error: cause instanceof Error ? cause.message : String(cause) };
    }
  };
}
