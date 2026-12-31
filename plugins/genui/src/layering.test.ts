/**
 * The layers depend one way: core ← contract ← {host, server, app}. A file
 * importing against that direction, by whatever form of import, fails here
 * before it couples two tiers. Tests that need two tiers live in `test/`.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { describe, expect, it } from "vite-plus/test";

const SRC = import.meta.dirname;

/** Which layers each layer may import from inside `src`. */
const ALLOWED: Readonly<Record<string, readonly string[]>> = {
  core: ["core"],
  contract: ["core", "contract"],
  host: ["core", "contract", "host"],
  server: ["core", "contract", "server"],
  app: ["core", "contract", "app"],
};

/** What core and contract may import from outside `src`: nothing that needs a server, a host or a page. */
const EXTERNAL: Readonly<Record<string, readonly string[]>> = {
  core: ["@bb-plugins/review-request/pull-request-url", "cron-parser"],
  contract: ["@get-bb/plugin-sdk", "zod"],
};

const isTest = (path: string) => /\.test\.tsx?$|-test-helpers\.ts$/.test(path);

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return files(path);
    return /\.tsx?$/.test(name) ? [path] : [];
  });
}

/** Every module a file names: static, side-effect, re-exported, dynamic, type-only, required or mocked. */
export function specifiers(source: string): string[] {
  const code = source.replace(/\/\*[\s\S]*?\*\/|(?<![:"'`\\\w])\/\/.*$/gm, "");
  const forms = [
    /^\s*(?:import|export)\b[^;"'`]*?\bfrom\s*["']([^"']+)["']/gm,
    /^\s*import\s*["']([^"']+)["']/gm,
    /\b(?:import|require|importActual|importOriginal|mock|doMock)\s*(?:<[^>]*>)?\(\s*["'`]([^"'`]+)["'`]/g,
  ];
  return forms.flatMap((form) => Array.from(code.matchAll(form), (match) => match[1] ?? ""));
}

function layerOf(path: string): string | null {
  const [first = ""] = relative(SRC, path).split(/[\\/]/);
  return first in ALLOWED ? first : null;
}

const imports = files(SRC).flatMap((file) => {
  const layer = layerOf(file);
  if (layer === null) return [];
  return specifiers(readFileSync(file, "utf8")).map((specifier) => ({
    file: relative(SRC, file),
    layer,
    specifier,
    target: specifier.startsWith(".") ? resolve(dirname(file), specifier) : null,
  }));
});

describe("specifiers", () => {
  it.each([
    ['import { a } from "../server/server";', ["../server/server"]],
    ['import {\n  a,\n  b,\n} from "./x";\nexport * from "./y";', ["./x", "./y"]],
    ['import type { A } from "./x";', ["./x"]],
    ['import "./app.css";', ["./app.css"]],
    ['const page = lazy(() => import("./page"));', ["./page"]],
    ['type Server = typeof import("../server/server");', ["../server/server"]],
    ['vi.mock("../server/server", () => ({}));', ["../server/server"]],
    ['// import { a } from "../server/server";\n/* import "./x"; */', []],
  ])("reads %j", (source, expected) => {
    expect(specifiers(source)).toEqual(expected);
  });
});

describe("layers", () => {
  it("import only toward core", () => {
    const violations = imports.flatMap(({ file, layer, specifier, target }) => {
      const to = target === null ? null : layerOf(target);
      return to === null || ALLOWED[layer]?.includes(to)
        ? []
        : [`${file} imports ${to} (${specifier})`];
    });
    expect(violations).toEqual([]);
  });

  it("name files by relative path, so no alias hides a layer", () => {
    const aliased = imports.filter(
      ({ specifier }) => /^[@~#]\//.test(specifier) || /bb-plugin-genui/.test(specifier),
    );
    expect(aliased).toEqual([]);
  });

  it("keep page, server and Node modules out of core and contract", () => {
    const violations = imports.flatMap(({ file, layer, specifier, target }) => {
      const allowed = EXTERNAL[layer];
      if (allowed === undefined || target !== null || isTest(file)) return [];
      return allowed.includes(specifier) ? [] : [`${file} imports ${specifier}`];
    });
    expect(violations).toEqual([]);
  });

  it("run Effect on the server only", () => {
    const violations = imports.flatMap(({ file, layer, specifier }) =>
      layer !== "server" && /^(?:effect|@effect\/|@bb-plugins\/effect-bridge)/.test(specifier)
        ? [`${file} imports ${specifier}`]
        : [],
    );
    expect(violations).toEqual([]);
  });
});
