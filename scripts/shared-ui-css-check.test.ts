import { afterEach, expect, test } from "vite-plus/test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { checkSharedUiCss } from "./shared-ui-css-check";
import { sheetClasses } from "./shared-ui-styles";

const TOKEN = "bbui-0123456789ab-button";
const CSS = `.${TOKEN}{color:red}`;

const scratch: string[] = [];
afterEach(() => {
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** Writes one shared-UI consumer plugin under a fresh plugins directory and returns that directory. */
function consumer(id: string, files: Record<string, string>): string {
  const plugins = mkdtempSync(join(tmpdir(), "shared-ui-css-check-"));
  scratch.push(plugins);
  const all: Record<string, string> = {
    "package.json": JSON.stringify({ devDependencies: { "@bb-plugins/ui": "workspace:*" } }),
    "node_modules/@bb-plugins/ui/package.json": "{}",
    ...files,
  };
  for (const [path, content] of Object.entries(all)) {
    const full = join(plugins, id, path);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
  return plugins;
}

const chunkedMeta = JSON.stringify({ chunks: ["chunks/chunk-A.js", "chunks/Lazy-B.js"] });

test("only exact control class selectors cover a bundle token", () => {
  for (const css of [
    `.${TOKEN}-extra{}`,
    `.${TOKEN}2{}`,
    `.${TOKEN}_other{}`,
    `/* .${TOKEN}{} */ [title=".${TOKEN}"]{content:".${TOKEN}"}`,
  ]) {
    const plugins = consumer("sample", { "dist/app.js": TOKEN, "dist/app.css": css });
    expect(checkSharedUiCss(plugins)).toEqual([`sample: missing ${TOKEN} in built CSS`]);
  }
  for (const css of [
    `.${TOKEN}:hover{}`,
    `.prefix.${TOKEN}[disabled]{}`,
    `.root:where(:not(.${TOKEN})){}`,
    `@media (min-width: 1px) { :is(.other,.${TOKEN}){} }`,
  ]) {
    const plugins = consumer("sample", { "dist/app.js": TOKEN, "dist/app.css": css });
    expect(checkSharedUiCss(plugins)).toEqual([]);
  }
});

test("a bundled prefix stands for every class of its stylesheet", () => {
  const [[prefix, classes]] = [...sheetClasses()] as [[string, string[]]];
  const check = (css: string) =>
    checkSharedUiCss(
      consumer("sample", { "dist/app.js": `n=>"${prefix}"+n`, "dist/app.css": css }),
    );
  expect(classes.length).toBeGreaterThan(20);
  expect(check(classes.map((name) => `.${name}{}`).join(""))).toEqual([]);
  expect(
    check(
      classes
        .slice(1)
        .map((name) => `.${name}{}`)
        .join(""),
    ),
  ).toEqual([`sample: missing ${classes[0]} in built CSS`]);
  const old = consumer("sample", { "dist/app.js": '"bbui-0123456789ab-"+n', "dist/app.css": CSS });
  expect(checkSharedUiCss(old)[0]).toBe(
    "sample: app.js has classes of another kit version, bbui-0123456789ab-",
  );
});

test("passes when the controls live only in a chunk app.meta.json lists", () => {
  const plugins = consumer("kitchen-sink", {
    "dist/app.js": 'import{a}from"./chunks/chunk-A.js";',
    "dist/app.meta.json": chunkedMeta,
    "dist/chunks/chunk-A.js": `export const a="${TOKEN}";`,
    "dist/chunks/Lazy-B.js": "export const b=1;",
    "dist/app.css": CSS,
  });
  expect(checkSharedUiCss(plugins)).toEqual([]);
});

test("checks chunk tokens against the built CSS", () => {
  const plugins = consumer("kitchen-sink", {
    "dist/app.js": "",
    "dist/app.meta.json": chunkedMeta,
    "dist/chunks/chunk-A.js": "",
    "dist/chunks/Lazy-B.js": `export const b="${TOKEN}";`,
    "dist/app.css": "",
  });
  expect(checkSharedUiCss(plugins)).toEqual([`kitchen-sink: missing ${TOKEN} in built CSS`]);
});

test("fails when no app file carries the shared controls", () => {
  const plugins = consumer("kitchen-sink", {
    "dist/app.js": "",
    "dist/app.meta.json": chunkedMeta,
    "dist/chunks/chunk-A.js": "",
    "dist/chunks/Lazy-B.js": "",
    "dist/app.css": CSS,
  });
  expect(checkSharedUiCss(plugins)).toEqual([
    "kitchen-sink: shared controls missing from app bundle",
  ]);
});

test("ignores the server bundle and chunks app.meta.json does not list", () => {
  const plugins = consumer("kitchen-sink", {
    "dist/app.js": "",
    "dist/app.meta.json": chunkedMeta,
    "dist/chunks/chunk-A.js": "",
    "dist/chunks/Lazy-B.js": "",
    "dist/chunks/stale-C.js": `"${TOKEN}"`,
    "dist/server.js": `"${TOKEN}"`,
    "dist/app.css": CSS,
  });
  expect(checkSharedUiCss(plugins)).toEqual([
    "kitchen-sink: shared controls missing from app bundle",
  ]);
});

test("reports a listed chunk the build did not write", () => {
  const plugins = consumer("kitchen-sink", {
    "dist/app.js": `"${TOKEN}"`,
    "dist/app.meta.json": chunkedMeta,
    "dist/chunks/chunk-A.js": "",
    "dist/app.css": CSS,
  });
  expect(checkSharedUiCss(plugins)).toEqual([
    "kitchen-sink: app.meta.json lists dist/chunks/Lazy-B.js, which the build did not write",
  ]);
});

test("reads only app.js from an unchunked build", () => {
  const passing = consumer("kitchen-sink", {
    "dist/app.js": `"${TOKEN}"`,
    "dist/app.meta.json": JSON.stringify({ sdkVersion: "0.6.157" }),
    "dist/app.css": CSS,
  });
  expect(checkSharedUiCss(passing)).toEqual([]);
  const missingCss = consumer("kitchen-sink", { "dist/app.js": `"${TOKEN}"` });
  expect(checkSharedUiCss(missingCss)).toEqual([`kitchen-sink: missing ${TOKEN} in built CSS`]);
});

test.each(["monokai", "linear-agent", "t3-inline-vis"])(
  "exempts %s, which imports only non-control helpers",
  (id) => {
    const plugins = consumer(id, { "dist/app.js": "", "dist/app.css": "" });
    expect(checkSharedUiCss(plugins)).toEqual([]);
  },
);

test("checks t3-inline-vis styles if it starts using shared controls", () => {
  const plugins = consumer("t3-inline-vis", { "dist/app.js": `"${TOKEN}"` });
  expect(checkSharedUiCss(plugins)).toEqual([`t3-inline-vis: missing ${TOKEN} in built CSS`]);
});
