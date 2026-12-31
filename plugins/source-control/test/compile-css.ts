/** Compiles markup's Tailwind classes, for layout tests that draw a component in a real browser. */
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname } from "node:path";
import { compile as compileTailwind } from "tailwindcss";

const require = createRequire(import.meta.url);
let compiledPromise: ReturnType<typeof compileTailwind> | null = null;

function getCompiled() {
  if (!compiledPromise) {
    const tailwindPath = require.resolve("tailwindcss/index.css");
    compiledPromise = compileTailwind(
      `@import "tailwindcss"; @theme inline { --color-state-hover: var(--state-hover); }`,
      {
        loadStylesheet: async () => ({
          path: tailwindPath,
          base: dirname(tailwindPath),
          content: readFileSync(tailwindPath, "utf8"),
        }),
      },
    );
  }
  return compiledPromise;
}

export async function compileCss(html: string): Promise<string> {
  const tokens = new Set<string>();
  for (const match of html.matchAll(/class="([^"]+)"/gu))
    for (const token of match[1]!.split(/\s+/u)) if (token) tokens.add(token);
  const compiled = await getCompiled();
  return compiled.build([...tokens]);
}
