import { readFileSync } from "node:fs";
import { dataKey, parseDataFile, type LoadedData } from "./data";
import { compile, evaluate, formatDiagnostics, initialState } from "./index";
import { projectRequests, specToMarkdown, toMarkdown, toMarkdownWithProject } from "./markdown";
import { projectRequestKey, type ProjectRequest, type ProjectResult } from "./project";
import type { UiNode, UiState, Value } from "./types";

function compileOrThrow(source: string) {
  const { program, diagnostics } = compile(source);
  if (program === null) throw new Error(formatDiagnostics(diagnostics));
  return program;
}

/** Compiles and evaluates `source` to UI nodes, throwing formatted diagnostics on error. */
export function roots(source: string): UiNode[] {
  const program = compileOrThrow(source);
  return evaluate(program, initialState(program)).roots;
}

/** Reads a file under `plugins/genui/gallery/`. */
export function gallery(path: string): string {
  return readFileSync(new URL(`../gallery/${path}`, import.meta.url), "utf8");
}

/** Reads a text fixture under `plugins/genui/gallery/data/`. */
export function galleryData(name: string): string {
  return gallery(`data/${name}`);
}

/** Parses a JSON fixture under `plugins/genui/gallery/data/` as a decoded `Value`. */
export function galleryJson(name: string): Value {
  return JSON.parse(galleryData(name)) as Value;
}

/** Renders `source` to markdown, parsing optional raw text files via `parseDataFile`. */
export function markdown(source: string, files?: Record<string, string>): string {
  const program = compileOrThrow(source);
  if (!files) return toMarkdown(evaluate(program, initialState(program)).roots);
  const data = new Map<string, LoadedData>(
    Object.entries(files).map(([path, text]) => [
      dataKey({ path, raw: false }),
      parseDataFile(path, text),
    ]),
  );
  return toMarkdown(evaluate(program, initialState(program, data), data).roots);
}

/** Renders `source` to markdown with pre-decoded `Value` fixtures injected directly as `LoadedData`. */
export function markdownWithValues(source: string, files: Record<string, Value> = {}): string {
  const program = compileOrThrow(source);
  const data = new Map<string, LoadedData>(
    Object.entries(files).map(([path, value]) => [
      dataKey({ path, raw: false }),
      { ok: true, value } as LoadedData,
    ]),
  );
  return toMarkdown(evaluate(program, initialState(program, data), data).roots);
}

/** Renders `source` to markdown using `state` verbatim (or `initialState` when omitted). */
export function markdownWithExactState(source: string, state?: UiState): string {
  const program = compileOrThrow(source);
  return toMarkdown(evaluate(program, state ?? initialState(program)).roots);
}

/** Renders `source` to markdown with state overrides merged over `initialState`. */
export function markdownWithState(source: string, state?: UiState): string {
  const program = compileOrThrow(source);
  return toMarkdown(evaluate(program, { ...initialState(program), ...state }).roots);
}

/** Renders `source` via `specToMarkdown` with `gallery/data/<file>` names loaded as `data/<file>`. */
export function specMarkdown(source: string, ...files: string[]): string {
  const data = new Map<string, LoadedData>();
  for (const file of files) {
    const path = `data/${file}`;
    data.set(dataKey({ path, raw: false }), parseDataFile(path, gallery(path)));
  }
  return specToMarkdown(source, data);
}

/** Renders a gallery spec to markdown, auto-loading every `Load("...")` path from `gallery/`. */
export function markdownWithAutoLoads(source: string): string {
  const files = Object.fromEntries(
    [...source.matchAll(/Load\("([^"]+)"\)/g)].map((match) => [match[1], gallery(match[1])]),
  );
  return markdown(source, files);
}

/** Renders `source` to markdown with BB project answers given as one result or per request. */
export function markdownWithProject(
  source: string,
  answer: ProjectResult | ((request: ProjectRequest) => ProjectResult),
): string {
  const nodes = roots(source);
  const resolve = typeof answer === "function" ? answer : () => answer;
  const answers = new Map(
    projectRequests(nodes).map(
      (request) => [projectRequestKey(request), resolve(request)] as const,
    ),
  );
  return toMarkdownWithProject(nodes, new Map(), answers);
}
