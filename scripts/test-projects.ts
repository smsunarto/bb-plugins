import { existsSync, statSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";

/** Tests that run in Chromium, by vite.browser.config.ts. The name says in which window. */
export const BROWSER_TESTS = "**/*.{browser,desktop,phone}.test.ts";
const isBrowserTest = (path: string) => /\.(?:browser|desktop|phone)\.test\.ts$/.test(path);

/** Only narrow an exact list of test files. Name fragments, directories and globs
 * still need the runner to discover the projects they match. */
export function owners(root: string, filters: string[]): Set<string> | undefined {
  if (!filters.length) return;
  const projects = new Set<string>();
  for (const filter of filters) {
    const path = resolve(root, filter.replace(/:\d+$/, ""));
    if (!/\.test\.[cm]?[jt]sx?$/.test(path) || !statSync(path, { throwIfNoEntry: false })?.isFile())
      return;
    if (isBrowserTest(path)) {
      projects.add("vite.browser.config.ts");
      continue;
    }
    const [group, workspace] = relative(root, path).split(sep);
    if (group === "scripts") {
      projects.add("repository");
      continue;
    }
    if ((group !== "plugins" && group !== "packages") || !workspace) return;
    const config = group + "/" + workspace + "/vite.config.ts";
    if (!existsSync(join(root, config))) return;
    projects.add(config);
  }
  return projects;
}

export async function testProjects(root: string) {
  if (
    process.cwd() !== root ||
    !/[\\/]vitest(?:\.mjs)?$/.test(process.argv[1] ?? "") ||
    process.argv[2] !== "run"
  )
    return;
  // Keep test CLI parsing off the build and lint paths.
  const { parseCLI } = await import("vite-plus/test/node");
  const { filter, options } = parseCLI(["vitest", ...process.argv.slice(2)]);
  if (!options.root) return owners(root, filter);
}
