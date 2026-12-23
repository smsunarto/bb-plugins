/**
 * An item's Markdown, with Captain's stored images where its writer put them.
 *
 * bb's Markdown takes no component for an image and draws its own, which cannot reserve
 * space, retry or step through an item's images. So `readItemText` leaves a code span in
 * each image's place, and this component draws its images beside that span and hides it.
 */
import { cn } from "@bb-plugins/ui/utils";
import { Icon } from "@bb-plugins/ui/icon";
import { experimental_ImageLightbox as ImageLightbox, Markdown } from "@get-bb/plugin-sdk/app";
import {
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
} from "react";
import { createPortal, flushSync } from "react-dom";
import {
  readItemText,
  rowOfMarker,
  type ImageRow,
  type ItemImage,
} from "../contract/item-images.ts";
import { notAboutFile, type PreviewFailure } from "../contract/preview.ts";
import { usePageVisible } from "./banner-actions.tsx";
import { FOCUS_OUTLINE } from "./banner-tokens.ts";
import { SurfaceLive } from "./elapsed.tsx";
import { useCaptainMutation } from "./rpc-hooks.ts";
import { useDeckPreview } from "./triage-deck.tsx";

/** Images this page has shown, which the browser paints again at once. */
const known = new Set<string>();
export const forgetImages = () => known.clear();

/** After the first and the second failed try. */
const WAITS_MS = [1000, 4000];
/** After every later one, until the server answers. Paused while nobody can see the image. */
const OUTAGE_WAIT_MS = 15_000;
type State = {
  step: "loading" | "waiting" | "checking" | "failed" | "ready";
  /** Failed tries so far. */
  tries: number;
  /** The server served the image after its last failure, so one more failure is the image's own. */
  answered: boolean;
};
const FRESH: State = { step: "loading", tries: 0, answered: false };

/** The status behind a failed `<img>`, which does not say. Null when it is not about the image. */
const statusOf = (url: string, signal: AbortSignal) =>
  fetch(url, {
    redirect: "manual",
    signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
  }).then(
    ({ status, type, headers, body }) => {
      void body?.cancel();
      // A sign-in redirect, or a page where the image should be.
      const page =
        type === "opaqueredirect" || /text\/html/iu.test(headers.get("Content-Type") ?? "");
      return page || notAboutFile(status) ? null : status;
    },
    () => null,
  );

/**
 * One image in one place. Nothing interrupts a try: a slow image keeps its one request.
 * Only an answer about the image itself fails it. Anything else is an outage, and the image
 * keeps trying.
 */
function useImage(captainId: string, { id, src }: ItemImage) {
  const [state, setState] = useState(FRESH);
  const [seen] = useState(() => known.has(src));
  const { step, tries, answered } = state;
  /** The browser has the image, or is loading it. */
  const placed = step === "loading" || step === "ready";
  const report = useCaptainMutation("itemImageResult").mutate;
  const save = (result: { loaded: true } | { loaded: false; reason: PreviewFailure }) =>
    void report({ captainId, id, ...result }).catch(() => undefined);
  const visible = usePageVisible();
  const live = useContext(SurfaceLive) && visible;
  // A new object each time, as React ignores the one it holds.
  const restart = () => setState({ ...FRESH });
  const wait = () => setState({ ...FRESH, step: "waiting", tries: tries + 1 });
  const again = () => setState({ ...state, step: "loading" });
  function fail(reason: PreviewFailure) {
    setState({ ...state, step: "failed" });
    save({ loaded: false, reason });
  }

  async function check(signal: AbortSignal) {
    const status = await statusOf(src, signal);
    if (signal.aborted) return;
    if (status === null) wait();
    else if (status >= 400) fail(`HTTP ${status}`);
    else if (answered) fail("decode failed");
    // It answers now, so one more try tells a passed outage from a broken image.
    else setState({ ...state, step: "loading", answered: true });
  }
  useEffect(() => {
    const end = new AbortController();
    const { signal } = end;
    if (step === "checking") void check(signal);
    if (!placed) window.addEventListener("online", restart, { signal });
    return () => end.abort();
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- each state runs its own step once
  }, [state]);
  useEffect(() => {
    if (step !== "waiting" || !live) return;
    const timer = setTimeout(again, WAITS_MS[tries - 1] ?? OUTAGE_WAIT_MS);
    return () => clearTimeout(timer);
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- one wait for each state
  }, [state, live]);
  useEffect(() => {
    // Back in view: try at once. An image that just mounted is never waiting.
    if (step === "waiting" && live) again();
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- runs only when the view changes
  }, [live]);

  return {
    placed,
    ready: step === "ready",
    /** Any image not shown before stays hidden until it is whole. */
    whole: step === "ready" || seen,
    /** Shows Retry: the image failed, or the server has been away for longer than a moment. */
    failed: step === "failed" || (!placed && tries > WAITS_MS.length),
    retry: restart,
    onLoad() {
      if (step !== "loading") return;
      setState({ ...state, step: "ready" });
      known.add(src);
      // Any page may have saved a failure since this one last showed the image.
      save({ loaded: true });
    },
    onError() {
      known.delete(src);
      if (tries < WAITS_MS.length) wait();
      else setState({ ...state, step: "checking" });
    },
  };
}

/** The tallest an image gets: a banner leaves about this much between its title and buttons. */
const TALLEST = "var(--captain-image-max, min(20rem, 32svh))";
/**
 * The box an image will fill, known before it loads. Images in a row share its width by
 * shape, so they stand at one height, and each wraps once it would be under 10rem tall.
 */
function boxOf({ width, height }: ItemImage, block: boolean): CSSProperties {
  const ratio = width / height;
  return {
    aspectRatio: ratio,
    maxHeight: TALLEST,
    maxWidth: `min(100%, ${width}px, calc(${TALLEST} * ${ratio}))`,
    ...(block ? { flex: `${ratio} 1 ${ratio * 10}rem` } : { width: `${ratio * 10}rem` }),
  };
}

type ImageProps = {
  captainId: string;
  image: ItemImage;
  block: boolean;
  thumbs: boolean;
  onReady: () => void;
  open: (button: HTMLButtonElement) => void;
};
/**
 * One frame for a thumbnail and for the image it opens to, so the image loads once. A
 * line-high thumbnail is too small to press: More opens the text. A failed image drops the
 * muted fill, on which amber is under 4.5:1 in bb's light theme.
 */
function InlineImage({ captainId, image, block, thumbs, onReady, open }: ImageProps) {
  const { placed, ready, whole, failed, retry, onLoad, onError } = useImage(captainId, image);
  const caption = image.caption || "Image";
  useEffect(() => {
    if (ready) onReady();
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- tells the item once
  }, [ready]);
  return (
    <span
      data-captain-image=""
      title={caption}
      style={thumbs ? { aspectRatio: image.width / image.height } : boxOf(image, block)}
      className={cn(
        "relative min-w-0 overflow-hidden text-xs",
        thumbs
          ? "mr-1 inline-flex h-[1lh] max-w-full rounded-xs align-top"
          : "min-h-11 min-w-11 rounded-md border",
        !thumbs && (block ? "flex" : "inline-flex align-middle"),
        failed ? "items-center justify-center text-warning-text" : "bg-muted",
      )}
    >
      {placed && (
        <img
          className={cn("m-0! block size-full max-w-none object-contain", !whole && "invisible")}
          src={image.src}
          alt={caption}
          onLoad={onLoad}
          onError={onError}
        />
      )}
      {thumbs && failed ? (
        <Icon name="AlertTriangle" aria-label={caption} className="size-3" />
      ) : null}
      {!thumbs && (ready || failed) ? (
        <button
          type="button"
          data-captain-open=""
          title={caption}
          aria-label={failed ? `Retry image: ${caption}` : `Open image: ${caption}`}
          // `!`: a collapsed detail hides the buttons of bb's own code blocks.
          className={cn(
            "absolute inset-0 flex! flex-col items-center justify-center gap-0.5",
            FOCUS_OUTLINE,
            failed ? "hover:underline" : "cursor-zoom-in hover:bg-foreground/5",
          )}
          onClick={(event) => (failed ? retry() : open(event.currentTarget))}
        >
          {failed ? (
            <>
              <span>Retry</span>
              <span className="max-w-full truncate px-2 text-muted-foreground">{caption}</span>
            </>
          ) : null}
        </button>
      ) : null}
    </span>
  );
}

type Place = { host: HTMLElement; row: number };
/** An element beside each marker bb's Markdown has drawn, kept up as bb fills it in or redraws it. */
function usePlaces(rows: ImageRow[]) {
  const root = useRef<HTMLDivElement>(null);
  const [places, setPlaces] = useState<Place[]>([]);
  useLayoutEffect(() => {
    const node = root.current;
    if (!node || rows.length === 0) return setPlaces((old) => (old.length ? [] : old));
    const hosts = new Map<HTMLElement, HTMLElement>();
    const release = (marker: HTMLElement) => {
      hosts.get(marker)?.remove();
      hosts.delete(marker);
      marker.style.removeProperty("display");
    };
    const find = () => {
      const found = new Map<HTMLElement, number>();
      for (const code of node.querySelectorAll("code")) {
        const row = rowOfMarker(code.textContent);
        if (row !== null && row < rows.length) found.set(code, row);
      }
      for (const marker of hosts.keys()) if (!found.has(marker)) release(marker);
      return [...found].map(([marker, row]) => {
        const host = hosts.get(marker) ?? document.createElement("span");
        host.dataset.captainImages = "";
        hosts.set(marker, host);
        if (marker.nextSibling !== host) marker.after(host);
        marker.style.display = "none";
        return { host, row };
      });
    };
    const same = (a: Place[], b: Place[]) =>
      a.length === b.length &&
      a.every(({ host, row }, i) => host === b[i]!.host && row === b[i]!.row);
    let shown = find();
    setPlaces(shown);
    // Before the browser paints what bb drew, so the marker never shows.
    const drawn = new MutationObserver(() => {
      const next = find();
      if (same(shown, next)) return;
      shown = next;
      flushSync(() => setPlaces(next));
    });
    drawn.observe(node, { childList: true, characterData: true, subtree: true });
    return () => {
      drawn.disconnect();
      for (const marker of hosts.keys()) release(marker);
    };
  }, [rows]);
  return { root, places };
}

export function ItemText(props: {
  captainId: string;
  content: string;
  className?: string;
  /** Images as thumbnails one line tall, for a preview that clips whole lines. */
  thumbs?: boolean;
}) {
  const { captainId, content, className, thumbs = false } = props;
  const { text, rows } = useMemo(() => readItemText(content, captainId), [content, captainId]);
  const { root, places } = usePlaces(rows);
  const all = rows.flatMap(({ images }, row) =>
    images.map((image, i) => ({ image, at: `${row}.${i}` })),
  );
  const [ready, setReady] = useState<ReadonlySet<string>>(new Set());
  const [active, select] = useState<string | null>(null);
  const opener = useRef<HTMLButtonElement>(null);
  const steps = all.filter(({ image, at }) => ready.has(at + image.id));
  const pos = steps.findIndex(({ at }) => at === active);
  const shown = steps[pos]?.image;
  useDeckPreview(shown !== undefined);
  return (
    <div ref={root} className="contents">
      <Markdown content={text} className={className} />
      {places.map(({ host, row }) => {
        const { images, block } = rows[row] ?? { images: [], block: false };
        return createPortal(
          <span
            className={
              thumbs
                ? undefined
                : block
                  ? "my-2 flex min-w-0 flex-wrap items-start gap-2"
                  : "contents"
            }
          >
            {images.map((image, i) => {
              const at = `${row}.${i}`;
              return (
                <InlineImage
                  key={at + image.id}
                  captainId={captainId}
                  image={image}
                  block={block}
                  thumbs={thumbs}
                  onReady={() => setReady((old) => new Set(old).add(at + image.id))}
                  open={(button) => {
                    opener.current = button;
                    select(at);
                  }}
                />
              );
            })}
          </span>,
          host,
          String(row),
        );
      })}
      {shown ? (
        <div>
          <span hidden data-captain-lightbox="" />
          <ImageLightbox
            isOpen
            mediaType="image"
            imageSrc={shown.src}
            imageAlt={shown.caption || "Image"}
            title={shown.caption || "Image"}
            hasMultipleImages={steps.length > 1}
            navigationStatus={`${pos + 1} / ${steps.length}`}
            previousDisabled={pos === 0}
            nextDisabled={pos === steps.length - 1}
            onPrevious={() => select(steps[pos - 1]?.at ?? active)}
            onNext={() => select(steps[pos + 1]?.at ?? active)}
            onClose={() => {
              select(null);
              requestAnimationFrame(() => opener.current?.focus());
            }}
          />
        </div>
      ) : null}
    </div>
  );
}
