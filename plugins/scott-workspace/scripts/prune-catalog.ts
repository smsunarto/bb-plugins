// Drops the English catalogue's strings no Workspace source uses: yoji's catalogue covers its calendar, inbox, agents,
// sign-in and settings, and those strings name yoji. Run it after cutting a view, then typecheck: a key the code still
// reads statically fails tsc, and one it builds at runtime is kept by its template prefix.
//
//   bun plugins/scott-workspace/scripts/prune-catalog.ts [--check]
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const plugin = fileURLToPath(new URL("..", import.meta.url));
const locales = join(plugin, "src/shared/i18n/locales/en");
const AREAS = ["tasks.ts", "shell.ts", "settings.ts"];

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const path = join(dir, e.name);
    if (e.isDirectory())
      return path === join(plugin, "src/shared/i18n/locales") ? [] : sources(path);
    return /\.tsx?$/.test(e.name) ? [path] : [];
  });
}

/** Keys the code names whole, and the prefixes of keys it builds (`tasks.status.${s}`). */
function uses(): { whole: Set<string>; prefixes: string[] } {
  const whole = new Set<string>();
  const prefixes: string[] = [];
  for (const file of sources(join(plugin, "src"))) {
    const text = readFileSync(file, "utf8");
    for (const m of text.matchAll(/["'`]([a-z][\w]*(?:\.[\w-]+)+)["'`]/g)) whole.add(m[1]!);
    for (const m of text.matchAll(/`([a-z][\w]*(?:\.[\w-]+)*\.)\$\{/g)) prefixes.push(m[1]!);
  }
  return { whole, prefixes };
}

/** Splits an area file into its entries, each with the lines that belong to it: its comments and its whole value. */
function entries(text: string): { key: string | null; lines: string[] }[] {
  const out: { key: string | null; lines: string[] }[] = [];
  let pending: string[] = [];
  let open = 0;
  for (const line of text.split("\n")) {
    if (open > 0) {
      out.at(-1)!.lines.push(line);
      open += depth(line);
      continue;
    }
    const key = /^ {2}"([^"]+)":/.exec(line)?.[1] ?? null;
    if (key) {
      out.push({ key, lines: [...pending, line] });
      pending = [];
      open = depth(line);
    } else if (/^ {2}\/\//.test(line)) pending.push(line);
    else if (/^ {4}\S/.test(line) && out.at(-1)?.key && !pending.length)
      out.at(-1)!.lines.push(line);
    else {
      out.push({ key: null, lines: [...pending, line] });
      pending = [];
    }
  }
  if (pending.length) out.push({ key: null, lines: pending });
  return out;
}

/** How many braces and brackets a line opens, less those it closes, outside its strings. */
function depth(line: string): number {
  const code = line.replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`/g, "");
  return (code.match(/[{[(]/g)?.length ?? 0) - (code.match(/[}\])]/g)?.length ?? 0);
}

const check = process.argv.includes("--check");
const { whole, prefixes } = uses();
let dropped = 0;
for (const area of AREAS) {
  const path = join(locales, area);
  const parts = entries(readFileSync(path, "utf8"));
  const kept = parts.filter(
    (p) => p.key === null || whole.has(p.key) || prefixes.some((pre) => p.key!.startsWith(pre)),
  );
  const gone = parts.length - kept.length;
  dropped += gone;
  if (gone && !check) writeFileSync(path, kept.flatMap((p) => p.lines).join("\n"));
  console.log(`${relative(plugin, path)}: ${gone} unused of ${parts.filter((p) => p.key).length}`);
}
if (check && dropped) process.exit(1);
