/** The stylesheet a page in Chromium needs to lay out a plugin's markup, which jsdom cannot do. */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createRequire } from "node:module";
import { compile } from "tailwindcss";

const require = createRequire(import.meta.url);
const CONTROLS_CSS = readFileSync(
  resolve(import.meta.dirname, "../../ui/src/controls.css"),
  "utf8",
);

/** bb's type scale where it differs from Tailwind's, larger on a phone (its theme.css). */
const BB_THEME = `@theme {
  --text-2xs: 0.625rem; --text-2xs--line-height: 0.875rem;
  --text-sm: 0.8125rem;
  --text-base: 0.9375rem; --text-base--line-height: 1.375rem;
}`;
const BB_PHONE_TYPE = `@media (max-width: 767px) and (pointer: coarse) { :root {
  --text-2xs: 0.6875rem; --text-2xs--line-height: 0.9375rem;
  --text-xs: 0.875rem; --text-xs--line-height: 1.25rem;
  --text-sm: 0.9375rem; --text-sm--line-height: 1.375rem;
  --text-base: 1rem; --text-base--line-height: 1.5rem;
} }`;

let compiledTailwind: Promise<Awaited<ReturnType<typeof compile>>> | null = null;

function tailwindCompiler() {
  compiledTailwind ??= compile(`@import "tailwindcss";\n${BB_THEME}`, {
    loadStylesheet: async (id) => {
      const path = require.resolve(id === "tailwindcss" ? "tailwindcss/index.css" : id);
      return { path, base: "", content: readFileSync(path, "utf8") };
    },
  });
  return compiledTailwind;
}

/** Tailwind for the classes `html` uses, the UI kit's stylesheet, and bb's type scale. */
export async function pageCss(html: string): Promise<string> {
  const { build } = await tailwindCompiler();
  const page = document.createElement("template");
  page.innerHTML = html;
  const classes = [...page.content.querySelectorAll("[class]")].flatMap((element) =>
    Array.from(element.classList),
  );
  return `${build([...new Set(classes)])}\n${CONTROLS_CSS}\n${BB_PHONE_TYPE}`;
}
