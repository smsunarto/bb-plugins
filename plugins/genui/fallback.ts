// Plain-markdown version of a reply for places that show message text without
// running the UI: the CLI, SDK consumers and other agents. ```ui blocks become
// their static markdown rendering (ChatGPT keeps a `fallbackMarkdown` beside
// every UI for the same reason); ```app blocks become a one-line pointer.
// Image searches and Map places' Wikipedia photos are resolved first, when a
// finder is given, so the markdown shows the photos the UI would.
import { mapLimit } from "./project/environments";
import {
  collectLoads,
  compile,
  compileStreaming,
  dataKey,
  evaluate,
  formatDiagnostics,
  initialState,
  probeInteractions,
  type DataRequest,
  type LoadedData,
} from "./core";
import {
  agentProblems,
  imageSearches,
  linkedImages,
  localImages,
  localVideos,
  projectProblems,
  projectRequests,
  specToMarkdown,
  toMarkdownWithProject,
  wikiPhotos,
  type SearchedImage,
} from "./core/markdown";
import { projectRequestKey, type ProjectRequest, type ProjectResult } from "./core/project";
import type { UiNode } from "./core/types";

/** Fetches one file a spec reads: parsed for Load, raw text for Snippet. */
type Loader = (request: DataRequest) => Promise<LoadedData>;

/** Finds the photos a rendering shows, or null (nothing found, or web lookups off). */
interface ImageFinder {
  /** An image search's photo (ImageSearch, Gallery `{query}`). */
  search(query: string): Promise<SearchedImage | null>;
  /** A Wikipedia article's lead photo (Map places' `wiki`). */
  photo(title: string): Promise<SearchedImage | null>;
}

/** Reads BB state for Changes, Commits, Threads, Environments and Plugins. */
export type ProjectReader = (request: ProjectRequest) => Promise<ProjectResult>;

async function findAll(keys: readonly string[], find: (key: string) => Promise<SearchedImage | null>): Promise<Map<string, SearchedImage | null>> {
  return new Map(await Promise.all(keys.map(async (key) => [key, await find(key)] as const)));
}

/** `roots` as markdown, with image searches, Wikipedia photos and BB reads resolved. */
async function rootsMarkdown(roots: readonly UiNode[], find: ImageFinder | undefined, project: ProjectReader | undefined): Promise<string> {
  const requests = project === undefined ? [] : projectRequests(roots);
  const [images, photos, answers] = await Promise.all([
    find === undefined ? new Map() : findAll(imageSearches(roots), (query) => find.search(query)),
    find === undefined ? new Map() : findAll(wikiPhotos(roots), (title) => find.photo(title)),
    Promise.all(requests.map(async (request) => [projectRequestKey(request), await project!(request)] as const)),
  ]);
  return toMarkdownWithProject(roots, images, new Map(answers), photos);
}

interface Fence {
  /** Line indexes of the opening and closing fence lines. */
  open: number;
  close: number;
  language: string;
  body: string;
}

const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})\s*([A-Za-z0-9_-]*)/;

/** Top-level fenced blocks, matching CommonMark's closing rule (same character, at least as long). */
function findFences(lines: readonly string[]): Fence[] {
  const fences: Fence[] = [];
  for (let index = 0; index < lines.length; index++) {
    const open = FENCE_OPEN.exec(lines[index] ?? "");
    if (open === null) continue;
    const marker = open[1] ?? "```";
    const closing = new RegExp(`^ {0,3}${marker[0] === "`" ? "`" : "~"}{${marker.length},}\\s*$`);
    let close = index + 1;
    while (close < lines.length && !closing.test(lines[close] ?? "")) close++;
    fences.push({
      open: index,
      close,
      language: (open[2] ?? "").toLowerCase(),
      body: lines.slice(index + 1, close).join("\n"),
    });
    index = close;
  }
  return fences;
}

/** A ```ui (or ~~~ui) fence opening anywhere in the text, as findFences reads one. */
const UI_FENCE_OPEN = /^ {0,3}(?:`{3,}|~{3,})\s*ui(?![A-Za-z0-9_-])/im;

/**
 * Whether the text may hold a ```ui block: one regex test, so a reply without
 * one skips hashing, storage reads and compiling. False means brokenUiBlocks
 * would find nothing.
 */
export function mayHaveUiBlock(text: string): boolean {
  return UI_FENCE_OPEN.test(text);
}

/**
 * Local (bb-plugins): the reply's ```ui blocks that show an error card or
 * drop part of themselves, numbered from 1 in reply order, each with its
 * compile errors. Warnings and unclosed fences don't count.
 */
export function brokenUiBlocks(text: string): { readonly block: number; readonly errors: string }[] {
  const lines = text.split("\n");
  // An unclosed fence is a cut-off reply, not a broken block.
  const blocks = findFences(lines).filter((fence) => fence.language === "ui" && fence.close < lines.length);
  return blocks.flatMap((fence, index) => {
    const errors = compile(fence.body).diagnostics.filter((diagnostic) => diagnostic.severity === "error");
    return errors.length === 0 ? [] : [{ block: index + 1, errors: formatDiagnostics(errors) }];
  });
}

function appPointer(html: string): string {
  const title = /<title>([^<]{1,120})<\/title>/i.exec(html)?.[1]?.trim();
  return `_Interactive app${title ? `: ${title}` : ""}. Open this reply in BB to use it._`;
}

async function uiMarkdown(spec: string, load: Loader, find: ImageFinder | undefined, project: ProjectReader | undefined): Promise<string> {
  const { program } = compileStreaming(spec);
  const requests = program === null ? [] : collectLoads(program);
  const data = new Map(await Promise.all(requests.map(async (request) => [dataKey(request), await load(request)] as const)));
  const compiled = compile(spec);
  // A spec that doesn't compile comes back as its source in a fence.
  if (compiled.program === null) return specToMarkdown(spec, data);
  const { roots } = evaluate(compiled.program, initialState(compiled.program, data), data);
  return rootsMarkdown(roots, find, project);
}

/** The reply with every ```ui and ```app block replaced by readable markdown. */
export async function renderReplyMarkdown(text: string, load: Loader, find?: ImageFinder, project?: ProjectReader): Promise<string> {
  const lines = text.split("\n");
  const fences = findFences(lines).filter((fence) => fence.language === "ui" || fence.language === "app");
  if (fences.length === 0) return text;
  const output: string[] = [];
  let next = 0;
  for (const fence of fences) {
    output.push(...lines.slice(next, fence.open));
    output.push(fence.language === "app" ? appPointer(fence.body) : await uiMarkdown(fence.body, load, find, project));
    next = fence.close + 1;
  }
  output.push(...lines.slice(next));
  return output.join("\n");
}

type MediaLoader = (path: string) => Promise<{ readonly ok: true } | { readonly ok: false; readonly error: string }>;

/** Each of `paths` (once) that `loader` can't load, as `path: error`; none without a loader. */
async function mediaProblems(paths: readonly string[], loader: MediaLoader | undefined): Promise<string[]> {
  if (loader === undefined) return [];
  // A few at a time: one slow host shouldn't hold up the rest, nor many large files load at once.
  const problems = await mapLimit([...new Set(paths)], 4, async (path) => {
    const result = await loader(path);
    return result.ok ? [] : [`${path}: ${result.error}`];
  });
  return problems.flat();
}

/** Web images the block can't show: not https, or `check` can't fetch it. None without a checker. */
function linkedImageProblems(links: readonly string[], check: MediaLoader | undefined): Promise<string[]> {
  return mediaProblems(
    links,
    check && (async (url) => (/^http:/i.test(url) ? { ok: false, error: "only https:// images load; use an https link" } : check(url))),
  );
}

/**
 * Local (bb-plugins): the Agent components' reader errors, at first render and
 * after each interaction tried, the latter named by the interaction.
 */
function agentCheck(roots: readonly UiNode[], probed: ReturnType<typeof probeInteractions>): string[] {
  const initial = agentProblems(roots);
  return [
    ...initial,
    ...probed.interactionRoots.flatMap((after, index) => {
      const added = agentProblems(after).filter((problem) => !initial.includes(problem));
      return added.length === 0 ? [] : [`After ${probed.interactions[index]}:\n${added.join("\n")}`];
    }),
  ];
}

/**
 * What the check_ui tool tells the agent about one ```ui block: why it fails
 * to compile, which files Load and Snippet can't read, which images don't load, evaluation errors, the
 * errors its inputs cause once used (each slider end, toggle, option...),
 * and otherwise the text version of what the user will see.
 */
export async function checkSpec(
  spec: string,
  load: Loader,
  find?: ImageFinder,
  project?: ProjectReader,
  loadImage?: MediaLoader,
  loadVideo?: MediaLoader,
  checkLinkedImage?: MediaLoader,
): Promise<{ readonly ok: boolean; readonly report: string }> {
  const compiled = compile(spec);
  if (compiled.program === null) {
    return { ok: false, report: `The block does not compile:\n${formatDiagnostics(compiled.diagnostics)}` };
  }
  const requests = collectLoads(compiled.program);
  const loaded = await Promise.all(requests.map(async (request) => [request, await load(request)] as const));
  const data = new Map(loaded.map(([request, result]) => [dataKey(request), result] as const));
  const state = initialState(compiled.program, data);
  const initial = evaluate(compiled.program, state, data);
  const { roots, diagnostics } = initial;
  const probed = probeInteractions(compiled.program, state, initial, data);
  const shown = [roots, ...probed.interactionRoots];
  const imageProblems = [
    ...(await mediaProblems(shown.flatMap(localImages), loadImage)),
    ...(await linkedImageProblems(shown.flatMap(linkedImages), checkLinkedImage)),
    ...(await mediaProblems(shown.flatMap(localVideos), loadVideo)),
  ];
  const problems = [
    ...imageProblems,
    ...loaded.flatMap(([request, result]) => (result.ok ? [] : [`${request.path}: ${result.error}`])),
    ...(diagnostics.length > 0 ? [formatDiagnostics(diagnostics)] : []),
    ...projectProblems(roots),
    ...agentCheck(roots, probed),
    ...probed.failures.map(({ probe, diagnostics }) => `After ${probe.describe}:\n${formatDiagnostics(diagnostics)}`),
  ];
  const tried = probed.tried === 0 ? "" : ` Tried ${probed.tried} interaction${probed.tried === 1 ? "" : "s"}.`;
  const preview = `Text version of what the user will see:\n\n${await rootsMarkdown(roots, find, project)}`;
  // Local (bb-plugins): a passing block still names what compile corrected, so the agent learns the right form.
  const warnings = compiled.diagnostics.filter((d) => d.severity === "warning");
  const corrected = warnings.length === 0 ? "" : ` It renders, with these warnings; write it that way next time:\n${formatDiagnostics(warnings)}\n\n`;
  return problems.length === 0
    ? { ok: true, report: `No errors.${tried}${corrected || " "}${preview}` }
    : { ok: false, report: `Fix before replying:\n${problems.join("\n")}\n\n${preview}` };
}
