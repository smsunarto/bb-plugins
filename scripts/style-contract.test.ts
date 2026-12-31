import { expect, test } from "vite-plus/test";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import {
  fixFor,
  isReExport,
  readBaseline,
  scanFile,
  scanPrimitive,
  scanRepository,
  scanned,
  scanSelectors,
  sharedPrimitives,
  unrecorded,
} from "./style-contract";

const rulesIn = (file: string, source: string) => scanFile(file, source).map((v) => v.rule);

test("plugins add no style drift beyond the frozen baseline", () => {
  const added = unrecorded(scanRepository(), readBaseline());
  const report = added.map(
    (v) => `${v.file}:${v.line} ${v.rule}: ${fixFor(v.rule)}\n  ${v.source}`,
  );
  expect(report).toEqual([]);
});

test("flags hand-picked edges, colors, and universal-bucket utilities", () => {
  const tsx = "a.tsx";
  expect(rulesIn(tsx, `<div className="border border-border/60" />`)).toEqual(["edge-opacity"]);
  expect(rulesIn(tsx, `<b className="ring-1 ring-border ring-inset" />`)).toEqual(["ring-edge"]);
  expect(rulesIn(tsx, `<b className="rounded-[7px] shadow-[0_0_0_1px_red]" />`)).toEqual([
    "arbitrary-edge",
    "arbitrary-edge",
  ]);
  expect(rulesIn(tsx, `<Icon name="Loading" className="size-3 animate-spin" />`)).toEqual([
    "own-spinner",
  ]);
  expect(rulesIn(tsx, `<ul className="space-y-2" />`)).toEqual(["universal-bucket"]);
  expect(rulesIn(tsx, `<i style={{ color: "#ff0000" }} />`)).toEqual(["raw-color"]);
  expect(
    rulesIn("a.css", `.x { box-shadow: 0 0 0 0.5px color-mix(in srgb, red 8%, blue); }`),
  ).toEqual(["hairline-literal", "raw-color"]);
});

test("flags a wrapping heading whether its attributes share the tag's line or follow it", () => {
  const tsx = "a.tsx";
  const lineOf = (source: string) =>
    scanFile(tsx, source).map(({ rule, line, source: text }) => [rule, line, text]);
  expect(lineOf(`<h2 className="line-clamp-2">{title}</h2>`)).toEqual([
    ["wrapping-heading", 1, `<h2 className="line-clamp-2">{title}</h2>`],
  ]);
  const multiLine = `<section>\n  <h2\n    id="title"\n    className="font-semibold text-balance"\n  >\n    {title}\n  </h2>\n</section>`;
  expect(lineOf(multiLine)).toEqual([
    ["wrapping-heading", 4, `className="font-semibold text-balance"`],
  ]);
  expect(
    rulesIn(tsx, `<h2\n  className="truncate"\n>\n  <span className="text-balance" />\n</h2>`),
  ).toEqual([]); // An editable heading may wrap while it is being edited.
  expect(rulesIn(tsx, `<h1 className="truncate focus:whitespace-normal">{title}</h1>`)).toEqual([]);
  expect(rulesIn(tsx, `<h1 className="truncate sm:whitespace-normal">{title}</h1>`)).toEqual([
    "wrapping-heading",
  ]);
});

test("leaves focus and selection rings, theme utilities, and comments alone", () => {
  const tsx = "a.tsx";
  expect(
    rulesIn(tsx, `<b className="focus-visible:ring-1 ring-2 ring-ring border-border" />`),
  ).toEqual([]);
  expect(rulesIn(tsx, `// issue #128 used border-border/60\nconst a = 1;`)).toEqual([]);
  expect(rulesIn("a.css", `/* #fff 0.5px */ .x { color: var(--foreground); }`)).toEqual([]);
  expect(rulesIn("a.css", `.x { border: 1.5px solid; font-size: 12.5px; }`)).toEqual([]);
  expect(rulesIn("a.css", `.x { border: .5px solid; }`)).toEqual(["hairline-literal"]);
  expect(rulesIn(tsx, `const url = "https://x.test/#abc";`)).toEqual([]);
});

test("accepts a shared primitive only as a re-export", () => {
  expect(isReExport(`export { Button, type ButtonProps } from "@bb-plugins/ui/button";\n`)).toBe(
    true,
  );
  expect(isReExport(`export {\n  Card,\n  CardHeader,\n} from "@bb-plugins/ui/card";\n`)).toBe(
    true,
  );
  expect(
    isReExport(`import { cva } from "class-variance-authority";\nexport function Button() {}`),
  ).toBe(false);
});

test("flags local copies of shared components, hooks, and helpers", () => {
  const shared = sharedPrimitives();
  expect(
    scanPrimitive("plugins/x/components/ui/dialog.tsx", "export function Dialog() {}", shared),
  ).toEqual([
    {
      file: "plugins/x/components/ui/dialog.tsx",
      rule: "local-primitive",
      line: 1,
      source: "dialog",
    },
  ]);
  expect(
    scanPrimitive(
      "plugins/x/src/app/components/ui/hooks/use-media-query.ts",
      "export function useMediaQuery() {}",
      shared,
    ),
  ).toEqual([
    {
      file: "plugins/x/src/app/components/ui/hooks/use-media-query.ts",
      rule: "local-primitive",
      line: 1,
      source: "hooks/use-media-query",
    },
  ]);
  expect(
    scanPrimitive(
      "plugins/x/lib/portal-scope.ts",
      "export function usePortalScopeProps() {}",
      shared,
    ),
  ).toEqual([
    {
      file: "plugins/x/lib/portal-scope.ts",
      rule: "local-primitive",
      line: 1,
      source: "lib/portal-scope",
    },
  ]);
});

test("exempts the palette owner, the shared package, tests, and build output", () => {
  expect(scanned("plugins/source-control/src/app/ui.tsx")).toBe(true);
  expect(scanned("plugins/monokai/app/diff-header.css")).toBe(false);
  expect(scanned("packages/ui/src/controls.css")).toBe(false);
  expect(scanned("plugins/genui/dist/app.css")).toBe(false);
  expect(scanned("plugins/genui/ui/Table.test.tsx")).toBe(false);
});

test("plugins keep no vendored copies under components/ui", () => {
  const vendored = execFileSync(
    "git",
    ["ls-files", "--cached", "--others", "--exclude-standard", "plugins"],
    { encoding: "utf8" },
  )
    .split("\n")
    .filter(
      (file) =>
        file.includes("/components/ui/") &&
        !file.includes("/node_modules/") &&
        !/\.test\.tsx?$/.test(file) &&
        existsSync(file),
    );
  expect(vendored).toEqual([]);
});

test("flags hand-written selectors that anchor on Tailwind utilities", () => {
  const css = `[data-promptbox-shell] section.rounded-lg.border-border,\n.dark .x {\n  color: var(--foreground);\n}\n.bg-background\\/70:hover { opacity: 1; }\n.pe-panel { border: 0; }\n`;
  expect(scanSelectors("a.css", css).map((v) => [v.line, v.source])).toEqual([
    [1, "[data-promptbox-shell] section.rounded-lg.border-border,"],
    [1, "[data-promptbox-shell] section.rounded-lg.border-border,"],
    [5, ".bg-background\\/70:hover { opacity: 1; }"],
  ]);
});
