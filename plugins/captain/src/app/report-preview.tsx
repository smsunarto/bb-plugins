import { Icon } from "@bb-plugins/ui/icon";
import { useDeckPreview } from "./triage-deck.tsx";
import { useEffect, useRef, useState } from "react";
import { TapButton } from "./banner-dismiss.tsx";
import {
  experimental_ImageLightbox as ImageLightbox,
  experimental_PluginRpcCallError as PluginRpcCallError,
} from "@get-bb/plugin-sdk/app";
import { FOCUS_OUTLINE } from "./banner-tokens.ts";
import { useCaptainMutation } from "./rpc-hooks.ts";
import type { NoteItem } from "../contract/queue.ts";
import type { PreviewFailureReason } from "../contract/preview.ts";
import { ImageFailure, loadImage } from "./load-image.ts";
import { createQueue, type Try } from "./preview-queue.ts";

function allowed(url: string | null) {
  return url?.startsWith("/api/v1/plugins/captain/http/evidence?") ||
    url?.startsWith("/api/v1/plugins/scott-tasks/http/attachments/download?attachmentId=")
    ? url
    : null;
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
  /** Arrived after its tile was on screen, so it stays in that tile's place. */
  late?: boolean;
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
  | { state: "loading" | "waiting" | "error" }
  | { state: "decoding" | "ready"; attempt: symbol; src: string };
// Up to twelve 2 MiB images (32 MiB encoded). Only retain decoded successes.
const previews = new Map<string, Preview>();
const cacheKey = (captainId: string, ref: FileRef) => `${captainId}:${ref.token}:${ref.id}`;
const queue = createQueue<Preview>();

export function clearPreviewCache() {
  queue.clear();
  previews.clear();
}

/** The bb server was not reached, or a proxy in front of it answered instead. */
const unreached = (error: unknown) =>
  error instanceof PluginRpcCallError &&
  (error.code === "transport_error" || [502, 503, 504].includes(error.status ?? 0));

async function loadPreview(
  request: ReturnType<typeof useCaptainMutation<"reportPreview">>,
  captainId: string,
  ref: FileRef,
  { signal, onData, onDownload }: Try,
) {
  const result = await request.mutate({ captainId, ...ref }).catch((error: unknown) => {
    throw new ImageFailure(null, unreached(error));
  });
  signal.throwIfAborted();
  const url = allowed(result.url);
  if (result.kind === "file") return { ...result, state: "file" as const, url };
  if (!url) throw new ImageFailure("unexpected address");
  onDownload();
  return loadImage(url, result.size, signal, onData);
}

type Health = { loaded: true } | { loaded: false; reason: PreviewFailureReason };
const FAILED = { state: "error" } as const;
const failed = (reason: PreviewFailureReason): Health => ({ loaded: false, reason });
function remember(key: string, preview: Preview) {
  previews.set(key, preview);
  if (previews.size > 12) previews.delete(previews.keys().next().value!);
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
    setTiles((old) => {
      const late = tile.state === "file" && !old.some((t) => t.state === "loading");
      return old.map((t, j) => (i !== j ? t : late ? { ...tile, late } : tile));
    });
  }
  // Each attempt can settle only once, even if a cached image fires another event.
  const attempts = useRef<Array<symbol | undefined>>([]);
  function finish(i: number, attempt: symbol, tile: Tile, health: Health | null) {
    if (attempts.current[i] !== attempt) return;
    attempts.current[i] = undefined;
    const ref = evidence[i]!;
    if (tile.state === "ready") remember(cacheKey(captainId, ref), tile.src);
    if (tile.state === "file") remember(cacheKey(captainId, ref), tile);
    update(i, tile);
    if (health) void outcome.mutate({ captainId, ...ref, ...health }).catch(() => undefined);
  }
  function load(i: number) {
    const ref = evidence[i]!;
    const attempt = Symbol();
    attempts.current[i] = attempt;
    subscriptions.current[i] = queue.subscribe(cacheKey(captainId, ref), {
      load: (attempt) => loadPreview(request, captainId, ref, attempt),
      waiting: () => update(i, { state: "waiting" }),
      receive(result) {
        if (typeof result === "string") update(i, { state: "decoding", attempt, src: result });
        else if (result instanceof ImageFailure)
          finish(i, attempt, FAILED, result.reason && failed(result.reason));
        else finish(i, attempt, result, null);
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
      tile.state === "file" && !tile.late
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
    if (tile.state === "error" || tile.state === "waiting")
      return (
        <TapButton
          key={key}
          className={
            TILE + " px-1 text-warning-text" + (tile.state === "waiting" ? " opacity-60" : "")
          }
          aria-busy={tile.state === "waiting"}
          aria-label={"Retry evidence " + number}
          onClick={() => {
            if (queue.restart(cacheKey(captainId, evidence[i]!))) return;
            update(i, { state: "waiting" });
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
          onLoad={() =>
            finish(i, attempt, { state: "ready", attempt, src: tile.src }, { loaded: true })
          }
          onError={() => finish(i, attempt, FAILED, failed("decode failed"))}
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
