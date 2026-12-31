import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vite-plus/test";
import {
  collectLoads,
  compile,
  dataKey,
  evaluate,
  formatDiagnostics,
  initialState,
  probeInteractions,
  type LoadedData,
} from "../src/core/language";
import type { UiNode } from "../src/core/language/types";
import { COMPONENTS, TAUGHT_COMPONENTS } from "../src/core/catalog";
import {
  listGallery,
  loadGalleryFile,
  readGallery,
  readGallerySpec,
} from "../src/server/files/data-source";
import { examplesOf } from "../src/server/examples";
import { GALLERY_LAYOUT } from "../src/app/gallery/galleryLayout.generated";
import { galleryFingerprint, galleryInputs } from "../scripts/gallery-fingerprint";

function errorNodes(nodes: readonly UiNode[]): string[] {
  const found: string[] = [];
  const visit = (value: unknown) => {
    if (Array.isArray(value)) return value.forEach(visit);
    if (typeof value !== "object" || value === null) return;
    const node = value as Partial<UiNode>;
    if (node.kind === "node" && node.type === "Error") found.push(String(node.props?.message));
    Object.values(node.props ?? {}).forEach(visit);
  };
  nodes.forEach(visit);
  return found;
}

describe("gallery", () => {
  // The gallery page and the ui_examples tool both serve these files.
  it("has an example for every component", async () => {
    const names = await listGallery();
    const missing = TAUGHT_COMPONENTS.filter(
      (component) => examplesOf(names, component).length === 0,
    );
    expect(missing).toEqual([]);
  });

  // The gallery page lays every example out from this one read; a second round trip per example moved the page.
  it("lists every example with its source in one read", async () => {
    const { names, sources } = await readGallery();
    expect(names).toEqual(await listGallery());
    for (const name of names) expect(sources[name], name).toBe(await readGallerySpec(name));
  });

  // A component's or one example's page waits only for its own sources.
  it("reads only the sources a route shows", async () => {
    const names = await listGallery();
    expect(Object.keys((await readGallery("Chart")).sources).sort()).toEqual(
      names.filter((name) => /^Chart(-|\.ui$)/.test(name)),
    );
    expect(Object.keys((await readGallery("Chart-funnel")).sources)).toEqual(["Chart-funnel.ui"]);
    expect((await readGallery("Nothing")).sources).toEqual({});
    expect((await readGallery("Badge")).names).toEqual(names);
  });

  // The page reserves these sizes before an example renders; a spec changed since it was measured lays out wrong.
  it("has a size measured from every example's current source", async () => {
    const stale: string[] = [];
    for (const name of await listGallery()) {
      const hash = galleryFingerprint(path.join(import.meta.dirname, "../gallery"), name);
      const entry = GALLERY_LAYOUT.entries[name];
      if (
        entry?.hash !== hash ||
        entry.sizes.length !== GALLERY_LAYOUT.widths.length * 2 ||
        entry.sizes.some((size, at) => at % 2 === 0 && size <= 0)
      )
        stale.push(name);
    }
    expect(stale, "run node scripts/measure-gallery.mjs against a BB with this build").toEqual([]);
    expect(Object.keys(GALLERY_LAYOUT.entries).sort()).toEqual(await listGallery());
  });

  it("reserves local pictures and Mermaid drawings on a first visit", async () => {
    const root = path.join(import.meta.dirname, "../gallery");
    for (const name of await listGallery()) {
      if (name.startsWith("Diagram")) {
        const heights = GALLERY_LAYOUT.entries[name].drawing;
        expect(heights, name).toHaveLength(GALLERY_LAYOUT.widths.length);
        expect(
          heights?.every((height) => height > 0),
          name,
        ).toBe(true);
      }
      for (const src of galleryInputs(root, await readGallerySpec(name))) {
        if (!src.startsWith("images/")) continue;
        const size = GALLERY_LAYOUT.images?.[src];
        expect(size?.width, src).toBeGreaterThan(0);
        expect(size?.height, src).toBeGreaterThan(0);
      }
    }
  });

  // Tests-junit.ui draws the report it Loads: a shorter report is a shorter example.
  it("fingerprints the files an example reads along with its spec", async () => {
    const source = await readGallerySpec("Tests-junit.ui");
    expect(galleryInputs(path.join(import.meta.dirname, "../gallery"), source)).toEqual([
      "data/pytest-junit.xml",
    ]);
    const dir = await mkdtemp(path.join(tmpdir(), "gallery-fingerprint-"));
    try {
      await mkdir(path.join(dir, "data"), { recursive: true });
      await writeFile(path.join(dir, "Tests-junit.ui"), source);
      await writeFile(path.join(dir, "data/pytest-junit.xml"), "one line\n");
      const shorter = galleryFingerprint(dir, "Tests-junit.ui");
      await writeFile(path.join(dir, "data/pytest-junit.xml"), "one line\ntwo lines\n");
      expect(galleryFingerprint(dir, "Tests-junit.ui")).not.toBe(shorter);
      // The parser's paths, however they are quoted.
      await writeFile(path.join(dir, "Quoted.ui"), `Tests(Load('data/pytest-junit.xml'))`);
      expect(galleryInputs(dir, await readFile(path.join(dir, "Quoted.ui"), "utf8"))).toEqual([
        "data/pytest-junit.xml",
      ]);
      const before = galleryFingerprint(dir, "Quoted.ui");
      await writeFile(path.join(dir, "data/pytest-junit.xml"), "one line\n");
      expect(galleryFingerprint(dir, "Quoted.ui")).not.toBe(before);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
    // An image it shows is an input too.
    expect(
      galleryInputs(
        path.join(import.meta.dirname, "../gallery"),
        await readGallerySpec("Image.ui"),
      ),
    ).toContain("images/golden-hour.webp");
  });

  it("names every example after a component", async () => {
    const strays = (await listGallery()).filter(
      (name) => !Object.hasOwn(COMPONENTS, name.replace(/\.ui$/, "").split("-")[0]),
    );
    expect(strays).toEqual([]);
  });

  it("has examples that compile and evaluate without errors", async () => {
    for (const name of await listGallery()) {
      const compiled = compile(await readGallerySpec(name));
      expect(
        formatDiagnostics(compiled.diagnostics.filter((d) => d.severity === "error")),
        name,
      ).toBe("");
      const program = compiled.program!;
      const data = new Map<string, LoadedData>();
      // Every file an example Loads or Snippets must be in gallery/.
      for (const request of collectLoads(program)) {
        const loaded = await loadGalleryFile(request.path, request);
        expect(loaded, `${name}: ${request.path}`).toMatchObject({ ok: true });
        data.set(dataKey(request), loaded);
      }
      const state = initialState(program, data);
      const initial = evaluate(program, state, data);
      expect(
        initial.diagnostics.map((d) => d.message),
        name,
      ).toEqual([]);
      expect(errorNodes(initial.roots), name).toEqual([]);
      // The examples are what agents copy: their inputs must work at every end too.
      const { failures } = probeInteractions(program, state, initial, data);
      expect(
        failures.map(
          ({ probe, diagnostics }) => `after ${probe.describe}: ${formatDiagnostics(diagnostics)}`,
        ),
        name,
      ).toEqual([]);
    }
  });
});
