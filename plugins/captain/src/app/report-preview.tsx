import { Icon } from "@bb-plugins/ui/icon";
import { useDeckPreview } from "./triage-deck.tsx";
import { useEffect, useRef, useState } from "react";
import { TapButton } from "./banner-dismiss.tsx";
import { experimental_ImageLightbox as ImageLightbox } from "@get-bb/plugin-sdk/app";
import { FOCUS_OUTLINE } from "./banner-tokens.ts";
import { useCaptainMutation } from "./rpc-hooks.ts";
import type { NoteItem } from "../contract/queue.ts";
import { PREVIEW_LIMIT } from "../contract/preview.ts";

function allowed(url: string | null) {
  return url?.startsWith("/api/v1/plugins/captain/http/evidence?") ||
    url?.startsWith("/api/v1/plugins/scott-tasks/http/attachments/download?attachmentId=")
    ? url
    : null;
}
async function localImage(url: string, mime: string, size: number, signal: AbortSignal) {
  const response = await fetch(url, {
    signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
    redirect: "error",
  });
  if (
    !response.ok ||
    !response.body ||
    response.headers.get("Content-Type") !== mime ||
    Number(response.headers.get("Content-Length")) !== size
  )
    throw new Error();
  const reader = response.body.getReader();
  const bytes = new Uint8Array(size);
  let offset = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes.set(value, offset);
      offset += value.length;
    }
  } finally {
    await reader.cancel();
  }
  if (offset !== size) throw new Error();
  signal.throwIfAborted();
  return new Promise<string>((resolve, reject) => {
    const file = new FileReader();
    const abort = () => file.abort();
    signal.addEventListener("abort", abort);
    file.addEventListener("loadend", () => signal.removeEventListener("abort", abort));
    file.addEventListener("abort", reject);
    file.addEventListener("load", () => resolve(String(file.result)));
    file.addEventListener("error", reject);
    file.readAsDataURL(new Blob([bytes], { type: mime }));
  });
}
export function ReportPreview({
  captainId,
  evidence,
}: {
  captainId: string;
  evidence: NoteItem["evidence"];
}) {
  if (!evidence?.length) return null;
  // An updated list may replace a file while its request is outstanding.
  return (
    <PreviewFiles
      key={JSON.stringify([captainId, evidence])}
      captainId={captainId}
      evidence={evidence}
    />
  );
}
type FileRef = { token: string; id: string };
type FileTile = {
  state: "file";
  fileName: string;
  mime: string;
  size: number | null;
  url: string | null;
  reason: "unavailable" | "not-image" | "too-large";
};
function FileChip({ file }: { file: FileTile }) {
  const { fileName, mime, size, url } = file;
  const ext = fileName.includes(".") ? fileName.split(".").pop() : "";
  const type = ext && /^[a-z0-9]{1,8}$/iu.test(ext) ? ext.toUpperCase() : "FILE";
  const label = type + (size === null ? "" : " · " + Math.ceil(size / 1024) + " KB");
  const title = fileName + " · " + mime + " · " + label + (url ? "" : " · Unavailable locally");
  const style =
    "inline-flex min-h-8 min-w-0 max-w-full items-center gap-2 rounded-md border bg-muted px-2 text-xs max-md:min-h-11 pointer-coarse:min-h-11 ";
  const content = (
    <>
      <Icon name="FileText" aria-hidden className="size-4 shrink-0" />
      <span className="min-w-0 truncate" title={title}>
        {fileName}
      </span>
      <span className="shrink-0 whitespace-nowrap text-muted-foreground">{label}</span>
    </>
  );
  return url ? (
    <a
      href={url}
      target="_blank"
      rel="noopener noreferrer"
      title={title}
      className={style + "hover:bg-accent " + FOCUS_OUTLINE}
    >
      {content}
    </a>
  ) : (
    <span className={style} title={title}>
      {content}
    </span>
  );
}
type Preview = string | FileTile;
type Tile =
  | FileTile
  | { state: "loading" | "error" | "retrying" }
  | { state: "decoding" | "ready"; attempt: symbol; src: string };
// Up to twelve 2 MiB images (32 MiB encoded). Only retain decoded successes.
const previews = new Map<string, Preview>();
const cacheKey = (captainId: string, ref: FileRef) => `${captainId}:${ref.token}:${ref.id}`;
type Subscriber = {
  load: (job: Job) => Promise<Preview>;
  receive: (src?: Preview) => void;
};
type Job = { downloading: boolean; controller: AbortController; subscribers: Set<Subscriber> };
// Map insertion order is the queue. A slot belongs to a file, not to a grid.
const jobs = new Map<string, Job>();
const running = new Set<Job>();

function settle(key: string, job: Job, src?: Preview) {
  // A reset or an aborted local download already freed its slot.
  if (!running.delete(job)) return;
  if (jobs.get(key) === job) {
    jobs.delete(key);
    for (const subscriber of job.subscribers) subscriber.receive(src);
    job.subscribers.clear();
  }
  pump();
}

function pump() {
  for (const [key, job] of jobs) {
    if (running.size >= 3) break;
    if (running.has(job)) continue;
    running.add(job);
    const subscriber = job.subscribers.values().next().value!;
    void subscriber.load(job).then(
      (src) => settle(key, job, src),
      () => settle(key, job),
    );
  }
}

function subscribe(key: string, subscriber: Subscriber) {
  const job = jobs.get(key) ?? {
    downloading: false,
    controller: new AbortController(),
    subscribers: new Set<Subscriber>(),
  };
  jobs.set(key, job);
  job.subscribers.add(subscriber);
  // Batch sibling grids and let StrictMode dispose its trial mount before starting RPCs.
  queueMicrotask(pump);
  return () => {
    if (!job.subscribers.delete(subscriber) || job.subscribers.size) return;
    jobs.delete(key);
    // The SDK mutation cannot be aborted. Count it until settle, even after navigation.
    if (job.downloading) running.delete(job);
    job.controller.abort();
    // Let the rest of this unmount drop queued files before filling the slot.
    queueMicrotask(pump);
  };
}

export function clearPreviewCache() {
  for (const job of jobs.values()) {
    job.subscribers.clear();
    job.controller.abort();
  }
  jobs.clear();
  running.clear();
  previews.clear();
}

async function loadPreview(
  request: ReturnType<typeof useCaptainMutation<"reportPreview">>,
  captainId: string,
  ref: FileRef,
  job: Job,
) {
  const { signal } = job.controller;
  const result = await request.mutate({ captainId, ...ref });
  signal.throwIfAborted();
  const url = allowed(result.url);
  if (result.kind === "file") return { ...result, state: "file" as const, url };
  const { size, mime, base64 } = result;
  if (!url) throw new Error();
  if (
    !Number.isSafeInteger(size) ||
    size <= 0 ||
    size > PREVIEW_LIMIT ||
    !/^image\/(png|jpeg|webp|gif)$/u.test(mime)
  )
    throw new Error();
  if (base64 !== null) return "data:" + mime + ";base64," + base64;
  job.downloading = true;
  return localImage(url, mime, size, signal);
}

const TILE = "size-16 shrink-0 overflow-hidden rounded-md border bg-muted";
function PreviewFiles({ captainId, evidence }: { captainId: string; evidence: FileRef[] }) {
  const [active, select] = useState<number | null>(null);
  const [tiles, setTiles] = useState<Tile[]>(() =>
    evidence.map((ref) => {
      const src = previews.get(cacheKey(captainId, ref));
      return typeof src === "object"
        ? src
        : src
          ? { state: "ready", src, attempt: Symbol() }
          : { state: "loading" };
    }),
  );
  // Keep cached items in place. Reveal the cold batch together once its tile types are known.
  const [cached] = useState(() => tiles.map((tile) => tile.state !== "loading"));
  const buttons = useRef<(HTMLButtonElement | null)[]>([]);
  const subscriptions = useRef<Array<() => void>>([]);
  useEffect(() => {
    tiles.forEach((tile, i) => {
      if (tile.state === "loading") load(i);
    });
    return () => {
      subscriptions.current.forEach((unsubscribe) => unsubscribe());
      subscriptions.current = [];
      attempts.current = [];
    };
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- keyed by captain and evidence, seed once per mount
  }, []);
  const request = useCaptainMutation("reportPreview");
  const outcome = useCaptainMutation("reportPreviewResult");
  function update(i: number, tile: Tile) {
    setTiles((old) => old.map((t, j) => (i === j ? tile : t)));
  }
  // Each attempt can settle only once, even if a cached image fires another event.
  const attempts = useRef<Array<symbol | undefined>>([]);
  function finish(i: number, attempt: symbol, src?: string) {
    if (attempts.current[i] !== attempt) return;
    attempts.current[i] = undefined;
    const key = cacheKey(captainId, evidence[i]!);
    if (src) {
      previews.set(key, src);
      if (previews.size > 12) previews.delete(previews.keys().next().value!);
    }
    update(i, src ? { state: "ready", attempt, src } : { state: "error" });
    void outcome.mutate({ captainId, ...evidence[i]!, loaded: !!src }).catch(() => undefined);
  }
  function load(i: number) {
    const ref = evidence[i]!;
    const attempt = Symbol();
    attempts.current[i] = attempt;
    subscriptions.current[i] = subscribe(cacheKey(captainId, ref), {
      load: (job) => loadPreview(request, captainId, ref, job),
      receive(src) {
        if (typeof src === "object") {
          attempts.current[i] = undefined;
          previews.set(cacheKey(captainId, ref), src);
          if (previews.size > 12) previews.delete(previews.keys().next().value!);
          update(i, src);
        } else if (src) update(i, { state: "decoding", attempt, src });
        else finish(i, attempt);
      },
    });
  }
  const count = evidence.length;
  const pending = tiles.some((tile) => tile.state === "loading");
  const rows: Record<string, number[]> = {
    cachedImages: [],
    cachedFiles: [],
    images: [],
    files: [],
  };
  tiles.forEach((tile, i) => {
    if (pending && !cached[i]) return;
    const group =
      tile.state === "file"
        ? cached[i]
          ? "cachedFiles"
          : "files"
        : cached[i]
          ? "cachedImages"
          : "images";
    rows[group]!.push(i);
  });
  const loaded = [...rows.cachedImages!, ...rows.images!].filter(
    (i) => tiles[i]?.state === "ready",
  );
  const pos = active === null ? -1 : loaded.indexOf(active);
  const current = active === null ? null : tiles[active];
  useDeckPreview(current?.state === "ready");

  if (pending && !cached.some(Boolean)) return null;
  function renderTile(i: number) {
    const tile = tiles[i]!;
    const number = `${i + 1} of ${count}`;
    const key = JSON.stringify(evidence[i]);
    if (tile.state === "file") return <FileChip key={key} file={tile} />;
    if (tile.state === "error" || tile.state === "retrying")
      return (
        <TapButton
          key={key}
          className={TILE + " px-1 text-warning-text"}
          disabled={tile.state === "retrying"}
          aria-label={"Retry evidence " + number}
          onClick={() => {
            update(i, { state: "retrying" });
            load(i);
          }}
        >
          <span className="min-w-0 truncate">Retry</span>
        </TapButton>
      );
    if (!("src" in tile)) return null;
    const { attempt } = tile;
    return (
      <button
        type="button"
        key={key}
        ref={(node) => {
          buttons.current[i] = node;
        }}
        disabled={tile.state !== "ready"}
        className={TILE + " relative hover:opacity-90 " + FOCUS_OUTLINE}
        aria-label={"Open evidence " + number}
        onClick={() => select(i)}
      >
        <img
          className="size-full object-cover"
          src={tile.src}
          alt={"Report evidence " + number}
          onLoad={() => finish(i, attempt, tile.src)}
          onError={() => finish(i, attempt)}
        />
      </button>
    );
  }
  return (
    <div className="col-span-full flex w-full min-w-0 basis-full flex-col items-start gap-1.5">
      {Object.entries(rows).map(
        ([row, indices]) =>
          indices.length > 0 && (
            <div key={row} className="flex min-w-0 max-w-full flex-wrap items-center gap-1.5">
              {indices.map(renderTile)}
            </div>
          ),
      )}
      {active !== null && current?.state === "ready" && (
        <div>
          <span hidden data-captain-lightbox="" />
          <ImageLightbox
            isOpen
            mediaType="image"
            imageSrc={current.src}
            imageAlt={`Report evidence ${active + 1} of ${count}`}
            title={`Evidence ${active + 1} of ${count}`}
            hasMultipleImages={loaded.length > 1}
            navigationStatus={`${pos + 1} / ${loaded.length}`}
            previousDisabled={pos === 0}
            nextDisabled={pos === loaded.length - 1}
            onPrevious={() => select(loaded[pos - 1] ?? active)}
            onNext={() => select(loaded[pos + 1] ?? active)}
            onClose={() => {
              select(null);
              requestAnimationFrame(() => buttons.current[active]?.focus());
            }}
          />
        </div>
      )}
    </div>
  );
}
