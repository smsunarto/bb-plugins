import { useDeckPreview } from "./triage-deck.tsx";
import { useLayoutEffect, useRef, useState } from "react";
import { StillSkeleton, TapButton } from "./banner-dismiss.tsx";
import { experimental_ImageLightbox as ImageLightbox } from "@get-bb/plugin-sdk/app";
import { FOCUS_OUTLINE } from "./banner-tokens.ts";
import { useCaptainMutation } from "./rpc-hooks.ts";
import type { NoteItem } from "../contract/queue.ts";
import { PREVIEW_LIMIT } from "../contract/preview.ts";

async function localImage(id: string, mime: string, size: number) {
  const response = await fetch(
    "/api/v1/plugins/scott-tasks/http/attachments/download?attachmentId=" + encodeURIComponent(id),
    { signal: AbortSignal.timeout(15000), redirect: "error" },
  );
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
  return new Promise<string>((resolve, reject) => {
    const file = new FileReader();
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
type Tile =
  | { state: "idle" | "loading" | "error" }
  | { state: "decoding" | "ready"; attempt: symbol; src: string };
const TILE = "size-16 shrink-0 overflow-hidden rounded-md border bg-muted";
function PreviewFiles({ captainId, evidence }: { captainId: string; evidence: FileRef[] }) {
  const [open, setOpen] = useState(false);
  const [active, select] = useState<number | null>(null);
  const [tiles, setTiles] = useState<Tile[]>(() => evidence.map(() => ({ state: "idle" })));
  const buttons = useRef<(HTMLButtonElement | null)[]>([]);
  const queue = useRef<number[]>([]);
  const running = useRef(0);
  const mounted = useRef(false);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const request = useCaptainMutation("reportPreview");
  const outcome = useCaptainMutation("reportPreviewResult");
  function update(i: number, tile: Tile) {
    setTiles((old) => old.map((t, j) => (i === j ? tile : t)));
  }
  // Each attempt can settle only once, even if a cached image fires another event.
  const attempts = useRef<Array<symbol | undefined>>([]);
  function finish(i: number, attempt: symbol, src?: string) {
    if (!mounted.current || attempts.current[i] !== attempt) return;
    attempts.current[i] = undefined;
    update(i, src ? { state: "ready", attempt, src } : { state: "error" });
    void outcome.mutate({ captainId, ...evidence[i]!, loaded: !!src }).catch(() => undefined);
  }
  async function load(i: number) {
    const ref = evidence[i]!;
    const attempt = Symbol();
    attempts.current[i] = attempt;
    update(i, { state: "loading" });
    try {
      const { size, mime, base64 } = await request.mutate({ captainId, ...ref });
      if (!mounted.current) return;
      if (
        !Number.isSafeInteger(size) ||
        size <= 0 ||
        size > PREVIEW_LIMIT ||
        !/^image\/(png|jpeg|webp|gif)$/u.test(mime)
      )
        throw new Error();
      const src =
        base64 === null
          ? await localImage(ref.id, mime, size)
          : "data:" + mime + ";base64," + base64;
      if (mounted.current) update(i, { state: "decoding", attempt, src });
    } catch {
      finish(i, attempt);
    } finally {
      running.current--;
      pump();
    }
  }
  function pump() {
    while (mounted.current && running.current < 3 && queue.current.length) {
      running.current++;
      void load(queue.current.shift()!);
    }
  }
  const count = evidence.length;
  const label = open
    ? "Hide preview"
    : count === 1
      ? "Preview evidence"
      : `Preview evidence (${count})`;
  const loaded = tiles.flatMap((tile, i) => (tile.state === "ready" ? [i] : []));
  const pos = active === null ? -1 : loaded.indexOf(active);
  const current = active === null ? null : tiles[active];
  useDeckPreview(current?.state === "ready");
  return (
    <div className="col-span-full flex w-full min-w-0 basis-full flex-col items-start gap-1.5">
      <TapButton
        className="min-w-0 max-w-full"
        aria-label={label}
        aria-expanded={open}
        onClick={() => {
          setOpen(!open);
          select(null);
          if (!open && tiles.every((t) => t.state === "idle")) {
            queue.current = evidence.map((_, i) => i);
            pump();
          }
        }}
      >
        <span className="min-w-0 truncate">{label}</span>
      </TapButton>
      <div hidden={!open} className="w-full min-w-0">
        <div className="flex min-w-0 flex-wrap gap-1.5">
          {tiles.map((tile, i) => {
            if (!open && tile.state === "idle") return null;
            const number = `${i + 1} of ${count}`;
            const key = JSON.stringify(evidence[i]);
            if (tile.state === "error")
              return (
                <TapButton
                  key={key}
                  className={TILE + " px-1 text-warning-text"}
                  aria-label={"Retry evidence " + number}
                  onClick={() => {
                    update(i, { state: "idle" });
                    queue.current.push(i);
                    pump();
                  }}
                >
                  <span className="min-w-0 truncate">Retry</span>
                </TapButton>
              );
            if (!("src" in tile)) return <StillSkeleton key={key} className={TILE} />;
            const { attempt } = tile;
            return (
              <button
                type="button"
                key={key}
                ref={(node) => {
                  buttons.current[i] = node;
                }}
                disabled={tile.state !== "ready"}
                className={TILE + " relative hover:opacity-90 active:opacity-75 " + FOCUS_OUTLINE}
                aria-label={"Open evidence " + number}
                onClick={() => select(i)}
              >
                {tile.state === "decoding" && <StillSkeleton className="absolute inset-0" />}
                <img
                  className="size-full object-cover"
                  src={tile.src}
                  alt={"Report evidence " + number}
                  onLoad={() => finish(i, attempt, tile.src)}
                  onError={() => finish(i, attempt)}
                />
              </button>
            );
          })}
        </div>
        {tiles.some((t) => t.state === "error") && (
          <p role="alert" data-captain-prose="" className="mt-1 text-xs text-warning-text">
            Preview unavailable. Check that the file exists and is a PNG, JPEG, GIF or WebP up to 2
            MiB.
          </p>
        )}
      </div>
      {active !== null && current?.state === "ready" && (
        <div
          role="presentation"
          onKeyDown={(event) => {
            // Leave Escape and arrows for the native lightbox document listeners.
            if (/^[1-9los]$/iu.test(event.key)) event.stopPropagation();
          }}
        >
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
