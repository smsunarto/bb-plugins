// Fetches the files a spec reads with Load(path) and Snippet(path), and the
// images it shows, through the plugin backend, which confines file reads to
// the thread's workspace and thread storage (or for the gallery page to the
// plugin's gallery/ folder) and fetches https images through its
// address-checked proxy (web/lookups.ts), so every surface shows them the
// same way whatever its CSP, and the webLookups setting governs them.
import { useCallback, useEffect, useMemo, useState } from "react";
import { useRpc, useSettings } from "@get-bb/plugin-sdk/app";
import { collectLoads, dataKey, type DataRequest, type LoadedData, type Program } from "../core";
import type { rpcContract } from "../server";
import { persistedStore } from "./reservedHeight";
import { settingUpDelay } from "./components/project-logic";
import type { ImageLoader, ImageSize, ImageUrl, TextFile, VideoUrl } from "./runtime";

/** Where a spec's files come from: a thread's workspace and storage, or the gallery. */
export type FileScope = { readonly threadId: string } | "gallery";

type LoadedImage = { ok: true; dataUrl: string } | { ok: false; error: string; off?: boolean };

/** How many mounted blocks read each thread's files: with none left, nothing asks again. */
const READERS = new Map<string, number>();

/**
 * The answer of `read`, asked again while the thread's checkout is still being
 * created: that is loading, not a failure. The server ends the wait, as soon as
 * the checkout is ready or couldn't be made. Rests while the page is hidden.
 */
async function onceSetUp<T extends object>(threadId: string, read: () => Promise<T>): Promise<T> {
  for (let asked = 0; ; asked++) {
    const answer = await read();
    if (!("pending" in answer)) return answer;
    await new Promise((resolve) => setTimeout(resolve, settingUpDelay(asked)));
    if (document.visibilityState === "hidden") {
      await new Promise((resolve) => document.addEventListener("visibilitychange", resolve, { once: true }));
    }
    if (!READERS.has(threadId)) return answer;
  }
}

interface Loaders {
  data(path: string, raw: boolean | undefined): Promise<LoadedData>;
  image(path: string, intent?: "viewer-original"): Promise<LoadedImage>;
}

/** Stable per thread (or gallery), however the caller builds its scope object. */
function useLoaders(scope: FileScope): Loaders {
  const rpc = useRpc<typeof rpcContract>();
  const threadId = scope === "gallery" ? null : scope.threadId;
  useEffect(() => {
    if (threadId === null) return;
    READERS.set(threadId, (READERS.get(threadId) ?? 0) + 1);
    return () => {
      const left = (READERS.get(threadId) ?? 1) - 1;
      if (left > 0) READERS.set(threadId, left);
      else READERS.delete(threadId);
    };
  }, [threadId]);
  return useMemo(() => {
    const file: Loaders["image"] =
      threadId === null
        ? (path) => rpc.call("gallery_media", { kind: "image", path })
        : (path) => onceSetUp(threadId, () => rpc.call("load_image", { threadId, path }));
    return {
      data:
        threadId === null
          ? (path, raw) => rpc.call("gallery_data", { path, raw })
          : (path, raw) => onceSetUp(threadId, () => rpc.call("load_data", { threadId, path, raw })),
      image: (src, intent) => (/^https:\/\//i.test(src) ? rpc.call("web_image", intent ? { url: src, intent } : { url: src }) : file(src)),
    };
  }, [rpc, threadId]);
}

/**
 * Files already read in this page, by scope and request: a block BB's
 * timeline remounts as the user scrolls back renders with them at once,
 * instead of showing loading placeholders and growing under the reader. Failures are
 * not kept, so a file written later still loads; a reload reads afresh.
 */
const LOADED = new Map<string, LoadedData>();
const MAX_LOADED = 200;

function remember(key: string, loaded: LoadedData): void {
  if (!loaded.ok) return;
  LOADED.delete(key);
  LOADED.set(key, loaded);
  if (LOADED.size > MAX_LOADED) LOADED.delete(LOADED.keys().next().value!);
}

/** The spec's files keyed by `dataKey`; a request still in flight has no entry. */
export function useLoadedData(scope: FileScope, program: Program | null): ReadonlyMap<string, LoadedData> {
  const loaders = useLoaders(scope);
  const scopeKey = scope === "gallery" ? "gallery" : scope.threadId;
  // Streaming recompiles the program often; refetch only when the requests change.
  const requestsKey = useMemo(() => (program === null ? "[]" : JSON.stringify(collectLoads(program))), [program]);
  const [data, setData] = useState<ReadonlyMap<string, LoadedData>>(() => {
    const found = new Map<string, LoadedData>();
    for (const request of JSON.parse(requestsKey) as DataRequest[]) {
      const hit = LOADED.get(`${scopeKey}|${dataKey(request)}`);
      if (hit !== undefined) found.set(dataKey(request), hit);
    }
    return found;
  });

  useEffect(() => {
    const requests = JSON.parse(requestsKey) as DataRequest[];
    const missing = requests.filter((request) => !data.has(dataKey(request)));
    if (missing.length === 0) return;
    let live = true;
    for (const request of missing) {
      const key = dataKey(request);
      loaders.data(request.path, request.raw).then(
        (loaded) => {
          remember(`${scopeKey}|${key}`, loaded);
          if (live) setData((previous) => new Map(previous).set(key, loaded));
        },
        (cause: unknown) => {
          const error = cause instanceof Error ? cause.message : String(cause);
          if (live) setData((previous) => new Map(previous).set(key, { ok: false, error }));
        },
      );
    }
    return () => {
      live = false;
    };
    // `data` is read only to skip requests already loaded; re-running on each
    // arrival would refetch the requests still in flight.
  }, [loaders, requestsKey, scopeKey]);

  return data;
}

const WEB_OFF: ImageUrl = { ok: false, off: true, error: "Web lookups are off" };
interface ImageEntry { readonly pending: Promise<ImageUrl>; read: ImageUrl | null }
/** Remounts reuse successful reads. Later blocks recheck settings and file contents. */
const IMAGES = new Map<string, ImageEntry>();
const MAX_IMAGE_CHARS = 64 * 1024 * 1024;
let imageChars = 0;

function trimImages(): void {
  for (const [key, entry] of IMAGES) {
    if (imageChars <= MAX_IMAGE_CHARS || IMAGES.size <= 1) return;
    // Still being read: nothing held yet.
    if (entry.read?.ok !== true) continue;
    IMAGES.delete(key);
    imageChars -= entry.read.url.length;
  }
}

/** Natural sizes pictures decoded at, by block and src, kept across pages (reservedHeight.ts). */
const imageSizes = persistedStore("bb.genui.image-sizes", 1000);

/** Keep measured sizes across pages for the first frame of a cold load. */
export function useImageLoader(scope: FileScope, block: string | null = null, initialSizes?: Readonly<Record<string, ImageSize>>): ImageLoader {
  const loaders = useLoaders(scope);
  const webOff = useSettings().values?.webLookups === false;
  const scopeKey = `${scope === "gallery" ? "gallery" : scope.threadId}|${block ?? ""}`;
  return useMemo(() => {
    const disabled = (src: string) => webOff && /^https:\/\//i.test(src);
    const imageKey = (src: string) => `${scopeKey}|${src}`;
    const load = (src: string, intent?: "viewer-original"): Promise<ImageUrl> => {
      if (disabled(src)) return Promise.resolve(WEB_OFF);
      const key = imageKey(src);
      const cached = IMAGES.get(key);
      if (cached && (!intent || cached.read)) {
        // Most recently used last, so the oldest unused image goes first.
        IMAGES.delete(key);
        IMAGES.set(key, cached);
        return cached.pending;
      }
      const pending = loaders.image(src, intent).then(
        (loaded): ImageUrl => (loaded.ok ? { ok: true, url: loaded.dataUrl } : loaded),
        (cause: unknown): ImageUrl => ({ ok: false, error: cause instanceof Error ? cause.message : String(cause) }),
      );
      // Only inline-sized results belong in the page memo. The server shares
      // original bytes by URL and applies each caller's limit on read.
      if (intent) return pending;
      const entry: ImageEntry = { pending, read: null };
      IMAGES.set(key, entry);
      void pending.then((image) => {
        if (IMAGES.get(key) !== entry) return;
        if (!image.ok) return void IMAGES.delete(key);
        entry.read = image;
        imageChars += image.url.length;
        trimImages();
      });
      return pending;
    };
    return Object.assign(load, {
      peek: (src: string) => disabled(src) ? WEB_OFF : IMAGES.get(imageKey(src))?.read ?? null,
      size: (src: string): ImageSize | null => {
        const entry = imageSizes.store().entry(`${scopeKey}|${src}`);
        if (entry !== null) return { width: entry[0], height: entry[1] };
        return initialSizes && Object.hasOwn(initialSizes, src) ? initialSizes[src] : null;
      },
      rememberSize: (src: string, { width, height }: ImageSize) => {
        const key = `${scopeKey}|${src}`;
        const store = imageSizes.store();
        const entry = store.entry(key);
        if (entry !== null && entry[0] === Math.round(width) && entry[1] === Math.round(height)) return;
        store.set(key, width, height);
        imageSizes.save();
      },
      forget: (src: string) => {
        const key = imageKey(src);
        const entry = IMAGES.get(key);
        if (entry === undefined) return;
        IMAGES.delete(key);
        if (entry.read?.ok === true) imageChars -= entry.read.url.length;
      },
    });
  }, [loaders, scopeKey, initialSizes, webOff]);
}

/** data:<type>;base64,<bytes>, decoded here rather than fetched: BB's CSP may refuse data: fetches. */
function decodeDataUrl(dataUrl: string): { bytes: ArrayBuffer; type: string } {
  const comma = dataUrl.indexOf(",");
  const type = dataUrl.slice(5, dataUrl.indexOf(";"));
  const binary = atob(dataUrl.slice(comma + 1));
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
  return { bytes: bytes.buffer, type };
}

/**
 * Reads text files (thread or gallery) for components that show code at a
 * location they found in their data (a stack frame, a finding). Shares the
 * page's cache of raw reads with Snippet; failures are not kept.
 */
export function useTextLoader(scope: FileScope): (path: string) => Promise<TextFile> {
  const loaders = useLoaders(scope);
  const scopeKey = scope === "gallery" ? "gallery" : scope.threadId;
  return useCallback(
    async (path: string): Promise<TextFile> => {
      const key = `${scopeKey}|${dataKey({ path, raw: true })}`;
      const read = (loaded: LoadedData): TextFile =>
        !loaded.ok ? loaded : typeof loaded.value === "string" ? { ok: true, text: loaded.value } : { ok: false, error: `${path} is not a text file` };
      const cached = LOADED.get(key);
      if (cached !== undefined) return read(cached);
      try {
        const loaded = await loaders.data(path, true);
        remember(key, loaded);
        return read(loaded);
      } catch (cause) {
        return { ok: false, error: cause instanceof Error ? cause.message : String(cause) };
      }
    },
    [loaders, scopeKey],
  );
}

/** Thread recordings stream through SDK preview leases; gallery demos stay bounded blobs. */
export function useVideoLoader(scope: FileScope): (src: string) => Promise<VideoUrl> {
  const rpc = useRpc<typeof rpcContract>();
  const threadId = scope === "gallery" ? null : scope.threadId;
  return useCallback(async (src: string): Promise<VideoUrl> => {
    try {
      if (threadId !== null) return await onceSetUp(threadId, () => rpc.call("load_video", { threadId, path: src }));
      const loaded = await rpc.call("gallery_media", { kind: "video", path: src });
      if (!loaded.ok) return loaded;
      const { bytes, type } = decodeDataUrl(loaded.dataUrl);
      return { ok: true, url: URL.createObjectURL(new Blob([bytes], { type })), expiresAtMs: null, owned: true };
    } catch (cause) {
      return { ok: false, error: cause instanceof Error ? cause.message : String(cause) };
    }
  }, [rpc, threadId]);
}
