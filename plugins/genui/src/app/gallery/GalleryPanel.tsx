// The Gen-UI Gallery page (/plugins/genui/gallery): every catalog component
// with the example specs in the plugin's gallery/ folder (gallery/<Component>.ui
// and gallery/<Component>-<variant>.ui), rendered exactly as in a chat reply,
// so components can be checked without a thread. `/gallery/<Component>` shows
// one component, `/gallery/<Component>-<variant>` one example, and
// `/gallery/usage` how often agents use each (UsagePanel.tsx). Picks and
// Form answers only show what they would put in the user's message; there is
// no thread composer to stage them in.
//
// Nothing on the page moves as it loads, a first visit included. Every
// example's name and size ship with the bundle (galleryLayout.ts), so the page
// is laid out at its final size on its first frame; the one listing call
// brings the sources the route shows; the examples on screen render before the
// first paint after it; the rest mount one per frame as they come near.
import {
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import { experimental_lazy, useBbNavigate, useRpc } from "@get-bb/plugin-sdk/app";
import { Skeleton } from "@bb-plugins/ui/skeleton";
import { Loading } from "../components/kit/loading";
import { compile } from "../../core/language";
import { COMPONENTS, type ComponentName } from "../../core/catalog";
import type { rpcContract } from "../../contract/rpc";
import type { GalleryExample } from "../block/FrameFooter";
import { GalleryHeader, groupAnchor, USAGE_PATH, type GallerySelection } from "./GalleryHeader";
import { componentsIn, GALLERY_GROUPS } from "./gallery-search";
import {
  GALLERY_BLOCK_PREFIX,
  GALLERY_FILES,
  GALLERY_IMAGES,
  queueMount,
  rememberEntryHeight,
  reservedEntryHeight,
  shippedSize,
} from "./galleryLayout";
import { LiveUi, RenderFailure, type AnswerTarget } from "../block/LiveUi";
import {
  useImageLoader,
  useLoadedData,
  useTextLoader,
  useVideoLoader,
} from "../block/useLoadedData";
import { useSourceChunks } from "../chunks";
import { useMotionScope } from "../components/kit/motion";
import { seedHeight } from "../block/reservedHeight";
import { UsageSkeleton } from "./UsageSkeleton";
import { GalleryDrawingHeight } from "../block/runtime";

// Replies load this module too, and few of them lead to the Usage page.
const UsagePanel = experimental_lazy(async () => ({
  default: (await import("./UsagePanel")).UsagePanel,
}));

const PANEL = "gallery";
const GALLERY_ANSWERS: AnswerTarget = { kind: "gallery" };
/** Below the screen, how far the pre-paint pass still mounts: examples above may settle shorter than they held. */
const PREPAINT_BELOW = 0.5;

type Listing =
  | { status: "loading" }
  /** `scope` is the route it failed for: another route's own listing is still on the way. */
  | { status: "failed"; message: string; scope: string }
  /**
   * `scope` is the route it read sources for: another route's sources are
   * still on the way. `generation` is the reload it answers; examples remount
   * when it changes.
   */
  | { status: "ready"; names: readonly string[]; scope: string; generation: number };

/** Sources read so far, by file, kept across routes; each listing replaces those in its scope. */
const sourceCache = new Map<string, string>();

function base(file: string): string {
  return file.replace(/\.ui$/, "");
}

function isComponent(name: string): name is ComponentName {
  return Object.hasOwn(COMPONENTS, name);
}

/** "Chart-funnel.ui" → Chart; files named after no component are left out. */
function componentOf(file: string): ComponentName | null {
  const name = base(file).split("-")[0];
  return isComponent(name) ? name : null;
}

/** Each component's example files, the plain one first. */
function examplesByComponent(names: readonly string[]): ReadonlyMap<ComponentName, string[]> {
  const byComponent = new Map<ComponentName, string[]>();
  for (const file of names) {
    const component = componentOf(file);
    if (component === null) continue;
    byComponent.set(component, [...(byComponent.get(component) ?? []), file]);
  }
  for (const files of byComponent.values())
    files.sort((a, b) => a.length - b.length || a.localeCompare(b));
  return byComponent;
}

/** Whether a listing for `scope` reads `file`'s source (as readGallery in server/files/gallery.ts decides). */
function inScope(file: string, scope: string): boolean {
  const name = base(file);
  return scope === "" || name === scope || name.split("-")[0] === scope;
}

/** Whether a listing that read sources for `answered` has answered for `scope` too. */
function covers(answered: string, scope: string | null): boolean {
  return answered === "" || answered === scope;
}

/**
 * The gallery's examples, and the sources of those `scope` shows (a component,
 * one example's base name, "" for all, or null for a route that shows none, which
 * asks for nothing). `version` changes as sources arrive; `reload` lists them again.
 */
function useGalleryListing(scope: string | null): {
  listing: Listing;
  version: number;
  reload: () => void;
} {
  const rpc = useRpc<typeof rpcContract>();
  const [listing, setListing] = useState<Listing>({ status: "loading" });
  const [generation, setGeneration] = useState(0);
  const [version, setVersion] = useState(0);
  useEffect(() => {
    if (scope === null) return;
    let live = true;
    const land = ({ names, sources }: { names: string[]; sources: Record<string, string> }) => {
      if (!live) return;
      // A file in scope the server listed without a source couldn't be read: its old source is no longer current.
      for (const file of names) {
        if (!inScope(file, scope)) continue;
        const source = sources[file];
        if (source === undefined) sourceCache.delete(file);
        else sourceCache.set(file, source);
      }
      setListing({ status: "ready", names, scope, generation });
      setVersion((value) => value + 1);
    };
    const fail = (cause: unknown) => {
      if (live)
        setListing({
          status: "failed",
          message: cause instanceof Error ? cause.message : String(cause),
          scope,
        });
    };
    void rpc.call("gallery_list", { scope }).then(land, fail);
    return () => {
      live = false;
    };
  }, [rpc, scope, generation]);
  // The examples keep their sources until the new ones land, then remount with them. A failure is loading again.
  const reload = useCallback(() => {
    setListing((previous) => (previous.status === "failed" ? { status: "loading" } : previous));
    setGeneration((value) => value + 1);
  }, []);
  return { listing, version, reload };
}

/** The content width of `element` (which has no padding), read once before paint and then from its ResizeObserver entries. */
function useContentWidth(element: RefObject<HTMLElement | null>): number | null {
  const [width, setWidth] = useState<number | null>(null);
  // One read before the first paint, so reservations hold their width-specific size from the first frame.
  useLayoutEffect(() => {
    const target = element.current;
    // Before paint on purpose: the width picks the reserved sizes of the first frame.
    // oxlint-disable-next-line react/set-state-in-effect
    if (target !== null && target.clientWidth > 0) setWidth(target.clientWidth);
  }, [element]);
  useEffect(() => {
    const target = element.current;
    if (target === null) return;
    const observer = new ResizeObserver(([entry]) => {
      const inline = entry?.contentBoxSize?.[0]?.inlineSize ?? entry?.contentRect.width ?? 0;
      if (inline > 0) setWidth(Math.round(inline));
    });
    observer.observe(target);
    return () => observer.disconnect();
  }, [element]);
  return width;
}

/** What `/gallery/<subPath>` shows: `<Component>` that component, `<file>` one example, nothing the index. */
type Route = {
  selected: string | null;
  component: ComponentName | null;
  file: string | undefined;
  selection: GallerySelection;
};

/** What the listing call reads sources for: the route's component or example, "" for every example, or null for none. */
function scopeOf(subPath: string): string | null {
  const path = decodeURIComponent(subPath);
  return path.split("/")[0] === USAGE_PATH ? null : path;
}

function routeOf(subPath: string, names: readonly string[]): Route {
  const selected = subPath === "" ? null : decodeURIComponent(subPath);
  if (selected === null)
    return { selected, component: null, file: undefined, selection: { kind: "index" } };
  const [first, group] = selected.split("/");
  if (first === USAGE_PATH) {
    return {
      selected,
      component: null,
      file: undefined,
      selection: { kind: "usage", group: GALLERY_GROUPS.find((name) => name === group) ?? null },
    };
  }
  if (isComponent(selected))
    return {
      selected,
      component: selected,
      file: undefined,
      selection: { kind: "component", name: selected },
    };
  const file = names.find((name) => base(name) === selected);
  const component = file === undefined ? null : componentOf(file);
  if (file === undefined || component === null)
    return { selected, component: null, file, selection: { kind: "missing", path: selected } };
  const variant = base(file).slice(component.length + 1) || "default";
  return {
    selected,
    component: null,
    file,
    selection: { kind: "example", name: component, variant },
  };
}

export function GalleryPanel({ subPath }: { subPath: string }) {
  const navigate = useBbNavigate();
  const { listing, version, reload } = useGalleryListing(scopeOf(subPath));
  const scroller = useRef<HTMLDivElement>(null);
  // The body's width, the width every example is laid out at.
  const body = useRef<HTMLDivElement>(null);
  const columnWidth = useContentWidth(body);
  const motion = useMotionScope();

  // Until the server lists them, the examples the bundle was measured with.
  const names = listing.status === "ready" ? listing.names : GALLERY_FILES;
  const generation = listing.status === "ready" ? listing.generation : 0;
  // Ready for this route only once its own sources are read; until then an unread one is pending, not missing.
  const listed = listing.status === "ready" && covers(listing.scope, scopeOf(subPath));
  const failed =
    listing.status === "failed" && listing.scope === scopeOf(subPath) ? listing.message : null;
  const examples = useMemo(() => examplesByComponent(names), [names]);
  const exampleCount = [...examples.values()].reduce((total, files) => total + files.length, 0);
  const route = routeOf(subPath, names);
  const eager = usePrepaintMount(body, scroller, version);

  const go = (path: string) => {
    navigate.toPluginPanel(PANEL, { subPath: path });
    scroller.current?.scrollTo({ top: 0 });
  };

  return (
    // BB's page frame doesn't scroll; the page is its own scroll container.
    // Under bb Monokai on a phone the page runs under the home indicator and pads its end by it.
    <div
      {...motion}
      ref={scroller}
      className="flex min-h-0 flex-1 flex-col overflow-y-auto mb-[calc(-1*var(--plugin-page-bottom-inset,0px))] pb-[var(--plugin-page-bottom-inset,0px)]"
    >
      <div data-gallery-column="" className="mx-auto flex w-full max-w-3xl flex-col px-5 pb-12">
        <GalleryHeader
          selection={route.selection}
          exampleCount={exampleCount}
          examples={examples}
          scroller={scroller}
          onGo={go}
          onReload={reload}
        />
        <div ref={body} data-gallery-body="" className="mt-6 flex flex-col gap-10">
          {route.selection.kind === "usage" ? (
            <Suspense fallback={<UsageSkeleton scan={null} />}>
              <UsagePanel group={route.selection.group} onOpen={go} />
            </Suspense>
          ) : failed !== null ? (
            <Notice>Couldn&apos;t list the examples: {failed}</Notice>
          ) : (
            <GalleryBody
              route={route}
              examples={examples}
              listed={listed}
              eager={eager}
              generation={generation}
              root={scroller}
              width={columnWidth}
              open={(file) => go(base(file))}
            />
          )}
        </div>
      </div>
    </div>
  );
}

/**
 * The examples on screen when sources arrive (`version`), found before that
 * frame paints. Entries stack in page order, so a binary search finds the
 * first one reaching the screen and the pass stops at the first one below it:
 * it reads a few entries on the way plus those on screen, wherever the page
 * is scrolled.
 */
function usePrepaintMount(
  body: RefObject<HTMLElement | null>,
  scroller: RefObject<HTMLElement | null>,
  version: number,
): ReadonlySet<string> {
  const [eager, setEager] = useState<ReadonlySet<string>>(NO_FILES);
  useLayoutEffect(() => {
    const view = scroller.current?.getBoundingClientRect();
    if (version === 0 || view === undefined || body.current === null) return;
    const entries = body.current.querySelectorAll<HTMLElement>("[data-gallery-entry]");
    let low = 0;
    let high = entries.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (entries[middle].getBoundingClientRect().bottom < view.top) low = middle + 1;
      else high = middle;
    }
    const shown = new Set<string>();
    for (let at = low; at < entries.length; at += 1) {
      if (entries[at].getBoundingClientRect().top > view.bottom + view.height * PREPAINT_BELOW)
        break;
      shown.add(entries[at].dataset.galleryEntry ?? "");
    }
    // Before paint on purpose: these examples render in the frame their sources land in.
    // oxlint-disable-next-line react/set-state-in-effect
    setEager(shown);
  }, [body, scroller, version]);
  return eager;
}

const NO_FILES: ReadonlySet<string> = new Set();

/** In place of an example the server may still list, at the height one of unknown size gets. */
const UNLISTED = <Loading label="Loading the example" className="h-40 rounded-lg" />;

/** The examples `route` shows, laid out at their measured sizes whether or not their sources have arrived. */
function GalleryBody({
  route,
  examples,
  listed,
  eager,
  generation,
  root,
  width,
  open,
}: {
  route: Route;
  examples: ReadonlyMap<ComponentName, string[]>;
  /** Whether the server has answered; until then sources are pending, not missing. */
  listed: boolean;
  /** Base names to mount before the next paint. */
  eager: ReadonlySet<string>;
  generation: number;
  root: RefObject<HTMLDivElement | null>;
  width: number | null;
  open: (file: string) => void;
}) {
  const example = (file: string, opens: (() => void) | null) => (
    <Example
      key={`${file}:${generation}`}
      file={file}
      source={sourceCache.get(file)}
      listed={listed}
      root={root}
      width={width}
      open={opens}
      eager={opens === null || eager.has(base(file))}
    />
  );
  const section = (name: ComponentName, titled: boolean) => (
    <section key={name} data-gallery-component={name} className="flex flex-col gap-1">
      {titled ? <h3 className="m-0 text-lg font-semibold text-foreground">{name}</h3> : null}
      {examples.get(name) === undefined ? (
        listed ? (
          <Notice>No example yet.</Notice>
        ) : (
          UNLISTED
        )
      ) : null}
      <div className="flex flex-col gap-5">
        {(examples.get(name) ?? []).map((file) => example(file, () => open(file)))}
      </div>
    </section>
  );
  if (route.file !== undefined) return example(route.file, null);
  if (route.component !== null) return section(route.component, false);
  if (route.selected !== null)
    return listed ? <Notice>No component or example named {route.selected}.</Notice> : UNLISTED;
  return GALLERY_GROUPS.map((group) => (
    <section key={group} id={groupAnchor(group)} className="flex flex-col gap-8">
      <h2 className="m-0 border-b border-border pb-2 text-sm font-semibold text-foreground">
        {group}
      </h2>
      {componentsIn(group).map((name) => section(name, true))}
    </section>
  ));
}

interface MarginWatch {
  readonly observer: IntersectionObserver;
  readonly update: Map<Element, (intersecting: boolean) => void>;
}

// One observer per scroller and margin. Queue entries still belong to the
// example so leaving either margin only cancels that example's own turn.
const visibleWatches = new Map<Element | null, MarginWatch>();
const nearbyWatches = new Map<Element | null, MarginWatch>();
const measurements = new Map<Element, (entry: ResizeObserverEntry) => void>();
let sizes: ResizeObserver | undefined;

function watchSize(element: Element, measure: (entry: ResizeObserverEntry) => void) {
  sizes ??= new ResizeObserver((entries) => {
    for (const entry of entries) measurements.get(entry.target)?.(entry);
  });
  measurements.set(element, measure);
  sizes.observe(element, { box: "border-box" });
  return () => {
    sizes?.unobserve(element);
    measurements.delete(element);
    if (!measurements.size) {
      sizes?.disconnect();
      sizes = undefined;
    }
  };
}

function marginWatch(root: Element | null, visible: boolean): MarginWatch {
  const watches = visible ? visibleWatches : nearbyWatches;
  const existing = watches.get(root);
  if (existing) return existing;
  const update = new Map<Element, (intersecting: boolean) => void>();
  const observer = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) update.get(entry.target)?.(entry.isIntersecting);
    },
    { root, rootMargin: visible ? "0px" : "1200px 0px" },
  );
  const watch = { observer, update };
  watches.set(root, watch);
  return watch;
}

function watchExample(
  element: HTMLDivElement,
  root: HTMLDivElement | null,
  mount: () => void,
  visible: boolean,
  onChange?: (queued: boolean) => void,
) {
  let leave: (() => void) | null = null;
  const { observer, update } = marginWatch(root, visible);
  update.set(element, (intersecting) => {
    if (intersecting === (leave !== null)) return;
    if (intersecting) leave = queueMount(mount, visible);
    else {
      leave?.();
      leave = null;
    }
    onChange?.(intersecting);
  });
  observer.observe(element);
  return () => {
    observer.unobserve(element);
    update.delete(element);
    if (!update.size) {
      observer.disconnect();
      (visible ? visibleWatches : nearbyWatches).delete(root);
    }
    leave?.();
  };
}

/**
 * One example, holding its measured size until it renders. Ones on screen
 * when sources arrive mount before that paint (`eager`); later, ones on screen
 * and then ones coming near mount one per frame (queueMount), so "All" stays
 * light and a jump never stalls.
 */
function Example({
  file,
  source,
  listed,
  root,
  width,
  open,
  eager,
}: {
  file: string;
  /** The spec's text, once read. */
  source: string | undefined;
  /** Whether the listing has answered: an unread source then means it couldn't be read. */
  listed: boolean;
  root: RefObject<HTMLDivElement | null>;
  /** The column's content width, once known. */
  width: number | null;
  /** Shows this example alone; null where it already is. */
  open: (() => void) | null;
  eager: boolean;
}) {
  const [near, setNear] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const entry = useRef<HTMLDivElement>(null);
  // Only the size it renders at untouched is remembered: an opened Source panel or Details is not its size.
  const touched = useRef(false);
  const ready = source !== undefined || listed;
  const due = near || eager;
  const whole = useSourceChunks((due ? source : undefined) ?? null, "ui");
  const shown = due && ready && (whole || source === undefined);

  // On screen or coming near: wait for a turn in the mount queue, on-screen
  // examples first (shimmering meanwhile), so a jump across the page never
  // renders every example it lands on or passes in one frame.
  const [waiting, setWaiting] = useState(false);
  useEffect(() => {
    const element = entry.current;
    if (near || element === null) return;
    const mount = () => setNear(true);
    const stopVisible = watchExample(element, root.current, mount, true, setWaiting);
    const stopComing = watchExample(element, root.current, mount, false);
    return () => {
      stopVisible();
      stopComing();
    };
  }, [near, root]);

  // A mounted example's settled height, for the next page that lays it out before mounting it.
  useEffect(() => {
    const element = entry.current;
    if (!shown || element === null) return;
    return watchSize(element, (item) => {
      const box = item.borderBoxSize?.[0];
      const inline = box?.inlineSize ?? item.contentRect.width;
      const block = box?.blockSize ?? item.contentRect.height;
      if (!touched.current && inline > 0 && block > 0) rememberEntryHeight(file, inline, block);
    });
  }, [shown, file]);

  const name = base(file);
  const dash = name.indexOf("-");
  const example: GalleryExample = {
    file,
    component: dash === -1 ? name : name.slice(0, dash),
    variant: dash === -1 ? null : name.slice(dash + 1),
    open,
    retryData: () => setAttempt((previous) => previous + 1),
  };
  const touch = () => {
    touched.current = true;
  };
  return (
    <div
      ref={entry}
      data-gallery-entry={name}
      className="flex flex-col"
      style={shown ? undefined : { height: reservedEntryHeight(file, width) }}
      onPointerDownCapture={touch}
      onClickCapture={touch}
      onKeyDownCapture={touch}
    >
      {shown ? (
        <ExampleBody key={attempt} example={example} source={source} width={width} />
      ) : ready && !waiting ? null : (
        // Its source is on the way, or it waits its turn on screen: the example's own box, shimmering (the Frame's my-3 margins kept).
        <Skeleton data-gallery-placeholder="" aria-hidden className="my-3 flex-1 rounded-xl" />
      )}
    </div>
  );
}

function ExampleBody({
  example,
  source,
  width,
}: {
  example: GalleryExample;
  source: string | undefined;
  width: number | null;
}) {
  const { file } = example;
  const stateKey = `${GALLERY_BLOCK_PREFIX}${file}`;
  // Before LiveUi mounts and reads it: the UI's measured size, held while what it Loads arrives.
  useState(() => {
    const size = width === null ? null : shippedSize(file, width);
    if (size !== null && width !== null) seedHeight(stateKey, width, size.block);
  });
  const text = source ?? "";
  const compiled = useMemo(() => compile(text), [text]);
  const data = useLoadedData("gallery", compiled.program);
  const loadImage = useImageLoader("gallery", null, GALLERY_IMAGES);
  const readText = useTextLoader("gallery");
  const loadVideo = useVideoLoader("gallery");

  if (source === undefined) return <Notice>Couldn&apos;t read {file}.</Notice>;
  if (compiled.program === null)
    return <RenderFailure source={text} diagnostics={compiled.diagnostics} gallery={example} />;
  const body = (
    <LiveUi
      program={compiled.program}
      compileDiagnostics={compiled.diagnostics}
      source={text}
      stateKey={stateKey}
      data={data}
      answers={GALLERY_ANSWERS}
      openFile={null}
      loadImage={loadImage}
      readText={readText}
      loadVideo={loadVideo}
      threadId={galleryThread()}
      blockKey={null}
      gallery={example}
    />
  );
  if (example.component !== "Diagram") return body;
  const drawing = width === null ? undefined : shippedSize(file, width)?.drawing;
  return <GalleryDrawingHeight.Provider value={drawing}>{body}</GalleryDrawingHeight.Provider>;
}

/**
 * The gallery belongs to no thread. Examples of components that read a
 * thread's own state (its checkout's changes, its subthreads) render against
 * the thread named by `?thread=thr_…`, and say they need one otherwise.
 */
function galleryThread(): string | null {
  const id = new URLSearchParams(window.location.search).get("thread");
  return id !== null && /^thr_[a-z0-9]+$/.test(id) ? id : null;
}

function Notice({ children }: { children: ReactNode }) {
  return (
    <p className="rounded-lg border border-border px-3 py-2 text-sm text-muted-foreground">
      {children}
    </p>
  );
}
