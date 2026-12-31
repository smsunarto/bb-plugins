// What a Snippet shows: lines of a file the host read, and the language to colour them in.
import { dataKey, type LoadedData } from "../../language/data";
import type { Value } from "../../language/types";

/** Lines a Snippet shows at most; longer ranges are cut at `from + MAX_SNIPPET_LINES - 1`. */
export const MAX_SNIPPET_LINES = 400;

/** What a Snippet shows: its lines, a placeholder while its file is read, or a user-facing reason it cannot show them. */
export type SnippetShown =
  | { readonly status: "ready"; readonly code: string }
  | { readonly status: "loading" }
  | { readonly status: "error"; readonly error: string };

/** Why `from`/`to` cannot address lines, or null; checked before the file arrives. */
export function snippetRangeError(from: number | null, to: number | null): string | null {
  for (const [name, line] of [
    ["from", from],
    ["to", to],
  ] as const) {
    if (line !== null && (!Number.isInteger(line) || line < 1))
      return `\`${name}\` must be a line number (1 or more), got ${line}`;
  }
  if (from !== null && to !== null && from > to)
    return `\`from\` (${from}) is after \`to\` (${to})`;
  return null;
}

/**
 * Lines `from`..`to` of `text` (1-based, inclusive). `from` defaults to 1 and
 * `to` to the last line; `to` is clamped to the file, and at most
 * MAX_SNIPPET_LINES lines are returned.
 */
export function snippetLines(
  text: string,
  from: number | null,
  to: number | null,
): Exclude<SnippetShown, { status: "loading" }> {
  const rangeError = snippetRangeError(from, to);
  if (rangeError !== null) return { status: "error", error: rangeError };
  if (text.length === 0) return { status: "error", error: "the file is empty" };
  const start = from ?? 1;
  const end = Math.min(to ?? Infinity, start + MAX_SNIPPET_LINES - 1);
  // Evaluated again on every edit. Scan only to the end of the range and
  // allocate lines only inside it. A final newline ends the last line.
  const lines: string[] = [];
  let line = 0;
  for (let offset = 0; offset < text.length && line < end;) {
    line++;
    const lf = text.indexOf("\n", offset);
    if (line >= start) {
      const stop = lf < 0 ? text.length : text[lf - 1] === "\r" ? lf - 1 : lf;
      lines.push(text.slice(offset, stop));
    }
    if (lf < 0) break;
    offset = lf + 1;
  }
  if (line < start)
    return {
      status: "error",
      error: `the file has ${line} line${line === 1 ? "" : "s"}; \`from\` is ${start}`,
    };
  return { status: "ready", code: lines.join("\n") };
}

const LANGUAGES: Readonly<Record<string, string>> = {
  ts: "typescript",
  mts: "typescript",
  cts: "typescript",
  tsx: "tsx",
  js: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  jsx: "jsx",
  py: "python",
  rb: "ruby",
  rs: "rust",
  go: "go",
  java: "java",
  kt: "kotlin",
  kts: "kotlin",
  swift: "swift",
  m: "objective-c",
  c: "c",
  h: "c",
  cc: "cpp",
  cpp: "cpp",
  cxx: "cpp",
  hpp: "cpp",
  cs: "csharp",
  php: "php",
  scala: "scala",
  dart: "dart",
  lua: "lua",
  ex: "elixir",
  exs: "elixir",
  erl: "erlang",
  hs: "haskell",
  clj: "clojure",
  zig: "zig",
  r: "r",
  jl: "julia",
  pl: "perl",
  sh: "bash",
  bash: "bash",
  zsh: "bash",
  fish: "fish",
  ps1: "powershell",
  json: "json",
  jsonc: "jsonc",
  jsonl: "json",
  yaml: "yaml",
  yml: "yaml",
  toml: "toml",
  ini: "ini",
  xml: "xml",
  html: "html",
  htm: "html",
  css: "css",
  scss: "scss",
  less: "less",
  vue: "vue",
  svelte: "svelte",
  astro: "astro",
  md: "markdown",
  mdx: "mdx",
  sql: "sql",
  graphql: "graphql",
  gql: "graphql",
  proto: "protobuf",
  tf: "hcl",
  hcl: "hcl",
  nix: "nix",
  diff: "diff",
  patch: "diff",
  csv: "csv",
  txt: "text",
};

const FILE_NAMES: Readonly<Record<string, string>> = {
  dockerfile: "dockerfile",
  makefile: "makefile",
  gemfile: "ruby",
  rakefile: "ruby",
};

/** The language of a file, by extension or well-known name; null if unknown. */
export function languageOf(path: string): string | null {
  const name = path.split(/[/\\]/).pop()?.toLowerCase() ?? "";
  if (Object.hasOwn(FILE_NAMES, name)) return FILE_NAMES[name];
  const extension = /\.([^.]+)$/.exec(name)?.[1];
  return extension !== undefined && Object.hasOwn(LANGUAGES, extension)
    ? LANGUAGES[extension]
    : null;
}

/** Its lines from the raw file, a loading state while the file is read, or what is wrong with the file or range. */
export function snippetProps(
  { path, from, to }: Readonly<Record<string, Value>>,
  data: ReadonlyMap<string, LoadedData>,
): { readonly shown: SnippetShown; readonly language: string | null } {
  // `path` is a required string param and the others optional numbers, so these are the evaluated values.
  const file = typeof path === "string" ? path : "";
  return {
    shown: snippetShown(
      data.get(dataKey({ path: file, raw: true })),
      typeof from === "number" ? from : null,
      typeof to === "number" ? to : null,
    ),
    language: languageOf(file),
  };
}

function snippetShown(
  loaded: LoadedData | undefined,
  from: number | null,
  to: number | null,
): SnippetShown {
  const rangeError = snippetRangeError(from, to);
  if (rangeError !== null) return { status: "error", error: rangeError };
  if (loaded === undefined) return { status: "loading" };
  if (!loaded.ok) return { status: "error", error: loaded.error };
  if (typeof loaded.value !== "string") return { status: "error", error: "not a text file" };
  return snippetLines(loaded.value, from, to);
}
