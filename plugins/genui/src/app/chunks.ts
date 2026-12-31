// The app's code, in chunks: bb's page registers the slots with this table and
// loads the rest as a reply or the gallery needs it. What nearly every block
// uses (the language, layout, text, tables, buttons) comes with `reply`; the
// other components come by the kind of block that uses them.
import { useEffect, useMemo, useState, type ComponentType } from "react";
import type { ComponentName } from "../core/catalog";
import type { PropsOf } from "../core/language/types";
import type { FenceLanguage } from "../core/reply/reply";

/** Draws one component from the props the evaluator built. */
export type Renderer<N extends ComponentName> = ComponentType<{ props: PropsOf<N> }>;

const CHUNKS = {
  reply: () => import("./reply/renderers"),
  gallery: () => import("./gallery/renderers"),
  app: () => import("./app-block/AppBlock"),
  prose: () => import("./components/content/prose"),
  charts: () => import("./components/data/charts"),
  code: () => import("./components/data/code"),
  drawing: () => import("./components/data/drawing"),
  inputs: () => import("./components/inputs/index"),
  widgets: () => import("./components/widgets/widgets"),
  media: () => import("./components/media/index"),
  videoReview: () => import("./components/media/VideoReview"),
  project: () => import("./components/project/index"),
  dev: () => import("./components/dev/index"),
  manage: () => import("./components/manage/index"),
  evidence: () => import("./components/evidence/index"),
  agent: () => import("./components/agent/agentWork"),
} as const;

export type ChunkName = keyof typeof CHUNKS;
export type Chunks = { [C in ChunkName]: Awaited<ReturnType<(typeof CHUNKS)[C]>> };
/** The chunks that export a renderer for `N` under its own name. */
type ChunkWith<N extends ComponentName> = {
  [C in ChunkName]: Chunks[C] extends { readonly [Name in N]: Renderer<N> } ? C : never;
}[ChunkName];

/** The chunk of each component that doesn't come with `reply` (block/render.tsx draws those). */
export const CHUNK_OF = {
  Entity: "prose",
  Sources: "prose",
  Hotspots: "prose",
  Walkthrough: "prose",
  List: "prose",
  Calendar: "prose",
  Chart: "charts",
  Sparkline: "charts",
  Gauge: "charts",
  SegmentedBar: "charts",
  CalendarHeatmap: "charts",
  Code: "code",
  Snippet: "code",
  Diff: "code",
  Diagram: "drawing",
  Slider: "inputs",
  Stepper: "inputs",
  Toggle: "inputs",
  Choice: "inputs",
  Radio: "inputs",
  Select: "inputs",
  Checklist: "inputs",
  ListEditor: "inputs",
  Input: "inputs",
  TextArea: "inputs",
  DateInput: "inputs",
  Rating: "inputs",
  Form: "inputs",
  OptionCards: "inputs",
  Swatches: "inputs",
  EditableTable: "inputs",
  FollowUps: "inputs",
  Carousel: "inputs",
  Timer: "widgets",
  Quiz: "widgets",
  Flashcards: "widgets",
  Video: "media",
  ImageSearch: "media",
  Gallery: "media",
  Map: "media",
  VideoReview: "videoReview",
  Changes: "project",
  Commits: "project",
  PullRequest: "project",
  Threads: "project",
  Tests: "project",
  Json: "project",
  Findings: "dev",
  Benchmark: "dev",
  Waterfall: "dev",
  Plan: "manage",
  Decision: "manage",
  Estimate: "manage",
  Environments: "manage",
  Board: "manage",
  Roadmap: "manage",
  Status: "manage",
  Compare: "evidence",
  Plugins: "evidence",
  Acceptance: "evidence",
  Handoff: "agent",
  Agents: "agent",
  Retries: "agent",
  Waiting: "agent",
} as const satisfies { readonly [N in ComponentName]?: ChunkWith<N> };

export type ChunkedName = keyof typeof CHUNK_OF;

export function isChunked(name: string): name is ChunkedName {
  return Object.hasOwn(CHUNK_OF, name);
}

/** What has arrived, so a block bb unmounts and mounts again draws at once. */
const arrived: { [C in ChunkName]?: Chunks[C] } = {};
const loading = new Map<ChunkName, Promise<Chunks[ChunkName]>>();

export function loadChunk<C extends ChunkName>(name: C): Promise<Chunks[C]> {
  const running = loading.get(name);
  if (running !== undefined) return running as Promise<Chunks[C]>;
  const load = (CHUNKS[name]() as Promise<Chunks[C]>).then(
    (chunk) => (arrived[name] = chunk),
    (error: unknown) => {
      loading.delete(name);
      throw error;
    },
  );
  loading.set(name, load);
  return load;
}

/** A chunk once it is here, and a way to ask again when it couldn't be fetched. */
export function useChunk<C extends ChunkName>(name: C) {
  const [state, setState] = useState<"loading" | "failed" | "here">("loading");
  const chunk = arrived[name];
  const wanted = chunk === undefined && state === "loading";
  useEffect(() => {
    if (!wanted) return;
    let live = true;
    const settle = (next: "here" | "failed") => (live ? setState(next) : undefined);
    void loadChunk(name).then(
      () => settle("here"),
      () => settle("failed"),
    );
    return () => {
      live = false;
    };
  }, [name, wanted]);
  return { chunk, failed: state === "failed", retry: () => setState("loading") };
}

/** The chunks that draw these components. */
export function chunksOf(components: Iterable<string>): readonly ChunkName[] {
  return [...new Set([...components].filter(isChunked).map((name) => CHUNK_OF[name]))];
}

/** The chunks a block needs, read off its text: the language may not be here yet. */
export function chunksFor(source: string, language: FenceLanguage): readonly ChunkName[] {
  return language === "app"
    ? ["app"]
    : chunksOf(Array.from(source.matchAll(/\b([A-Z]\w*)\s*\(/g), ([, name = ""]) => name));
}

/**
 * Whether a block can appear whole: every chunk its source names is here, or
 * couldn't be fetched, when the part it draws offers a retry. Stays true once
 * it is: what a reply adds while it streams waits in its own place. A null
 * source isn't known yet.
 */
export function useSourceChunks(source: string | null, language: FenceLanguage): boolean {
  const [whole, setWhole] = useState(false);
  const missing = useMemo(
    () =>
      source === null
        ? null
        : chunksFor(source, language).filter((name) => arrived[name] === undefined),
    [source, language],
  );
  useEffect(() => {
    if (missing === null || missing.length === 0) return;
    let live = true;
    void Promise.allSettled(missing.map((name) => loadChunk(name))).then(() =>
      live ? setWhole(true) : undefined,
    );
    return () => {
      live = false;
    };
  }, [missing]);
  const ready = whole || missing?.length === 0;
  if (ready && !whole) setWhole(true);
  return ready;
}
