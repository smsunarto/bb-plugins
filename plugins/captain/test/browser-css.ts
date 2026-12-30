/** The stylesheet a test page in Chromium needs: Tailwind for the classes it uses, and the UI kit. */
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { compile as compileTailwind } from "tailwindcss";

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const require = createRequire(import.meta.url);

/** bb's type scale (apps/app/src/components/ui/theme.css), where it differs from Tailwind's. */
const BB_TYPE = `@theme {
  --text-2xs: 0.625rem; --text-2xs--line-height: 0.875rem;
  --text-sm: 0.8125rem;
  --text-base: 0.9375rem; --text-base--line-height: 1.375rem;
}`;

/** bb's colors, as Captain's classes name them: a page draws them once it has a theme. */
const BB_COLORS = [
  "background",
  "foreground",
  "muted-foreground",
  "warning-text",
  "destructive",
  "destructive-text",
  "success-foreground",
  "timeline-accent",
]
  .map((name) => `--color-${name}: var(--${name});`)
  .join(" ");

let tailwindCompiler: ReturnType<typeof compileTailwind> | undefined;

/** The CSS of every class these pages' markup uses. */
export const compileCss = (html: string): Promise<string> =>
  compileClasses(
    [...html.matchAll(/class="([^"]+)"/gu)].flatMap(([, c]) =>
      c!.replaceAll("&amp;", "&").replaceAll("&gt;", ">").split(/\s+/u),
    ),
  );

/** The CSS of these classes. Words that are no class are passed over. */
export async function compileClasses(words: Iterable<string>): Promise<string> {
  tailwindCompiler ??= compileTailwind(
    `@import "tailwindcss";\n@theme inline { ${BB_COLORS} }\n${BB_TYPE}`,
    {
      loadStylesheet: async (id) => {
        if (id !== "tailwindcss") throw new Error(`Unexpected stylesheet import: ${id}`);
        const tailwindPath = require.resolve("tailwindcss/index.css");
        return { path: tailwindPath, base: ROOT, content: readFileSync(tailwindPath, "utf8") };
      },
    },
  );
  return (await tailwindCompiler).build([...new Set(words)].filter(Boolean));
}

export const CONTROLS_CSS = readFileSync(resolve(ROOT, "packages/ui/src/controls.css"), "utf8");
/** On a phone bb sets its type larger (theme.css). */
export const TOUCH_TYPE = `@media (max-width: 767px) and (pointer: coarse) { :root {
  --text-2xs: 0.6875rem; --text-2xs--line-height: 0.9375rem;
  --text-xs: 0.875rem; --text-xs--line-height: 1.25rem;
  --text-sm: 0.9375rem; --text-sm--line-height: 1.375rem;
  --text-base: 1rem; --text-base--line-height: 1.5rem;
} }`;
