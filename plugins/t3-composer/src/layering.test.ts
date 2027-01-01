/**
 * The layers depend one way: core ← contract ← {server, app}. The server is the only one on
 * Effect. A file importing against that direction fails here, before it couples two tiers.
 */
import { readdirSync, readFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { expect, test } from "vite-plus/test";

const SRC = resolve(import.meta.dirname);

const ALLOWED = {
  core: ["core"],
  contract: ["core", "contract"],
  server: ["core", "contract", "server"],
  app: ["core", "contract", "app"],
} as const;
type Layer = keyof typeof ALLOWED;

/**
 * App files that `workarounds.json` and `scripts/prompt-banner-contract.test.ts` name by path, so
 * they stay where those look for them.
 */
const PINNED_APP_FILES = [
  "branch-picker-style.ts",
  "captain-projects/project-picker-hide.ts",
  "hidden-prompt-stack-cards.css",
  "prompt-stack-banner-style.ts",
  "thread-permission-picks.ts",
];

/** Packages without React, the DOM or an SDK behind them. */
const PURE_PACKAGES = new Set(["zod", "diff", "mdast-util-from-markdown"]);

/** The app files that read or drive what bb keeps private. The rest of the app goes through them. */
const PRIVATE_BB = /bb\.promptbox\./u;

const slashed = (path: string) => path.replaceAll("\\", "/");
const files = readdirSync(SRC, { recursive: true, encoding: "utf8" }).map(slashed);
// A test may stand in for the tier on the other side of a contract.
const sources = files.filter((path) => /\.tsx?$/.test(path) && !/\.(test|d)\.tsx?$/.test(path));

function layerOf(path: string): Layer | null {
  if (PINNED_APP_FILES.some((pinned) => pinned === path || pinned === `${path}.ts`)) return "app";
  const [first = ""] = path.split("/");
  return first in ALLOWED ? (first as Layer) : null;
}

interface Import {
  from: string;
  typeOnly: boolean;
  isDynamic: boolean;
}

/** Every module a file names, in static, side-effect and dynamic imports and in re-exports. */
function importsOf(path: string): Import[] {
  const source = readFileSync(resolve(SRC, path), "utf8");
  const named = [...source.matchAll(/^(?:import|export)\s([^;"']*?)\bfrom\s+"([^"]+)"/gmu)].map(
    ([, clause = "", from = ""]) => {
      const names = /^\{([^}]*)\}\s*$/u.exec(clause)?.[1]?.split(",") ?? [];
      const inlineTypes = names.map((name) => name.trim()).filter(Boolean);
      return {
        from,
        isDynamic: false,
        typeOnly:
          clause.startsWith("type ") ||
          (inlineTypes.length > 0 && inlineTypes.every((name) => name.startsWith("type "))),
      };
    },
  );
  const bare = [...source.matchAll(/^import\s+"([^"]+)"|\bimport\(\s*"([^"]+)"\s*\)/gmu)].map(
    ([, effect, dynamic]) => ({
      from: effect ?? dynamic ?? "",
      typeOnly: false,
      isDynamic: dynamic !== undefined,
    }),
  );
  return [...named, ...bare];
}

test("every file belongs to a layer", () => {
  expect(sources.filter((path) => layerOf(path) === null)).toEqual([]);
  expect(PINNED_APP_FILES.filter((path) => !files.includes(path))).toEqual([]);
});

test("imports between layers only point toward core", () => {
  const violations = sources.flatMap((path) => {
    const layer = layerOf(path);
    if (!layer) return [];
    return importsOf(path).flatMap(({ from }) => {
      if (!from.startsWith(".")) return [];
      const target = layerOf(slashed(relative(SRC, resolve(SRC, dirname(path), from))));
      const allowed: readonly Layer[] = ALLOWED[layer];
      return target && !allowed.includes(target) ? [`${path} imports ${target} (${from})`] : [];
    });
  });
  expect(violations).toEqual([]);
});

test("core and contract run anywhere: no React, DOM kit or runtime-specific SDK entry", () => {
  const violations = sources.flatMap((path) => {
    const layer = layerOf(path);
    if (layer !== "core" && layer !== "contract") return [];
    return importsOf(path).flatMap(({ from, typeOnly }) => {
      if (from.startsWith(".") || typeOnly || PURE_PACKAGES.has(from)) return [];
      if (layer === "contract" && from === "@get-bb/plugin-sdk") return [];
      return [`${path} imports ${from}`];
    });
  });
  expect(violations).toEqual([]);
});

test("Effect runs on the server only", () => {
  const violations = sources.flatMap((path) =>
    layerOf(path) === "server"
      ? []
      : importsOf(path)
          .filter(({ from }) => /^(effect|@effect|@bb-plugins\/effect-bridge)(\/|$)/u.test(from))
          .map(({ from }) => `${path} imports ${from}`),
  );
  expect(violations).toEqual([]);
});

test("only the adapters in app/bb touch bb's private storage", () => {
  const violations = sources.filter(
    (path) =>
      !path.startsWith("app/bb/") && PRIVATE_BB.test(readFileSync(resolve(SRC, path), "utf8")),
  );
  expect(violations).toEqual([]);
});

/** Module state beside what it is about: caches of loaded code and of parsed input, and bb's DOM. */
const OWN_STATE = [
  "app/bb/composer-host.ts",
  "app/bb/model-picker-driver.ts",
  "app/composer/useChunk.ts",
  "app/editor/prompt-editor-serialization.ts",
  "thread-permission-picks.ts",
];

test("what the window keeps is in the stores of app/window.ts", () => {
  const isState =
    /^(?:export )?(?:let |const \w+(?:: (?!Readonly)[^=\n]+)? = new (?:Weak)?(?:Map|Set)(?:<.*>)?\(\);)/mu;
  const stateful = sources.filter(
    (path) => layerOf(path) === "app" && isState.test(readFileSync(resolve(SRC, path), "utf8")),
  );
  expect(new Set(stateful)).toEqual(new Set(OWN_STATE));
});

test("the app speaks to itself directly, and to other plugins through plugin-events.ts", () => {
  const senders = sources.filter((path) =>
    /window\.dispatchEvent\(/u.test(readFileSync(resolve(SRC, path), "utf8")),
  );
  expect(senders).toEqual(["app/new-thread/plugin-events.ts"]);
});

test("a draft becomes a template through the composer that holds it", () => {
  const savers = sources.filter((path) =>
    /\bstashComposerDraft\(/u.test(readFileSync(resolve(SRC, path), "utf8")),
  );
  expect(savers).toEqual(["app/templates/draft-templates.ts", "app/templates/useSaveTemplate.ts"]);
});

test("a part loaded on demand is not also in the startup bundle", () => {
  const withoutType = (path: string) => path.replace(/\.tsx?$/u, "");
  const importsByModule = new Map(sources.map((path) => [withoutType(path), importsOf(path)]));
  const imported = (module: string, isDynamic: boolean) =>
    (importsByModule.get(module) ?? [])
      .filter((use) => use.from.startsWith(".") && !use.typeOnly && use.isDynamic === isDynamic)
      .map(({ from }) => slashed(relative(SRC, resolve(SRC, dirname(module), from))));

  const startup = new Set(["app/app"]);
  for (const module of startup) imported(module, false).forEach((next) => startup.add(next));
  const deferred = [...importsByModule.keys()].flatMap((module) => imported(module, true));
  expect(startup).toContain("app/composer/PromptBox");
  expect(deferred).toContain("app/model-picker/ModelPickerContent");
  expect(deferred.filter((module) => startup.has(module))).toEqual([]);
});
