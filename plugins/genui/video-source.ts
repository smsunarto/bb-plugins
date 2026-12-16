import path from "node:path";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { videoContract, type VideoCheck } from "./video-contract";
import { threadRoots, type ThreadRoots } from "./data-source";
import { THREAD_STORAGE_PREFIX } from "./core/file-target";

type Lease = { baseUrl: string; expiresAtMs: number };
type VideoUrl =
  | { ok: true; url: string; expiresAtMs: number; owned: false }
  | { ok: false; error: string };
// Scoped to a plugin instance; reloads cannot reuse leases issued by an old server.
const caches = new WeakMap<BbPluginApi, Map<string, Promise<Lease>>>();
const RENEW_MARGIN_MS = 60_000;

/** Resolve only the thread's workspace/storage. A preview must never expose all of /tmp. */
async function resolveThreadVideo(
  bb: BbPluginApi,
  threadId: string,
  requested: string,
): Promise<
  | { ok: true; root: NonNullable<ThreadRoots["workspace"]>; file: string }
  | { ok: false; error: string }
> {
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
    const roots = await threadRoots(bb, threadId);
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
    // bb couldn't read the work environment a harness thread's checkout is in: say that, not that the path is out of bounds.
    if (!found && !isStorage && roots.workspaceError !== null)
      return { ok: false, error: roots.workspaceError };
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
  renew = false,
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
    const existing = renew ? undefined : cache.get(key);
    let lease = existing ? await existing.catch(() => null) : null;
    if (!lease || lease.expiresAtMs - Date.now() < RENEW_MARGIN_MS) {
      const fresh = bb.sdk.files.createPreview({ hostId: root.hostId, rootPath: root.path });
      cache.set(key, fresh);
      if (cache.size > 128) cache.delete(cache.keys().next().value!);
      try {
        lease = await fresh;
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
