// A static markdown rendering of an evaluated UI for clients that cannot run
// it (mobile app, notifications, CLI): readable on a phone, no HTML.
import { AGENT_TEXT } from "./components/agent/markdown";
import { CONTENT_TEXT } from "./components/content/markdown";
import { DATA_TEXT } from "./components/data/markdown";
import { DEV_TEXT } from "./components/dev/markdown";
import { EVIDENCE_TEXT } from "./components/evidence/markdown";
import { INPUTS_TEXT } from "./components/inputs/markdown";
import { LAYOUT_TEXT } from "./components/layout/markdown";
import { MANAGE_TEXT } from "./components/manage/markdown";
import { MEDIA_TEXT } from "./components/media/markdown";
import { PROJECT_TEXT } from "./components/project/markdown";
import {
  projectRequestKey,
  type ProjectRequest,
  type ProjectResult,
} from "./components/project/project";
import {
  blocks,
  fence,
  paragraphs,
  type Formatters,
  type GroupText,
  type Props,
  type SearchedImage,
  type Shows,
} from "./components/text";
import { WIDGETS_TEXT } from "./components/widgets/markdown";
import { compile } from "./language";
import type { LoadedData } from "./language/data";
import { evaluate, initialState } from "./language/evaluate";
import { walkNodes, type UiNode, type Value } from "./language/types";
import type { ComponentName } from "./catalog";

/** A readable, non-interactive markdown rendering of an evaluated UI, for clients that can't run it (mobile app, notifications, CLI). Uses the current state values. */
export function toMarkdown(roots: readonly UiNode[]): string {
  return toMarkdownWithProject(roots, new Map(), new Map());
}

/** Compile and evaluate a spec, keeping invalid source in a fence so nothing is lost. */
export function specToMarkdown(source: string, data?: ReadonlyMap<string, LoadedData>): string {
  const { program } = compile(source);
  if (program === null) return fence(source, "ui");
  return toMarkdown(evaluate(program, initialState(program, data), data).roots);
}

/**
 * toMarkdown with ImageSearch and Gallery `{query}` items shown as the photos
 * `images` found for them (see imageSearches), and Map places as the photos
 * `photos` found for their Wikipedia articles (see wikiPhotos).
 */
export function toMarkdownWithImages(
  roots: readonly UiNode[],
  images: ReadonlyMap<string, SearchedImage | null>,
  photos: ReadonlyMap<string, SearchedImage | null> = new Map(),
): string {
  return toMarkdownWithProject(roots, images, new Map(), photos);
}

/** Explicit local images shown by components, deduplicated for preflight. Web lookups stay separate. */
export function localImages(roots: readonly UiNode[]): string[] {
  return shownImages(roots).filter(
    (src) => !/^[a-z][a-z0-9+.-]*:/i.test(src) || /^[a-z]:[\\/]/i.test(src),
  );
}

/** Explicit images shown by components that are links to the web, https or not. */
export function linkedImages(roots: readonly UiNode[]): string[] {
  return shownImages(roots).filter((src) => /^https?:\/\//i.test(src));
}

/** What `read` finds in the evaluated nodes, in order, without repeats or blanks. */
export function shown(
  roots: readonly UiNode[],
  read: (shows: Shows, props: Props) => readonly (Value | undefined)[] | undefined,
): string[] {
  const found = new Set<string>();
  walkNodes(roots, (node) => {
    const shows = SHOWS[node.type as ComponentName];
    for (const value of (shows && read(shows, node.props as Props)) ?? [])
      if (typeof value === "string" && value.trim() !== "") found.add(value.trim());
  });
  return [...found];
}

const shownImages = (roots: readonly UiNode[]) =>
  shown(roots, (shows, props) => shows.images?.(props));

/** The image searches in evaluated nodes (ImageSearch queries, Gallery `{query}` items). */
export const imageSearches = (roots: readonly UiNode[]): string[] =>
  shown(roots, (shows, props) => shows.searches?.(props));

/** The Wikipedia articles Map places name for their photos. */
export const wikiPhotos = (roots: readonly UiNode[]): string[] =>
  shown(roots, (shows, props) => shows.photos?.(props));

// ── Project components that read BB (Changes, Commits, Threads) ──

/** What the project components' and the agent ones' props get wrong, one line each, for check_ui. */
const problems = (
  roots: readonly UiNode[],
  read: (shows: Shows, props: Props) => string | null,
): string[] => shown(roots, (shows, props) => [read(shows, props)]);

/** Why a Project node's props can't be read, one line per node, for check_ui. */
export const projectProblems = (roots: readonly UiNode[]): string[] =>
  problems(roots, (shows, props) => {
    const request = shows.request?.(props);
    return request === undefined || request.ok ? null : request.error;
  });

/** Local (bb-plugins): what the Agent components' readers refuse, anywhere in the tree, so check_ui fails on it. */
export const agentProblems = (roots: readonly UiNode[]): string[] =>
  problems(roots, (shows, props) => shows.problem?.(props) ?? null);

/** The BB reads the evaluated nodes need (Changes, Commits, Threads, Environments, Plugins), in order, without repeats. */
export function projectRequests(roots: readonly UiNode[]): ProjectRequest[] {
  const requests = new Map<string, ProjectRequest>();
  walkNodes(roots, (node) => {
    const request = SHOWS[node.type as ComponentName]?.request?.(node.props as Props);
    if (request?.ok) requests.set(projectRequestKey(request.value), request.value);
  });
  return [...requests.values()];
}

/** toMarkdownWithImages with Changes, Commits and Threads shown as what BB answered (`answers`, by `projectRequestKey`). */
export function toMarkdownWithProject(
  roots: readonly UiNode[],
  images: ReadonlyMap<string, SearchedImage | null>,
  answers: ReadonlyMap<string, ProjectResult>,
  photos: ReadonlyMap<string, SearchedImage | null> = new Map(),
): string {
  return paragraphs(
    blocks(roots, false, { formatters: FORMATTERS, images, photos, projectAnswers: answers }),
  );
}

/** Recordings across every nested card and tab, for check_ui. */
export const localVideos = (roots: readonly UiNode[]): string[] =>
  shown(roots, (shows, props) => shows.videos?.(props));

// ── The groups' formatters, as one table by component name ──

const GROUPS: readonly GroupText[] = [
  LAYOUT_TEXT,
  CONTENT_TEXT,
  DATA_TEXT,
  INPUTS_TEXT,
  WIDGETS_TEXT,
  MEDIA_TEXT,
  PROJECT_TEXT,
  DEV_TEXT,
  MANAGE_TEXT,
  EVIDENCE_TEXT,
  AGENT_TEXT,
];

const FORMATTERS: Formatters = {
  ...Object.assign({}, ...GROUPS.map(({ markdown }) => markdown)),
  Error: (node) => `_(error: ${(node as Extract<UiNode, { type: "Error" }>).props.message})_`,
  Loading: (node) => `_(loading ${(node as Extract<UiNode, { type: "Loading" }>).props.path})_`,
};

const SHOWS: { readonly [Name in ComponentName]?: Shows } = Object.assign(
  {},
  ...GROUPS.map(({ shows }) => shows),
);
