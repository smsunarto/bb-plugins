// Fetches the files a spec reads with Load(path) and Snippet(path), and the
// images it shows, through the plugin backend, which confines file reads to
// the thread's workspace and thread storage (or for the gallery page to the
// plugin's gallery/ folder) and fetches https images through its
// address-checked proxy (web/lookups.ts), so every surface shows them the
// same way whatever its CSP, and the webLookups setting governs them.
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useRpc, useSettings } from "@get-bb/plugin-sdk/app";
import {
  collectLoads,
  dataKey,
  type DataRequest,
  type LoadedData,
  type Program,
} from "../../core/language";
import type { rpcContract } from "../../contract/rpc";
import { THREAD_STORAGE_PREFIX } from "../../core/reply/file-target";
import { mapLimit } from "../../core/kit/map-limit";
import { persistedStore } from "./reservedHeight";
import { settingUpDelay } from "../components/project/project-logic";
import type { ImageLoader, ImageSize, ImageUrl, TextFile, VideoUrl } from "./runtime";

/** Where a spec's files come from: a thread's workspace and storage, or the gallery. */
export type FileScope = { readonly threadId: string } | "gallery";

type LoadedImage = { ok: true; dataUrl: string } | { ok: false; error: string; off?: boolean };

/** `pending`: the thread's checkout is still being created. */
interface Answer {
  readonly ok: boolean;
  readonly pending?: boolean;
}

/** A file being read, however many blocks wait for it. */
interface SharedRead {
  readonly answer: Promise<Answer>;
  /** The mounted blocks it is read for. */
  readonly readers: Set<AbortSignal>;
  /** Aborts once it is answered or the last of them is gone, which also lets go of their signals. */
  readonly over: AbortSignal;
  end(): void;
}
const READS = new Map<string, SharedRead>();

/** Resolves after `ms`, or once the page is seen again if it is hidden then; at once when `over` aborts. */
function rest(ms: number, over: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", wake);
      over.removeEventListener("abort", done);
      resolve();
    };
    const wake = () => {
      if (document.visibilityState !== "hidden") done();
    };
    const timer = setTimeout(() => {
      document.addEventListener("visibilitychange", wake);
      wake();
    }, ms);
    over.addEventListener("abort", done);
  });
}

/**
 * The answer of `read`, asked again while the thread's checkout is still being
 * created: that is loading, not a failure. The server ends the wait, as soon as
 * the checkout is ready or couldn't be made. Blocks reading the same `key` at
 * once share one read, which ends with the last block's `reader`.
 */
async function readShared<T extends Answer>(
  key: string,
  read: () => Promise<T>,
  reader: AbortSignal,
): Promise<T> {
  reader.throwIfAborted();
  const shared = READS.get(key) ?? startRead(key, read);
  if (!shared.readers.has(reader)) {
    shared.readers.add(reader);
    reader.addEventListener(
      "abort",
      () => {
        shared.readers.delete(reader);
        if (shared.readers.size === 0) shared.end();
      },
      { signal: shared.over },
    );
  }
  return shared.answer as Promise<T>;
}

function startRead(key: string, read: () => Promise<Answer>): SharedRead {
  const over = new AbortController();
  const end = () => {
    if (READS.get(key) === shared) READS.delete(key);
    over.abort();
  };
  const ask = async () => {
    for (let asked = 0; ; asked++) {
      const answer = await read();
      if (answer.pending !== true || over.signal.aborted) return answer;
      await rest(settingUpDelay(asked), over.signal);
      if (over.signal.aborted) return answer;
    }
  };
  const shared: SharedRead = {
    answer: ask().finally(end),
    readers: new Set(),
    over: over.signal,
    end,
  };
  READS.set(key, shared);
  return shared;
}

/** The signal of this block's reads in a thread. It aborts when the block unmounts, and what is asked after that reads nothing. */
function useReader(threadId: string | null): () => AbortSignal {
  const reader = useRef<AbortController | null>(null);
  if (reader.current === null) reader.current = new AbortController();
  // A layout effect, so a block shown again has a new one before its children's effects read.
  useLayoutEffect(() => {
    if (reader.current!.signal.aborted) reader.current = new AbortController();
    return () => reader.current!.abort();
  }, [threadId]);
  return useCallback(() => reader.current!.signal, []);
}

interface Loaders {
  data(path: string, raw: boolean | undefined): Promise<LoadedData>;
  image(path: string, intent?: "viewer-original"): Promise<LoadedImage>;
}

/** Stable per thread (or gallery), however the caller builds its scope object. */
function useLoaders(scope: FileScope): Loaders {
  const rpc = useRpc<typeof rpcContract>();
  const threadId = scope === "gallery" ? null : scope.threadId;
  const reader = useReader(threadId);
  return useMemo(() => {
    const shared = <T extends Answer>(kind: string, path: string, read: () => Promise<T>) =>
      readShared(`${threadId ?? "gallery"}|${kind}|${path}`, read, reader());
    return {
      data: (path, raw) =>
        threadId === null
          ? rpc.call("gallery_data", { path, raw })
          : shared(raw === true ? "text" : "data", path, () =>
              rpc.call("load_data", { threadId, path, raw }),
            ),
      image: (src, intent) =>
        shared(intent ?? "image", src, () =>
          /^https:\/\//i.test(src)
            ? rpc.call("web_image", intent ? { url: src, intent } : { url: src })
            : threadId === null
              ? rpc.call("gallery_media", { kind: "image", path: src })
              : rpc.call("load_image", { threadId, path: src }),
        ),
    };
  }, [rpc, threadId, reader]);
}

/**
 * Files already read in this page, by scope and request: a block BB's
 * timeline remounts as the user scrolls back renders with them at once,
 * instead of showing loading placeholders and growing under the reader. Failures are
 * not kept, so a file written later still loads; a reload reads afresh.
 */
const LOADED = new Map<string, LoadedData>();
const MAX_LOADED = 200;
const FILE_CONCURRENCY = 8;
const MAX_TEXT_CHARS = 16 * 1024 * 1024;
let textChars = 0;
const textLength = (data: LoadedData | undefined) =>
  data?.ok && typeof data.value === "string" ? data.value.length : 0;

function remember(key: string, loaded: LoadedData): void {
  if (!loaded.ok) return;
  textChars += textLength(loaded) - textLength(LOADED.get(key));
  LOADED.delete(key);
  LOADED.set(key, loaded);
  for (const [old, data] of LOADED) {
    if (LOADED.size <= MAX_LOADED && textChars <= MAX_TEXT_CHARS) break;
    textChars -= textLength(data);
    LOADED.delete(old);
  }
}

/** The spec's files keyed by `dataKey`; a request still in flight has no entry. */
export function useLoadedData(
  scope: FileScope,
  program: Program | null,
): ReadonlyMap<string, LoadedData> {
  const loaders = useLoaders(scope);
  const scopeKey = scope === "gallery" ? "gallery" : scope.threadId;
  // Streaming recompiles the program often; refetch only when the requests change.
  const requestsKey = useMemo(
    () => (program === null ? "[]" : JSON.stringify(collectLoads(program))),
    [program],
  );
  const requests = useMemo(() => JSON.parse(requestsKey) as DataRequest[], [requestsKey]);
  const warm = useMemo(() => {
    const found = new Map<string, LoadedData>();
    for (const request of requests) {
      const key = dataKey(request);
      const hit = LOADED.get(`${scopeKey}|${key}`);
      if (hit !== undefined) found.set(key, hit);
    }
    return found;
  }, [requests, scopeKey]);
  const [answers, setAnswers] = useState({ scopeKey, data: warm });
  const data = answers.scopeKey === scopeKey ? answers.data : warm;

  useEffect(() => {
    const missing = requests.filter((request) => !data.has(dataKey(request)));
    if (missing.length === 0) return;
    let live = true;
    // Commit answers that settle together with one copy of the map. Each
    // batch is visible immediately, even if a sibling never answers.
    let batch = new Map<string, LoadedData>();
    const publish = () => {
      if (!live) return;
      const ready = batch;
      batch = new Map();
      setAnswers((previous) => {
        const next = new Map(previous.scopeKey === scopeKey ? previous.data : warm);
        for (const [key, loaded] of ready) next.set(key, loaded);
        return { scopeKey, data: next };
      });
    };
    const read = async (request: DataRequest) => {
      if (!live) return;
      const key = dataKey(request);
      const cacheKey = `${scopeKey}|${key}`;
      let loaded: LoadedData;
      try {
        loaded = LOADED.get(cacheKey) ?? (await loaders.data(request.path, request.raw));
      } catch (cause) {
        loaded = { ok: false, error: cause instanceof Error ? cause.message : String(cause) };
      }
      if (!live) return;
      remember(cacheKey, loaded);
      if (!batch.size) queueMicrotask(publish);
      batch.set(key, loaded);
    };
    // A checkout still being created may keep its reads pending. Storage
    // has a different host and can already serve its own files.
    const storage: DataRequest[] = [];
    const workspace: DataRequest[] = [];
    for (const request of missing)
      (request.path.startsWith(THREAD_STORAGE_PREFIX) ? storage : workspace).push(request);
    void mapLimit(workspace, FILE_CONCURRENCY, read);
    void mapLimit(storage, FILE_CONCURRENCY, read);
    return () => {
      live = false;
    };
    // Re-running on each answer would restart the queue for outstanding reads.
    // oxlint-disable-next-line react/exhaustive-deps
  }, [loaders, requests, scopeKey, warm]);

  return data;
}

const WEB_OFF: ImageUrl = { ok: false, off: true, error: "Web lookups are off" };
type ReadImage = Extract<ImageUrl, { ok: true }>;
/** Remounts reuse successful reads. Later blocks recheck settings and file contents. */
const IMAGES = new Map<string, ReadImage>();
const MAX_IMAGE_CHARS = 64 * 1024 * 1024;
let imageChars = 0;

function trimImages(): void {
  for (const [key, image] of IMAGES) {
    if (imageChars <= MAX_IMAGE_CHARS || IMAGES.size <= 1) return;
    IMAGES.delete(key);
    imageChars -= image.url.length;
  }
}

/** Natural sizes pictures decoded at, by block and src, kept across pages (reservedHeight.ts). */
const imageSizes = persistedStore("bb.genui.image-sizes", 1000);

/** Keep measured sizes across pages for the first frame of a cold load. */
export function useImageLoader(
  scope: FileScope,
  block: string | null = null,
  initialSizes?: Readonly<Record<string, ImageSize>>,
): ImageLoader {
  const loaders = useLoaders(scope);
  const webOff = useSettings().values?.webLookups === false;
  const scopeKey = `${scope === "gallery" ? "gallery" : scope.threadId}|${block ?? ""}`;
  return useMemo(() => {
    const disabled = (src: string) => webOff && /^https:\/\//i.test(src);
    const imageKey = (src: string) => `${scopeKey}|${src}`;
    const load = async (src: string, intent?: "viewer-original"): Promise<ImageUrl> => {
      if (disabled(src)) return WEB_OFF;
      const key = imageKey(src);
      /** The picture this page holds, now the most recently used, so the oldest unused one goes first. */
      const held = () => {
        const image = IMAGES.get(key);
        if (image === undefined) return null;
        IMAGES.delete(key);
        IMAGES.set(key, image);
        return image;
      };
      const known = held();
      if (known !== null) return known;
      let image: ImageUrl;
      try {
        const loaded = await loaders.image(src, intent);
        image = loaded.ok ? { ok: true, url: loaded.dataUrl } : loaded;
      } catch (cause) {
        image = { ok: false, error: cause instanceof Error ? cause.message : String(cause) };
      }
      // Only inline-sized results belong in the page memo. The server shares
      // original bytes by URL and applies each caller's limit on read.
      if (intent || !image.ok) return image;
      // Two pictures of one file arrive together: both show the first one's copy.
      const first = held();
      if (first !== null) return first;
      IMAGES.set(key, image);
      // oxlint-disable-next-line react/globals -- runs in a loader call, never in render
      imageChars += image.url.length;
      trimImages();
      return image;
    };
    return Object.assign(load, {
      peek: (src: string) => (disabled(src) ? WEB_OFF : (IMAGES.get(imageKey(src)) ?? null)),
      size: (src: string): ImageSize | null => {
        const entry = imageSizes.store().entry(`${scopeKey}|${src}`);
        if (entry !== null) return { width: entry[0], height: entry[1] };
        return initialSizes && Object.hasOwn(initialSizes, src) ? initialSizes[src] : null;
      },
      rememberSize: (src: string, { width, height }: ImageSize) => {
        const key = `${scopeKey}|${src}`;
        const store = imageSizes.store();
        const entry = store.entry(key);
        if (entry !== null && entry[0] === Math.round(width) && entry[1] === Math.round(height))
          return;
        store.set(key, width, height);
        imageSizes.save();
      },
      forget: (src: string) => {
        const key = imageKey(src);
        const image = IMAGES.get(key);
        if (image === undefined) return;
        IMAGES.delete(key);
        imageChars -= image.url.length;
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
        !loaded.ok
          ? loaded
          : typeof loaded.value === "string"
            ? { ok: true, text: loaded.value }
            : { ok: false, error: `${path} is not a text file` };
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
  const reader = useReader(threadId);
  return useCallback(
    async (src: string): Promise<VideoUrl> => {
      try {
        if (threadId !== null)
          return await readShared(
            `${threadId}|video|${src}`,
            () => rpc.call("load_video", { threadId, path: src }),
            reader(),
          );
        const loaded = await rpc.call("gallery_media", { kind: "video", path: src });
        if (!loaded.ok) return loaded;
        const { bytes, type } = decodeDataUrl(loaded.dataUrl);
        return {
          ok: true,
          url: URL.createObjectURL(new Blob([bytes], { type })),
          expiresAtMs: null,
          owned: true,
        };
      } catch (cause) {
        return { ok: false, error: cause instanceof Error ? cause.message : String(cause) };
      }
    },
    [rpc, threadId, reader],
  );
}
