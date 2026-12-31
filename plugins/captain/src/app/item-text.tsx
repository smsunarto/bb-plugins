/**
 * An item's Markdown, with Captain's stored images where its writer put them.
 *
 * bb's Markdown takes no component for an image and draws its own, which cannot reserve
 * space, retry or step through an item's images. So `itemPieces` splits the text at each
 * image, bb draws the text between them, and this component draws the images.
 */
import { cn } from "@bb-plugins/ui/utils";
import { experimental_ImageLightbox as ImageLightbox, Markdown } from "@get-bb/plugin-sdk/app";
import {
  createContext,
  Fragment,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
} from "react";
import { itemPieces, type ItemImage } from "../contract/item-images.ts";
import { notAboutFile, type PreviewFailure } from "../contract/preview.ts";
import { usePageVisible } from "./banner-actions.tsx";
import { StillSkeleton } from "./banner-dismiss.tsx";
import { FOCUS_OUTLINE } from "./banner-tokens.ts";
import { SurfaceLive } from "./elapsed.tsx";
import { useCaptainMutation } from "./rpc-hooks.ts";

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
export const statusOf = (url: string, signal: AbortSignal) =>
  fetch(url, {
    method: "HEAD",
    redirect: "manual",
    signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
  }).then(
    ({ status, type, headers }) => {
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
function useImage(captainId: string, { id, src, failed: savedFailure }: ItemImage) {
  const [state, setState] = useState(FRESH);
  const [seen] = useState(() => known.has(src));
  const { step, tries, answered } = state;
  /** The browser has the image, or is loading it. */
  const placed = step === "loading" || step === "ready";
  const report = useCaptainMutation("itemImageResult").mutate;
  /** This image's own report, which `savedFailure` may not show yet. */
  const reported = useRef(false);
  const save = (result: { loaded: true } | { loaded: false; reason: PreviewFailure }) => {
    reported.current = !result.loaded;
    void report({ captainId, id, ...result }).catch(() => undefined);
  };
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
      if (savedFailure || reported.current) save({ loaded: true });
    },
    onError() {
      known.delete(src);
      if (tries < WAITS_MS.length) wait();
      else setState({ ...state, step: "checking" });
    },
  };
}

/** The tallest an image gets, whatever text comes with it. A click shows it at its full size. */
const TALLEST = "var(--captain-image-max)";
const IMAGE_MAX =
  "[--captain-image-max:var(--captain-page-image-max,20rem)] max-md:[--captain-image-max:var(--captain-page-image-max,7rem)]";
/**
 * The box an image will fill, known before it loads. Images in a row share its width by
 * shape, so they stand at one height, and each wraps once it would be under 10rem tall.
 */
function boxOf({ width, height }: ItemImage): CSSProperties {
  const ratio = width / height;
  return {
    aspectRatio: ratio,
    maxHeight: TALLEST,
    maxWidth: `min(100%, ${width}px, calc(${TALLEST} * ${ratio}))`,
    flex: `${ratio} 1 ${ratio * 10}rem`,
  };
}

/**
 * True in a page or a side panel tab, where text and images still loading shimmer. False in the
 * banner above the message box, which keeps their space and stays still.
 */
export const LoadingShimmer = createContext(false);

/** A failed image drops the muted fill, on which amber is under 4.5:1 in bb's light theme. */
function InlineImage(props: {
  captainId: string;
  image: ItemImage;
  open: (button: HTMLButtonElement) => void;
  onReady: () => void;
}) {
  const { captainId, image, open, onReady } = props;
  const { placed, ready, whole, failed, retry, onLoad, onError } = useImage(captainId, image);
  const caption = image.caption || "Image";
  const shimmers = useContext(LoadingShimmer);
  return (
    <span
      data-captain-image=""
      title={caption}
      style={boxOf(image)}
      className={cn(
        "relative flex min-h-11 min-w-11 overflow-hidden rounded-md border border-border text-xs",
        failed ? "items-center justify-center text-warning-text" : "bg-muted",
      )}
    >
      {shimmers && !whole && !failed ? (
        <StillSkeleton aria-hidden className="absolute inset-0 rounded-none" />
      ) : null}
      {placed && (
        <img
          className={cn("m-0! block size-full max-w-none object-contain", !whole && "invisible")}
          src={image.src}
          alt={caption}
          onLoad={() => {
            onLoad();
            onReady();
          }}
          onError={onError}
        />
      )}
      {ready || failed ? (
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

/** The most of a text the loading reserve reads: more than its box can show at any width. */
const RESERVE_CHARS = 4000;
const RESERVE_LINES = 12;

/** One line of a text's loading reserve: where it starts, its words, and whether it is a heading. */
type ReserveLine = { at: number; text: string; heading: boolean };

/**
 * The lines that hold a text's height while bb's Markdown loads (it renders an empty
 * `aria-busy` box first), so the banner does not shrink and grow back as the text arrives: its
 * first `lines` non-empty source lines, one block each as bb's Markdown sets them, wrapped by
 * the browser at the real width. It reads at most `RESERVE_CHARS`, however long the text is.
 */
export function planReserve(content: string, lines: number): ReserveLine[] {
  const shown: ReserveLine[] = [];
  for (
    let start = 0, budget = RESERVE_CHARS;
    shown.length < lines && start < content.length && budget > 0;
  ) {
    const nl = content.indexOf("\n", start);
    const end = nl === -1 || nl - start > budget ? Math.min(content.length, start + budget) : nl;
    const text = content.slice(start, end).trim();
    const at = start;
    budget -= end - start + 1;
    start = end + 1;
    if (!text) continue;
    const marker = /^#{1,6}\s+/u.exec(text);
    shown.push({
      at,
      text: marker ? text.slice(marker[0].length) : text,
      heading: marker !== null,
    });
  }
  return shown;
}

/** Holds a text's place until bb's Markdown has drawn it; a shimmer over each line, or nothing. */
function TextReserve(props: { text: string; className: string | undefined; shimmers: boolean }) {
  const { text, className, shimmers } = props;
  const Line = shimmers ? StillSkeleton : "span";
  return (
    <div
      aria-hidden
      data-plan-reserve=""
      className={cn("hidden select-none [[aria-busy=true]+&]:block", !shimmers && "invisible")}
    >
      <div className={cn(className, "break-words whitespace-pre-wrap")}>
        {planReserve(text, RESERVE_LINES).map((line) => (
          <div
            key={line.at}
            // bb's Markdown gives a heading these margins; other blocks have none collapsed.
            className={line.heading ? "mt-4 mb-2 font-semibold first:mt-0" : undefined}
          >
            {/* The words size the line but stay out of the page's text. */}
            <Line
              data-text={line.text}
              className={cn(
                "before:content-[attr(data-text)]",
                shimmers && "inline box-decoration-clone text-transparent",
              )}
            />
          </div>
        ))}
      </div>
    </div>
  );
}

export function ItemText(props: { captainId: string; content: string; className?: string }) {
  const { captainId, content, className } = props;
  const shimmers = useContext(LoadingShimmer);
  const pieces = useMemo(() => itemPieces(content, captainId), [content, captainId]);
  /** The `key` of the image in the lightbox. */
  const [active, select] = useState<string | null>(null);
  /** The `key` of each image that has loaded, which the lightbox can step to. */
  const [ready, setReady] = useState<ReadonlySet<string>>(() => new Set());
  const opener = useRef<HTMLButtonElement>(null);
  // One element for each text, so opening an image draws none of them again.
  const drawn = useMemo(
    () =>
      pieces.map((piece, index) =>
        "text" in piece ? (
          // oxlint-disable-next-line react/no-array-index-key -- a text's pieces have no other name
          <Fragment key={index}>
            {/* Hidden while empty, so the reserve alone holds the space. */}
            <Markdown content={piece.text} className={cn(className, "aria-busy:hidden")} />
            <TextReserve text={piece.text} className={className} shimmers={shimmers} />
          </Fragment>
        ) : (
          <div
            // oxlint-disable-next-line react/no-array-index-key -- as above
            key={index}
            data-captain-images=""
            className="flex min-w-0 flex-wrap items-start gap-2"
          >
            {piece.images.map((image) => (
              <InlineImage
                key={image.key}
                captainId={captainId}
                image={image}
                open={(button) => {
                  opener.current = button;
                  select(image.key);
                }}
                onReady={() => setReady((all) => new Set(all).add(image.key))}
              />
            ))}
          </div>
        ),
      ),
    [pieces, captainId, className, shimmers],
  );
  const steps =
    active === null
      ? []
      : pieces
          .flatMap((piece) => ("text" in piece ? [] : piece.images))
          .filter(({ key }) => ready.has(key) || key === active);
  const pos = steps.findIndex(({ key }) => key === active);
  const shown = steps[pos];
  // A new text without it closes the lightbox for good.
  if (active !== null && !shown) select(null);
  return (
    <>
      <div className={cn("flex min-w-0 flex-col gap-2", IMAGE_MAX)}>{drawn}</div>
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
            onPrevious={() => select(steps[pos - 1]?.key ?? active)}
            onNext={() => select(steps[pos + 1]?.key ?? active)}
            onClose={() => {
              select(null);
              requestAnimationFrame(() => opener.current?.focus());
            }}
          />
        </div>
      ) : null}
    </>
  );
}
