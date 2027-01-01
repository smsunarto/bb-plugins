/** Hold every plugin to one set of edges, colors, and shared primitives.
 *
 * Existing drift is frozen in style-baseline.json and may only shrink. A new
 * plugin starts with no entries, so it must follow the contract from its first
 * commit. After fixing drift, run `bun scripts/style-contract.ts --update
 * plugins/<id>`; a bare `--update` rewrites every entry from this checkout.
 *
 * Shared UI components live in `packages/ui/src` and are imported directly from
 * `@bb-plugins/ui/*`; plugins must not keep local copies of exported kit files.
 *
 * The rules are regular expressions over source text, not a JSX or CSS parser.
 * Known blind spots of `wrapping-heading`, left on purpose:
 * - A `>` inside an attribute before `className` (an arrow function such as
 *   `onClick={() => select(42)}`) ends the tag early, so the heading passes.
 * - A wrapping style set outside the tag's class string (a CSS rule on `h2`,
 *   a class built in a variable, or one on a component the heading renders).
 */
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";

export interface Rule {
  id: string;
  /** Matches one occurrence on a comment-stripped line, or in the whole file when `multiline`. */
  pattern: RegExp;
  /** Match across line breaks, such as a JSX tag whose attributes sit on the lines after it. */
  multiline?: boolean;
  extensions: readonly string[];
  fix: string;
}
export interface Violation {
  file: string;
  rule: string;
  source: string;
  line: number;
}

export const rules: readonly Rule[] = [
  {
    id: "edge-opacity",
    pattern: /\b(?:border|ring|divide|outline)-border\/\d+/g,
    extensions: [".tsx", ".ts"],
    fix: "Use border-border, or the edge classes from @bb-plugins/ui/surface; do not pick a per-plugin edge opacity.",
  },
  {
    id: "ring-edge",
    pattern: /(?<![\w:/-])ring-border(?![\w/-])/g,
    extensions: [".tsx", ".ts"],
    fix: "Draw an edge with a border or the shared edge classes, not a border-colored ring; rings mark focus and selection.",
  },
  {
    id: "arbitrary-edge",
    pattern: /\b(?:rounded(?:-[trbl]{1,2})?|shadow|border(?:-[trblxy])?|ring)-\[[^\]]+\]/g,
    extensions: [".tsx", ".ts"],
    fix: "Use the theme's radius, shadow, and border utilities, or a shared surface class.",
  },
  {
    id: "hairline-literal",
    pattern: /(?<![\w.])0?\.5px\b/g,
    extensions: [".tsx", ".ts", ".css"],
    fix: "Use the hairline classes from @bb-plugins/ui/surface instead of writing a 0.5px edge.",
  },
  {
    id: "raw-color",
    pattern:
      /(?<![\w&$/-])#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{3,4})(?![\w-])|\b(?:rgba?|hsla?|oklch|oklab|color-mix)\(/g,
    extensions: [".tsx", ".css"],
    fix: "Use a theme color variable. Add a missing color to plugins/monokai first (CLAUDE.md, Dev Preferences).",
  },
  {
    id: "wrapping-heading",
    pattern:
      /<h[1-6]\b[^>]*?(?<![\w-])(?<!focus(?:-visible|-within)?:)(?:text-balance|text-pretty|line-clamp-[2-9]|whitespace-normal|break-words|break-all|wrap-anywhere|\[overflow-wrap:anywhere\])(?![\w-])/g,
    extensions: [".tsx"],
    multiline: true,
    // A focus: variant is exempt: an editable heading may wrap while it is being edited.
    fix: "Keep a heading on one line: use truncate (with min-w-0 in a flex row) and a title attribute for the full text; only paragraph text wraps.",
  },
  {
    id: "own-spinner",
    pattern: /\banimate-spin\b/g,
    extensions: [".tsx"],
    fix: "Use Spinner from @bb-plugins/ui/spinner, which steps with bb's own spinners and stops out of view.",
  },
  {
    id: "universal-bucket",
    pattern: /(?<![\w-])(?:space-[xy]-|divide-[xy](?![\w-]))/g,
    extensions: [".tsx", ".ts"],
    fix: "Use flex flex-col gap-* or row borders; space-* and divide-* match every element (bb-plugin-ui skill, Rendering cost).",
  },
];

/** Selector rule: hand-written CSS must not select an element by a Tailwind
 * utility. bb restyling its own markup renames those classes without notice,
 * and the rule then silently stops matching (bb-plugin-ui skill, DOM hacks). */
export const UTILITY_ANCHOR = "utility-anchor";
const utilityAnchorFix =
  "Select bb's element by a data-* attribute, id, or role, or tag it from a content script; Tailwind class names change without notice.";
const utility = new RegExp(
  "^-?(?:" +
    [
      "[mp][trblxyse]?-(?:\\d|\\[|px$|auto$)",
      "(?:gap|space|divide)-",
      "(?:rounded|border|ring|shadow|outline|flex|grid|inline|transition|shrink|grow)(?:$|-)",
      "(?:bg|text|font|leading|tracking|items|justify|self|place|overflow|opacity|whitespace|cursor|select|pointer-events|col|row|order|basis|backdrop|fill|stroke|line-clamp|aspect|duration|ease|translate|scale)-",
      "(?:min-|max-)?(?:[wh]|size)-(?:\\d|\\[|full$|screen$|auto$|fit$|min$|max$|px$)",
      "(?:inset(?:-[xy])?|top|left|right|bottom|z)-(?:\\d|\\[|auto$|full$|px$)",
      "(?:block|hidden|absolute|relative|fixed|sticky|truncate|contents)$",
    ].join("|") +
    ")",
);

export function scanSelectors(file: string, source: string): Violation[] {
  if (!file.endsWith(".css")) return [];
  const stripped = stripComments(source, file);
  const original = source.split("\n");
  const found: Violation[] = [];
  for (const block of stripped.matchAll(/([^{};]+)\{/g)) {
    const selector = block[1]!;
    if (selector.trim().startsWith("@")) continue;
    for (const token of selector.matchAll(/\.((?:\\.|[\w-])+)/g)) {
      const name = token[1]!.replace(/\\(.)/g, "$1");
      if (!utility.test(name)) continue;
      const offset = block.index! + token.index!;
      const line = stripped.slice(0, offset).split("\n").length;
      found.push({ file, rule: UTILITY_ANCHOR, line, source: original[line - 1]!.trim() });
    }
  }
  return found;
}

/** File-level rule: a shared primitive must be imported from @bb-plugins/ui, not copied locally. */
export const LOCAL_PRIMITIVE = "local-primitive";
const localPrimitiveFix =
  "Import the component directly from @bb-plugins/ui instead of keeping a local copy.";

/** The palette owner and the shared package define what this contract enforces. */
const exemptPrefixes = ["plugins/monokai/", "packages/ui/src/"];
const exemptSegments = ["/dist/", "/node_modules/", "/test/", "/tests/", "/__tests__/"];

export function scanned(file: string): boolean {
  if (!file.startsWith("plugins/") && !file.startsWith("packages/")) return false;
  if (exemptPrefixes.some((prefix) => file.startsWith(prefix))) return false;
  if (exemptSegments.some((segment) => file.includes(segment))) return false;
  if (/\.(?:test|spec|stories|d)\.tsx?$/.test(file)) return false;
  return /\.(?:tsx|ts|css)$/.test(file);
}

/** Blank comments but keep line numbers, so findings point at real lines. */
export function stripComments(source: string, file: string): string {
  const blank = (text: string) => text.replace(/[^\n]/g, " ");
  let out = source.replace(/\/\*[\s\S]*?\*\//g, blank);
  if (!file.endsWith(".css"))
    out = out.replace(/(^|[^:"'`\\])\/\/[^\n]*/g, (m, p) => p + blank(m.slice(p.length)));
  return out;
}

/** The 1-based lines a rule matches on: per line, or, for a multiline rule, the line each match ends on. */
function matchedLines(rule: Rule, stripped: string, lines: readonly string[]): number[] {
  if (!rule.multiline)
    return lines.flatMap((text, index) => [...text.matchAll(rule.pattern)].map(() => index + 1));
  // The match ends on the offending class token, so report that line, as a one-line tag does.
  return [...stripped.matchAll(rule.pattern)].map(
    (match) => stripped.slice(0, match.index + match[0].length).split("\n").length,
  );
}

export function scanFile(file: string, source: string): Violation[] {
  const found: Violation[] = [];
  const ext = file.slice(file.lastIndexOf("."));
  const original = source.split("\n");
  const stripped = stripComments(source, file);
  const lines = stripped.split("\n");
  for (const rule of rules) {
    if (!rule.extensions.includes(ext)) continue;
    for (const line of matchedLines(rule, stripped, lines))
      found.push({ file, rule: rule.id, line, source: original[line - 1]!.trim() });
  }
  return found;
}

/** Component and helper paths @bb-plugins/ui exports, read from its package exports. */
export function sharedPrimitives(root = "."): Set<string> {
  const pkg = JSON.parse(readFileSync(`${root}/packages/ui/package.json`, "utf8"));
  return new Set(
    Object.keys(pkg.exports as Record<string, string>)
      .map((key) => key.replace(/^\.\//, ""))
      .filter((name) => name !== "utils"),
  );
}

export function isReExport(source: string): boolean {
  const rest = stripComments(source, "x.tsx").replace(
    /export\s+(?:type\s+)?(?:\{[^}]*\}|\*)\s*from\s*["']@bb-plugins\/ui\/[\w/-]+["'];?/g,
    "",
  );
  return rest.trim() === "" && rest !== stripComments(source, "x.tsx");
}

export function scanPrimitive(file: string, source: string, shared: Set<string>): Violation[] {
  const ui = /\/components\/ui\/(.+)\.tsx?$/.exec(file)?.[1];
  const lib = /^plugins\/[^/]+\/(?:src\/app\/|app\/)?(lib\/[^/]+)\.tsx?$/.exec(file)?.[1];
  const name = ui ?? lib;
  if (!name || !shared.has(name) || isReExport(source)) return [];
  return [{ file, rule: LOCAL_PRIMITIVE, line: 1, source: name }];
}

export function scanRepository(root = "."): Violation[] {
  const files = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard"], {
    cwd: root,
    encoding: "utf8",
  })
    .split("\n")
    .filter(scanned);
  const shared = sharedPrimitives(root);
  const found: Violation[] = [];
  for (const file of files) {
    let source: string;
    try {
      source = readFileSync(`${root}/${file}`, "utf8");
    } catch {
      continue; // deleted in the working tree
    }
    found.push(
      ...scanFile(file, source),
      ...scanSelectors(file, source),
      ...scanPrimitive(file, source, shared),
    );
  }
  return found;
}

export type Entry = Omit<Violation, "line">;
export const key = (entry: Entry) => JSON.stringify([entry.file, entry.rule, entry.source]);

/** Violations beyond the baseline's count for the same file, rule, and line text. */
export function unrecorded<T extends Entry>(actual: readonly T[], baseline: readonly Entry[]): T[] {
  const remaining = new Map<string, number>();
  for (const entry of baseline) remaining.set(key(entry), (remaining.get(key(entry)) ?? 0) + 1);
  return actual.filter((violation) => {
    const count = remaining.get(key(violation)) ?? 0;
    if (count === 0) return true;
    remaining.set(key(violation), count - 1);
    return false;
  });
}

export function fixFor(rule: string): string {
  if (rule === LOCAL_PRIMITIVE) return localPrimitiveFix;
  if (rule === UTILITY_ANCHOR) return utilityAnchorFix;
  return rules.find((candidate) => candidate.id === rule)?.fix ?? "";
}

export const baselinePath = new URL("./style-baseline.json", import.meta.url);
export const readBaseline = (): Entry[] => JSON.parse(readFileSync(baselinePath, "utf8"));

function toBaseline(found: readonly Entry[]): Entry[] {
  return found
    .map(({ file, rule, source }) => ({ file, rule, source }))
    .sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0));
}

if (import.meta.main) {
  const found = scanRepository();
  const updateIndex = process.argv.indexOf("--update");
  if (updateIndex !== -1) {
    // `--update plugins/<id>` refreshes one plugin's entries and keeps the rest,
    // including entries from branches this checkout does not have.
    const prefix = process.argv[updateIndex + 1]?.replace(/\/?$/, "/");
    const kept = prefix ? readBaseline().filter((entry) => !entry.file.startsWith(prefix)) : [];
    const fresh = prefix ? found.filter((v) => v.file.startsWith(prefix)) : found;
    const entries = toBaseline([...kept, ...fresh]);
    writeFileSync(baselinePath, JSON.stringify(entries, null, 2) + "\n");
    console.log(`Recorded ${entries.length} style-contract entries.`);
  } else {
    const added = unrecorded(found, readBaseline());
    const resolved = unrecorded(readBaseline(), found).length;
    for (const v of added)
      console.log(`${v.file}:${v.line}: ${v.rule}: ${fixFor(v.rule)}\n  ${v.source}`);
    const counts = new Map<string, number>();
    for (const v of found) {
      const plugin = v.file.split("/").slice(0, 2).join("/");
      counts.set(plugin, (counts.get(plugin) ?? 0) + 1);
    }
    if (process.argv.includes("--summary"))
      for (const [plugin, count] of [...counts].sort((a, b) => b[1] - a[1]))
        console.log(`${String(count).padStart(5)} ${plugin}`);
    console.log(`${found.length - added.length} known; ${added.length} new; ${resolved} resolved.`);
    if (resolved)
      console.log(
        "Prune a plugin's resolved entries with bun scripts/style-contract.ts --update plugins/<id>.",
      );
    process.exit(added.length ? 1 : 0);
  }
}
