// Photos from the web: ImageSearch (one photo found from a description) and
// Gallery (paths, https URLs and searches mixed, in a grid or a strip), opened
// full size in the shared viewer (viewer.tsx). Searches go to Wikimedia
// Commons through the backend (web/lookups.ts); every found photo is credited
// with its author, licence and Commons page, beside it and in the viewer.
import { useCallback, useContext, useEffect, useRef, useState } from "react";
import { UrlLink } from "@get-bb/plugin-sdk/app";
import { cn } from "@/lib/utils";
import { finiteNumber, isObject, list, optionalText, text, type Props } from "../values";
import { useImageSearch, type FoundImage, type SearchResult } from "../webLookups";
import { ErrorLine } from "./display";
import { HalfWrittenContext, useUiRuntime, type ImageSize } from "../runtime";
import { croppable, singleBox, tileLayout, type TileLayout } from "./gallery-logic";
import { decodedSize, imageSource, imageTarget, useImageUrl, WebOffLine, type ImageState } from "./media";
import { RISE, useEntrance } from "./motion";
import { ExpandButton, useViewer, type Viewable } from "./viewer";
import { Skeleton } from "@bb-plugins/ui/skeleton";

/** A Gallery tile's picture, once it can be shown. */
interface TilePicture {
  readonly url: string;
  readonly alt: string;
  readonly caption: string | null;
  readonly credit: FoundImage | null;
}

/** The viewer's credit line for a found photo. */
const VIEWER_CREDIT = "justify-center text-white/60 [&_a:hover]:text-white";

/** Photo credit: author and licence, linked to the file's Commons page (which holds the full attribution). Map cards use it too. */
export function Credit({ image, compact = false, className }: { image: FoundImage; compact?: boolean; className?: string }) {
  return (
    <p className={cn("flex min-w-0 items-center gap-1 text-[11px] leading-4 text-muted-foreground max-md:min-h-11 pointer-coarse:min-h-11", className)}>
      <span className="flex min-w-0 items-center gap-1" title={`${image.creator} · ${image.license}`}>
        <span className="min-w-0 truncate">{image.creator}</span>
        <span aria-hidden>·</span>
        {image.licenseUrl === null ? (
          <span className="truncate">{image.license}</span>
        ) : (
          <UrlLink href={image.licenseUrl} className="inline-flex min-w-0 touch-manipulation items-center underline-offset-2 hover:text-foreground hover:underline max-md:min-h-11 max-md:min-w-11 pointer-coarse:min-h-11 pointer-coarse:min-w-11">
            <span className="truncate">{image.license}</span>
          </UrlLink>
        )}
      </span>
      <span aria-hidden>·</span>
      <UrlLink
        href={image.sourceUrl}
        className="inline-flex shrink-0 touch-manipulation items-center underline-offset-2 hover:text-foreground hover:underline max-md:min-h-11 pointer-coarse:min-h-11"
        aria-label={`Source: ${image.title} on Wikimedia Commons`}
      >
        {compact ? "Commons" : "Wikimedia Commons"}
      </UrlLink>
    </p>
  );
}

const SKELETON = "motion-reduce:animate-none";
const FRAME = "relative block w-full overflow-hidden rounded-lg border border-border bg-surface-recessed";
export const ZOOM_BUTTON =
  "block w-full cursor-pointer hover:brightness-110 p-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-background";

/** A picture filling its box (cropped to it, or whole with `contain`), faded in once decoded. */
export function Fill({
  url,
  alt,
  onFailed,
  onDecoded,
  contain = false,
}: {
  url: string;
  alt: string;
  onFailed: () => void;
  onDecoded?: (picture: HTMLImageElement) => void;
  contain?: boolean;
}) {
  const [decoded, setDecoded] = useState<string | null>(null);
  const ready = decoded === url;
  return (
    <>
      {ready ? null : <Skeleton aria-hidden className={cn("absolute inset-0 rounded-none", SKELETON)} />}
      <img
        src={url}
        alt={alt}
        decoding="async"
        draggable={false}
        onLoad={(event) => {
          setDecoded(url);
          onDecoded?.(event.currentTarget);
        }}
        onError={onFailed}
        className={cn(
          "absolute inset-0 size-full transition-opacity duration-300 motion-reduce:transition-none",
          contain ? "object-contain" : "object-cover",
          ready ? "opacity-100" : "opacity-0",
        )}
      />
    </>
  );
}

/** Box shape and width per aspect: portrait and square photos stay narrower than the column. */
const ASPECTS = {
  wide: { box: "aspect-[16/9]", width: "w-full" },
  square: { box: "aspect-square", width: "w-full max-w-sm" },
  tall: { box: "aspect-[3/4]", width: "w-full max-w-xs" },
} as const;

/** A failed search stops shimmering but still occupies the credit's single row. */
function CreditSpace({ loading }: { loading: boolean }) {
  return (
    <div aria-hidden className="flex h-4 items-center max-md:h-11 pointer-coarse:h-11">
      {loading ? <Skeleton className={cn("h-4 w-2/3 rounded", SKELETON)} /> : null}
    </div>
  );
}

function searchFailure(query: string, found: SearchResult | null, image: ImageState, broken: string | null) {
  if ((found?.ok === false && found.off) || (image.status === "failed" && image.off)) {
    return <WebOffLine what={`Photo of “${query}”`} />;
  }
  if (found?.ok === false) return <p className="text-xs leading-5 text-muted-foreground">No photo found for “{query}”.</p>;
  if (image.status === "failed") return <ErrorLine message={`Couldn't show the photo of “${query}”: ${image.error}`} />;
  if (image.status === "ready" && broken === image.url) return <ErrorLine message={`Couldn't load the photo of “${query}”`} />;
  return null;
}

export function ImageSearch({ props }: { props: Props }) {
  const query = text(props.query).trim();
  const alt = optionalText(props.alt)?.trim() || query;
  const aspect = ASPECTS[props.aspect === "square" || props.aspect === "tall" ? props.aspect : "wide"];
  const found = useImageSearch(query);
  const image = useImageUrl(found?.ok ? found.image.url : null);
  const [broken, setBroken] = useState<string | null>(null);
  const url = image.status === "ready" ? image.url : null;
  const credit = found?.ok ? found.image : null;
  const { preview: open, viewer } = useViewer(
    url === null || credit === null ? [] : [{ url, originalUrl: credit.originalUrl ?? credit.sourceUrl, alt, caption: null, credit: <Credit image={credit} className={VIEWER_CREDIT} /> }],
  );

  if (query === "") return <ErrorLine message="ImageSearch needs a description to search for" />;
  // Keep the declared aspect ratio even on a miss. Collapsing the figure to
  // one line moves every control below it just as the search completes.
  const failure = searchFailure(query, found, image, broken);

  return (
    // data-bb-image-preview-ignore: these pictures have their own viewer; image-preview plugins must leave them alone.
    <figure data-bb-image-preview-ignore="" className={cn("m-0 flex min-w-0 flex-col gap-2", aspect.width)}>
      <div className={cn(FRAME, aspect.box)}>
        {failure !== null ? (
          <div className="absolute inset-0 flex flex-col overflow-y-auto overscroll-contain p-3 text-center wrap-anywhere [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
            <div className="my-auto">{failure}</div>
          </div>
        ) : url === null || credit === null ? (
          <Skeleton role="status" aria-label={`Finding a photo of ${query}`} className={cn("absolute inset-0 rounded-none", SKELETON)} />
        ) : (
          <button
            type="button"
            aria-label={`${alt}. View full size`}
            onClick={(event) => open(0, event.currentTarget)}
            className={cn(ZOOM_BUTTON, "absolute inset-0")}
          >
            <Fill url={url} alt={alt} onFailed={() => setBroken(url)} />
          </button>
        )}
      </div>
      {credit === null || failure !== null ? (
        <CreditSpace loading={failure === null} />
      ) : (
        <figcaption>
          <Credit image={credit} />
        </figcaption>
      )}
      {viewer}
    </figure>
  );
}

/** One Gallery entry, as written. */
interface Entry {
  readonly src: string | null;
  readonly query: string | null;
  readonly caption: string | null;
  readonly alt: string;
}

/** A path or https URL, or `{src|query, caption?, alt?}`; null when the item names no picture. */
function entry(item: unknown): Entry | null {
  if (typeof item === "string") return item.trim() === "" ? null : { src: item.trim(), query: null, caption: null, alt: "" };
  if (!isObject(item)) return null;
  const src = optionalText(item.src)?.trim() || null;
  const query = optionalText(item.query)?.trim() || null;
  if (src === null && query === null) return null;
  const caption = optionalText(item.caption)?.trim() || null;
  return { src, query: src === null ? query : null, caption, alt: optionalText(item.alt)?.trim() || caption || query || "" };
}

/** Above this many pictures (without `columns`) the gallery is one scrolling strip, not a tall grid. */
const STRIP_AFTER = 9;
const GRID_GAP = "0.5rem";

/**
 * The natural size `picture` (a path or an https URL) decoded at, and the
 * callback that records it. Remembered from an earlier decode, so a remounted
 * grid lays out at its final size on the first frame.
 */
function usePictureSize(picture: string | null): { size: ImageSize | null; onDecoded: (element: HTMLImageElement) => void } {
  const { loadImage } = useUiRuntime();
  const target = picture === null ? null : imageTarget(imageSource(picture.trim()));
  const [decoded, setDecoded] = useState<{ readonly target: string; readonly size: ImageSize } | null>(null);
  const size = target === null ? null : decoded?.target === target ? decoded.size : (loadImage?.size(target) ?? null);
  const onDecoded = (element: HTMLImageElement) => {
    const natural = decodedSize(element);
    if (target === null || natural === null) return;
    loadImage?.rememberSize(target, natural);
    setDecoded((previous) =>
      previous?.target === target && previous.size.width === natural.width && previous.size.height === natural.height
        ? previous
        : { target, size: natural },
    );
  };
  return { size, onDecoded };
}

type TileState = { readonly status: "ready"; readonly view: TilePicture } | { readonly status: "pending" } | { readonly status: "off" };

function Tile({
  entry: { src, query, caption, alt },
  layout,
  onState,
  onOpen,
  onExpand,
}: {
  entry: Entry;
  layout: TileLayout;
  onState: (state: TileState) => void;
  onOpen: (opener: HTMLButtonElement) => void;
  onExpand: (opener: HTMLButtonElement) => void;
}) {
  const rise = useEntrance<HTMLElement>(RISE);
  const found = useImageSearch(query ?? "");
  const credit = found?.ok ? found.image : null;
  const picture = src ?? credit?.url ?? null;
  const image = useImageUrl(picture);
  const { size, onDecoded } = usePictureSize(picture);
  const [broken, setBroken] = useState<string | null>(null);
  const url = image.status === "ready" && broken !== image.url ? image.url : null;
  const off = (found !== null && !found.ok && found.off === true) || (image.status === "failed" && image.off);
  const failure =
    found !== null && !found.ok && !off
      ? `No photo found for “${query}”`
      : image.status === "failed" && !off
        ? image.error
        : image.status === "ready" && broken === image.url
          ? "Couldn't load this picture"
          : null;

  useEffect(() => {
    onState(url !== null ? { status: "ready", view: { url, alt, caption, credit } } : off ? { status: "off" } : { status: "pending" });
  }, [url, alt, caption, credit, off, onState]);

  const label = caption ?? alt;
  // A strip or grid keeps uniform 4:3 thumbnails; the only column takes its picture's shape.
  const box = layout === "single" ? singleBox(size) : null;
  return (
    <figure ref={rise} className="m-0 flex w-full min-w-0 flex-col gap-2" style={box === null ? undefined : { maxWidth: box.maxWidth }}>
      <div className={cn(FRAME, box === null && "aspect-[4/3]")} style={box === null ? undefined : { aspectRatio: box.aspectRatio }}>
        {url !== null ? (
          <button
            type="button"
            aria-label={label === "" ? "View full size" : `${label}. View full size`}
            onClick={(event) => onOpen(event.currentTarget)}
            className={cn(ZOOM_BUTTON, "absolute inset-0")}
          >
            <Fill url={url} alt={alt} contain={box !== null || !croppable(size, credit !== null)} onDecoded={onDecoded} onFailed={() => setBroken(url)} />
          </button>
        ) : off || failure !== null ? (
          <span className="absolute inset-0 flex items-center justify-center p-3 text-center text-[11px] leading-4 text-muted-foreground">
            {off ? "Web lookups are off" : failure}
          </span>
        ) : (
          <Skeleton role="status" aria-label={label === "" ? "Loading picture" : `Loading ${label}`} className={cn("absolute inset-0 rounded-none", SKELETON)} />
        )}
        {url !== null ? <ExpandButton label={`Expand gallery: ${label || "picture"}`} onOpen={onExpand} className="right-2 top-2" /> : null}
      </div>
      {caption === null && query === null ? null : (
        <figcaption className="flex min-w-0 flex-col gap-1">
          {caption === null ? null : <span className="line-clamp-2 text-xs leading-4 text-foreground">{caption}</span>}
          {credit !== null ? <Credit image={credit} compact /> : query !== null ? <CreditSpace loading={!off && failure === null} /> : null}
        </figcaption>
      )}
    </figure>
  );
}

export function Gallery({ props }: { props: Props }) {
  // The number of pictures sets their size, so one shown early would shrink as the next arrives.
  return useContext(HalfWrittenContext) ? null : <Pictures props={props} />;
}

function Pictures({ props }: { props: Props }) {
  const items = list(props.images);
  const entries = items.map(entry);
  const requested = finiteNumber(props.columns);
  const columns = requested === null ? null : Math.min(6, Math.max(1, Math.round(requested)));
  const shown = entries.flatMap((item, index) => (item === null ? [] : [{ item, index }]));
  const strip = columns === null && shown.length > STRIP_AFTER;
  const [states, setStates] = useState<ReadonlyMap<number, TileState>>(() => new Map());
  const reporters = useRef(new Map<number, (state: TileState) => void>());

  /** A stable state callback per tile, so tiles don't re-report on every render. */
  const reporter = useCallback((index: number) => {
    let report = reporters.current.get(index);
    if (report === undefined) {
      report = (state: TileState) =>
        setStates((previous) => {
          const before = previous.get(index);
          if (before?.status === state.status && (state.status !== "ready" || (before.status === "ready" && before.view.url === state.view.url && before.view.credit === state.view.credit &&
              before.view.alt === state.view.alt && before.view.caption === state.view.caption))) {
            return previous;
          }
          return new Map(previous).set(index, state);
        });
      reporters.current.set(index, report);
    }
    return report;
  }, []);

  const views = shown.flatMap(({ index }) => {
    const state = states.get(index);
    return state?.status === "ready" ? [{ index, view: state.view }] : [];
  });
  const { preview, open, viewer } = useViewer(
    // Keyed by tile, so the shown photo and its zoom stay put while earlier tiles finish loading.
    views.map(({ index, view: { url, alt, caption, credit } }): Viewable => ({
      id: index,
      url,
      originalUrl: credit?.originalUrl ?? credit?.sourceUrl,
      alt: alt || `Gallery image ${index + 1}`,
      caption,
      credit: credit === null ? undefined : <Credit image={credit} className={VIEWER_CREDIT} />,
    })),
  );

  if (items.length === 0) return <ErrorLine message="Gallery needs images: paths, https URLs or {query} searches" />;
  // While streaming, the last item may not have its src or query yet.
  const unusable = entries.findIndex((item, index) => item === null && index < entries.length - 1);
  const allOff = shown.length > 0 && shown.every(({ index }) => states.get(index)?.status === "off");
  const count = shown.length;
  const auto = count === 1 ? 1 : count === 2 || count === 4 ? 2 : 3;
  const template = `repeat(auto-fill,minmax(max(min(8rem,100%),calc((100% - ${(columns ?? auto) - 1} * ${GRID_GAP}) / ${columns ?? auto})),1fr))`;

  return (
    <div data-bb-image-preview-ignore="" className="@container flex min-w-0 flex-col gap-2">
      {unusable === -1 ? null : <ErrorLine message={`Gallery item ${unusable + 1} needs a src (path or https URL) or a query`} />}
      <div
        role="list"
        aria-label="Gallery"
        className={
          strip
            ? "flex min-w-0 snap-x snap-mandatory gap-2 overflow-x-auto overscroll-x-contain pb-2 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
            : "grid min-w-0 gap-2"
        }
        style={strip ? undefined : { gridTemplateColumns: template }}
      >
        {shown.map(({ item, index }) => (
          <div role="listitem" key={index} className={strip ? "w-44 shrink-0 snap-start @md:w-52" : "min-w-0"}>
            <Tile
              entry={item}
              layout={tileLayout(strip, columns ?? auto)}
              onState={reporter(index)}
              onOpen={(button) => preview(views.findIndex((view) => view.index === index), button)}
              onExpand={(button) => open(views.findIndex((view) => view.index === index), button)}
            />
          </div>
        ))}
      </div>
      {allOff ? <WebOffLine what="Gallery pictures" /> : null}
      {viewer}
    </div>
  );
}
