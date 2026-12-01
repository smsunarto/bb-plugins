// The Gen-UI Gallery page (/plugins/genui/gallery): every catalog component
// with the example specs in the plugin's gallery/ folder (gallery/<Component>.ui
// and gallery/<Component>-<variant>.ui), rendered exactly as in a chat reply,
// so components can be checked without a thread. `/gallery/<Component>` shows
// one component, `/gallery/<Component>-<variant>` one example. Picks and
// Form answers only show what they would put in the user's message; there is
// no thread composer to stage them in.
//
// Nothing on the page moves as it loads: the one listing call brings every
// example's source, examples on screen render before the first paint after
// it, and one not yet mounted keeps the height it last settled at.
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import { useBbNavigate, useRpc } from "@get-bb/plugin-sdk/app";
import { compile } from "../core";
import { COMPONENTS, type ComponentName } from "../core/catalog";
import type { rpcContract } from "../server";
import type { GalleryExample } from "./FrameFooter";
import { GalleryHeader, groupAnchor, type GallerySelection } from "./GalleryHeader";
import { componentsIn, GALLERY_GROUPS } from "./gallery-search";
import { LiveUi, RenderFailure, type AnswerTarget } from "./LiveUi";
import { useImageLoader, useLoadedData, useTextLoader, useVideoLoader } from "./useLoadedData";
import { useMotionScope } from "./components/motion";
import { persistedStore } from "./reservedHeight";

const PANEL = "gallery";
const GALLERY_ANSWERS: AnswerTarget = { kind: "gallery" };

type Listing =
  | { status: "loading" }
  | { status: "failed"; message: string }
  /** `generation` is the reload this listing answers; examples remount when it changes. */
  | { status: "ready"; names: string[]; sources: Readonly<Record<string, string>>; generation: number };

/** Height an example takes before it has been measured at this width: the old fixed placeholder. */
export const UNMEASURED_HEIGHT = 160;
/** Each example's height as it last settled, at the column width it was laid out at. */
const entryHeights = persistedStore("bb.genui.gallery-heights", 400);
/** Widths this close lay an example out alike (as in reservedHeight.ts). */
const WIDTH_TOLERANCE = 4;

/** The height to hold for `file` before it mounts in a column `width` wide. */
export function reservedEntryHeight(file: string, width: number | null): number {
  const entry = width === null ? null : entryHeights.store().entry(file);
  return entry !== null && width !== null && Math.abs(entry[0] - width) <= WIDTH_TOLERANCE ? entry[1] : UNMEASURED_HEIGHT;
}

/** Examples waiting to mount off screen, in the order they came near. */
const mountQueue: (() => void)[] = [];
let pumping = false;

/** Mounts the next queued example in a task of its own after the next frame, until none wait. */
function pump(): void {
  pumping = true;
  requestAnimationFrame(() =>
    setTimeout(() => {
      mountQueue.shift()?.();
      if (mountQueue.length > 0) pump();
      else pumping = false;
    }, 0),
  );
}

/**
 * Queues `mount` for an example coming near the screen: one runs per task,
 * after a frame, so the page paints and answers input between them. Returns
 * a function that takes `mount` out of the queue.
 */
export function queueMount(mount: () => void): () => void {
  mountQueue.push(mount);
  if (!pumping) pump();
  return () => {
    const at = mountQueue.indexOf(mount);
    if (at !== -1) mountQueue.splice(at, 1);
  };
}

function rememberEntryHeight(file: string, width: number, height: number): void {
  const store = entryHeights.store();
  const entry = store.entry(file);
  if (entry !== null && entry[0] === Math.round(width) && entry[1] === Math.round(height)) return;
  store.set(file, width, height);
  entryHeights.save();
}

const NO_NAMES: readonly string[] = [];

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
  for (const files of byComponent.values()) files.sort((a, b) => a.length - b.length || a.localeCompare(b));
  return byComponent;
}

/** The gallery's examples and their sources; `reload` lists them again. */
function useGalleryListing(): { listing: Listing; reload: () => void } {
  const rpc = useRpc<typeof rpcContract>();
  const [listing, setListing] = useState<Listing>({ status: "loading" });
  const [generation, setGeneration] = useState(0);
  useEffect(() => {
    let live = true;
    rpc.call("gallery_list", {}).then(
      ({ names, sources }) => live && setListing({ status: "ready", names, sources, generation }),
      (cause: unknown) => live && setListing({ status: "failed", message: cause instanceof Error ? cause.message : String(cause) }),
    );
    return () => {
      live = false;
    };
  }, [rpc, generation]);
  const reload = useCallback(() => setGeneration((value) => value + 1), []);
  return { listing, reload };
}

/** The content width of `element`, from its ResizeObserver entries; null until the first. */
function useContentWidth(element: RefObject<HTMLElement | null>): number | null {
  const [width, setWidth] = useState<number | null>(null);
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
type Route = { selected: string | null; component: ComponentName | null; file: string | undefined; selection: GallerySelection };

function routeOf(subPath: string, names: readonly string[]): Route {
  const selected = subPath === "" ? null : decodeURIComponent(subPath);
  if (selected === null) return { selected, component: null, file: undefined, selection: { kind: "index" } };
  if (isComponent(selected)) return { selected, component: selected, file: undefined, selection: { kind: "component", name: selected } };
  const file = names.find((name) => base(name) === selected);
  const component = file === undefined ? null : componentOf(file);
  if (file === undefined || component === null) return { selected, component: null, file, selection: { kind: "missing", path: selected } };
  const variant = base(file).slice(component.length + 1) || "default";
  return { selected, component: null, file, selection: { kind: "example", name: component, variant } };
}

export function GalleryPanel({ subPath }: { subPath: string }) {
  const navigate = useBbNavigate();
  const { listing, reload } = useGalleryListing();
  const scroller = useRef<HTMLDivElement>(null);
  // The column's content width, the width every example is laid out at.
  const column = useRef<HTMLDivElement>(null);
  const columnWidth = useContentWidth(column);
  const motion = useMotionScope();

  const ready = listing.status === "ready" ? listing : null;
  const names = ready?.names ?? NO_NAMES;
  const examples = useMemo(() => examplesByComponent(names), [names]);
  const exampleCount = [...examples.values()].reduce((total, files) => total + files.length, 0);
  const route = routeOf(subPath, names);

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
      <div ref={column} className="mx-auto flex w-full max-w-3xl flex-col px-5 pb-12">
        <GalleryHeader
          selection={route.selection}
          exampleCount={listing.status === "ready" ? exampleCount : listing.status}
          examples={examples}
          scroller={scroller}
          onGo={go}
          onReload={reload}
        />
        <div className="mt-6 flex flex-col gap-10">
          {listing.status === "loading" ? (
            <Notice>Loading examples…</Notice>
          ) : listing.status === "failed" ? (
            <Notice>Couldn&apos;t list the examples: {listing.message}</Notice>
          ) : (
            <GalleryBody
              route={route}
              examples={examples}
              sources={listing.sources}
              generation={listing.generation}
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

/** The listed examples `route` shows. */
function GalleryBody({
  route,
  examples,
  sources,
  generation,
  root,
  width,
  open,
}: {
  route: Route;
  examples: ReadonlyMap<ComponentName, string[]>;
  sources: Readonly<Record<string, string>>;
  generation: number;
  root: RefObject<HTMLDivElement | null>;
  width: number | null;
  open: (file: string) => void;
}) {
  const section = (name: ComponentName, titled: boolean) => (
    <ComponentSection
      key={name}
      name={name}
      files={examples.get(name) ?? []}
      sources={sources}
      generation={generation}
      root={root}
      width={width}
      open={open}
      titled={titled}
    />
  );
  if (route.file !== undefined)
    return <Example key={`${route.file}:${generation}`} file={route.file} source={sources[route.file]} root={root} width={width} open={null} eager />;
  if (route.component !== null) return section(route.component, false);
  if (route.selected !== null) return <Notice>No component or example named {route.selected}.</Notice>;
  return GALLERY_GROUPS.map((group) => (
    <section key={group} id={groupAnchor(group)} className="flex flex-col gap-8">
      <h2 className="m-0 border-b border-border pb-2 text-sm font-semibold text-foreground">{group}</h2>
      {componentsIn(group).map((name) => section(name, true))}
    </section>
  ));
}

/** A component's examples; `titled` names it above them (the index), not on its own page, whose header does. */
function ComponentSection({
  name,
  files,
  sources,
  generation,
  root,
  width,
  open,
  titled = true,
}: {
  name: ComponentName;
  files: readonly string[];
  sources: Readonly<Record<string, string>>;
  generation: number;
  root: RefObject<HTMLDivElement | null>;
  width: number | null;
  open: (file: string) => void;
  titled?: boolean;
}) {
  return (
    <section data-gallery-component={name} className="flex flex-col gap-1">
      {titled ? <h3 className="m-0 text-lg font-semibold text-foreground">{name}</h3> : null}
      {files.length === 0 ? <Notice>No example yet.</Notice> : null}
      <div className="flex flex-col gap-5">
        {files.map((file) => (
          <Example
            key={`${file}:${generation}`}
            file={file}
            source={sources[file]}
            root={root}
            width={width}
            open={() => open(file)}
          />
        ))}
      </div>
    </section>
  );
}

/**
 * One example. Off-screen ones mount once they come near, one per frame
 * (queueMount), so "All" stays light; until then they hold the height they
 * last settled at in a column this wide. Ones on screen mount at once, and
 * those on screen when the listing lands before it paints.
 */
function Example({
  file,
  source,
  root,
  width,
  open,
  eager = false,
}: {
  file: string;
  /** The spec's text; undefined when the server couldn't read it. */
  source: string | undefined;
  root: RefObject<HTMLDivElement | null>;
  /** The column's content width, once known. */
  width: number | null;
  /** Shows this example alone; null where it already is. */
  open: (() => void) | null;
  eager?: boolean;
}) {
  const [near, setNear] = useState(eager);
  const entry = useRef<HTMLDivElement>(null);

  // The observer reports only after a frame has painted, which would show a
  // placeholder in place of every example on screen. Every Example's layout
  // effect in this commit reads before any of them writes: one layout.
  useLayoutEffect(() => {
    const element = entry.current;
    const scroller = root.current;
    if (near || element === null || scroller === null) return;
    const view = scroller.getBoundingClientRect();
    const box = element.getBoundingClientRect();
    // Half a screen past the bottom too: examples above may settle shorter than they held.
    if (box.bottom >= view.top && box.top <= view.bottom + view.height / 2) setNear(true);
  }, [near, root]);

  // On screen: mount now. Coming near: wait for a turn in the mount queue,
  // so a jump across the page doesn't render every example it passes in one frame.
  useEffect(() => {
    const element = entry.current;
    if (near || element === null) return;
    let leave: (() => void) | null = null;
    const mount = () => setNear(true);
    const visible = new IntersectionObserver((entries) => entries.some((item) => item.isIntersecting) && mount(), {
      root: root.current,
    });
    const coming = new IntersectionObserver(
      (entries) => {
        const intersecting = entries.at(-1)?.isIntersecting ?? false;
        if (intersecting && leave === null) leave = queueMount(mount);
        else if (!intersecting && leave !== null) {
          leave();
          leave = null;
        }
      },
      { root: root.current, rootMargin: "1200px 0px" },
    );
    visible.observe(element);
    coming.observe(element);
    return () => {
      visible.disconnect();
      coming.disconnect();
      leave?.();
    };
  }, [near, root]);

  // A mounted example's settled height, for the next page that lays it out before mounting it.
  useEffect(() => {
    const element = entry.current;
    if (!near || element === null) return;
    const observer = new ResizeObserver(([item]) => {
      const box = item?.borderBoxSize?.[0];
      const inline = box?.inlineSize ?? item?.contentRect.width ?? 0;
      const block = box?.blockSize ?? item?.contentRect.height ?? 0;
      if (inline > 0 && block > 0) rememberEntryHeight(file, inline, block);
    });
    observer.observe(element, { box: "border-box" });
    return () => observer.disconnect();
  }, [near, file]);

  const name = base(file);
  const dash = name.indexOf("-");
  const example: GalleryExample = {
    file,
    component: dash === -1 ? name : name.slice(0, dash),
    variant: dash === -1 ? null : name.slice(dash + 1),
    open,
  };
  return (
    <div
      ref={entry}
      data-gallery-entry={name}
      className="flex flex-col"
      style={near ? undefined : { height: reservedEntryHeight(file, width) }}
    >
      {near ? <ExampleBody example={example} source={source} /> : null}
    </div>
  );
}

function ExampleBody({ example, source }: { example: GalleryExample; source: string | undefined }) {
  const { file } = example;
  const text = source ?? "";
  const compiled = useMemo(() => compile(text), [text]);
  const data = useLoadedData("gallery", compiled.program);
  const loadImage = useImageLoader("gallery");
  const readText = useTextLoader("gallery");
  const loadVideo = useVideoLoader("gallery");

  if (source === undefined) return <Notice>Couldn&apos;t read {file}.</Notice>;
  if (compiled.program === null) return <RenderFailure source={text} diagnostics={compiled.diagnostics} gallery={example} />;
  return (
    <LiveUi
      program={compiled.program}
      compileDiagnostics={compiled.diagnostics}
      source={text}
      stateKey={`bb.genui.gallery:${file}`}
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
  return <p className="rounded-lg border border-border px-3 py-2 text-sm text-muted-foreground">{children}</p>;
}
