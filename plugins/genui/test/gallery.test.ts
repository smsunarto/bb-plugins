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
import { listGallery, loadGalleryFile, readGallery, readGallerySpec } from "./server";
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
