// Worked examples for the ui_examples tool, taken from the gallery specs
// (gallery/<Component>.ui and gallery/<Component>-<variant>.ui). They are the
// specs the gallery page renders, so an example the tool returns is known to
// compile and draw. "app" returns the ```app guide instead, with the example
// pages in gallery/app/ (appLint.test.ts keeps them lint-clean).
import { readFile } from "node:fs/promises";
import { instructionFiles } from "@bb-plugins/instructions";
import { Effect } from "effect";
import { componentSignature, TAUGHT_COMPONENTS, type ComponentName } from "../core/catalog";
import { collectLoads, compile } from "../core/language";
import { attempt } from "./bb";
import { listGallery, loadGalleryFile, readGallerySpec } from "./files/gallery";
import { packagePath } from "./files/package";
import { MODEL_CONTROLS, referenceFor, SHARING_GUIDE } from "./instructions";

const instructionText = instructionFiles(import.meta.url);

/**
 * What a ```app page can rely on (the bootstrap in core/app-block/appDocument.ts runs before
 * it) and what makes one work for the reader, adapted from OpenGenerativeUI's
 * advanced-visualization, master-playbook and svg-diagrams skills.
 */
const APP_GUIDE = instructionText.read("app-guide");

/** The example pages in gallery/app/, each with what it shows. */
const APP_EXAMPLES = [
  {
    file: "cache.html",
    shows:
      "an SVG diagram driven by validated inputs, with units, an assumption, a Reset and a tone that follows the result",
  },
  {
    file: "catch.html",
    shows:
      "a canvas game: one loop with Pause, sized to its container and devicePixelRatio, theme colours, the best score kept in localStorage, genui.answer in a click",
  },
];

const appGuide = Effect.map(
  Effect.forEach(
    APP_EXAMPLES,
    ({ file, shows }) =>
      Effect.map(
        attempt(() => readFile(packagePath("gallery", "app", file), "utf8")),
        (source) => `Example, ${shows}:\n\`\`\`app\n${source.trimEnd()}\n\`\`\``,
      ),
    { concurrency: "unbounded" },
  ),
  (examples) => [APP_GUIDE, ...examples].join("\n"),
);

/** Per example, how much of each file it Loads is shown. */
const DATA_PREVIEW_CHARS = 600;

/**
 * For components that read a tool's output: the commands that save it where
 * Load reads it. Gallery examples Load gallery files (`data/…`); in a thread
 * the file goes to $BB_THREAD_STORAGE.
 */
const SOURCES: Partial<Record<ComponentName, string>> = {
  Tests: instructionText.read("sources/tests"),
  Json: instructionText.read("sources/json"),
  Benchmark: instructionText.read("sources/benchmark"),
  Waterfall: instructionText.read("sources/waterfall"),
  Board: instructionText.read("sources/board"),
  Acceptance: instructionText.read("sources/acceptance"),
};

export function isComponentName(name: string): name is ComponentName {
  return (TAUGHT_COMPONENTS as readonly string[]).includes(name);
}

/** Gallery specs that show `component`, the plain one first. */
export function examplesOf(names: readonly string[], component: string): string[] {
  return names
    .filter((name) => name === `${component}.ui` || name.startsWith(`${component}-`))
    .sort((a, b) => a.length - b.length || a.localeCompare(b));
}

const describe = Effect.fnUntraced(function* (name: string) {
  const source = (yield* readGallerySpec(name)).trimEnd();
  const parts = [`\`\`\`ui\n${source}\n\`\`\``];
  const { program } = compile(source);
  for (const { path } of program === null ? [] : collectLoads(program)) {
    const loaded = yield* loadGalleryFile(path, { raw: true });
    if (!loaded.ok || typeof loaded.value !== "string") continue;
    const text = loaded.value.trim();
    const shown = text.length > DATA_PREVIEW_CHARS ? `${text.slice(0, DATA_PREVIEW_CHARS)}…` : text;
    parts.push(`"${path}" in this example holds:\n${shown}`);
  }
  return parts.join("\n");
});

/** One component's signature with its examples. */
const componentSection = Effect.fnUntraced(function* (component: ComponentName) {
  const examples = examplesOf(yield* listGallery, component).slice(0, 3);
  const described = yield* Effect.forEach(examples, describe, { concurrency: "unbounded" });
  const source = SOURCES[component];
  return [
    `## ${componentSignature(component)}`,
    ...(source === undefined ? [] : [`Save the data with: ${source}`]),
    ...(described.length > 0 ? described : ["No example yet."]),
  ].join("\n");
});

/** The tool's text: each requested component's signature and its examples, or the app guide for "app". */
export const examplesReport = Effect.fnUntraced(function* (
  components: readonly string[],
  web = true,
) {
  const sections: string[] = [];
  let ok = true;
  if (
    !components.includes("syntax") &&
    components.some((name) => isComponentName(name) && MODEL_CONTROLS.includes(name))
  )
    sections.push(SHARING_GUIDE);
  for (const name of new Set(components)) {
    const reference = referenceFor(name, web);
    if (reference !== undefined) sections.push(reference);
    else if (name.toLowerCase() === "app") sections.push(yield* appGuide);
    else if (isComponentName(name)) sections.push(yield* componentSection(name));
    else {
      ok = false;
      sections.push(`${name}: not a component.`);
    }
  }
  return { ok, text: sections.join("\n\n") };
});
