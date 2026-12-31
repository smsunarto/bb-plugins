// The example specs in gallery/, which the gallery page renders and the
// ui_examples tool quotes, and the files they show. Nothing outside gallery/
// is readable through here.
import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { Effect } from "effect";
import type { LoadedImage } from "../../contract/files";
import type { LoadedData } from "../../core/language";
import { attempt, CallFailed } from "../bb";
import { SharedWork } from "../shared";
import { packagePath } from "./package";
import {
  contains,
  isBinary,
  loadData,
  loadImage,
  loadVideo,
  refuse,
  type FileReader,
} from "./read";

const ROOT = packagePath("gallery");
const SPEC = /^[A-Za-z0-9][A-Za-z0-9._-]*\.ui$/;

/** The gallery's example specs, by file name. */
export const listGallery: Effect.Effect<string[]> = attempt(() =>
  readdir(ROOT, { withFileTypes: true }),
).pipe(
  Effect.map((entries) =>
    entries
      .filter((entry) => entry.isFile() && SPEC.test(entry.name))
      .map((entry) => entry.name)
      .sort((a, b) => a.localeCompare(b)),
  ),
  Effect.catch(() => Effect.succeed([])),
);

export const readGallerySpec = (name: string): Effect.Effect<string, CallFailed> =>
  SPEC.test(name)
    ? attempt((signal) => readFile(path.join(ROOT, name), { encoding: "utf8", signal }))
    : Effect.fail(CallFailed.from(new Error(`not a gallery spec: ${name}`)));

/**
 * Every example spec's name, with the sources of those `scope` shows: ""
 * for all of them (the index), a component name for its examples, or one
 * example's name without `.ui`. A spec that can't be read is listed without a
 * source.
 */
export const readGallery = Effect.fnUntraced(function* (scope = "") {
  const names = yield* listGallery;
  const wanted = names.filter((name) => {
    const base = name.replace(/\.ui$/, "");
    return scope === "" || base === scope || base.split("-")[0] === scope;
  });
  const sources = yield* Effect.forEach(
    wanted,
    (name) =>
      Effect.match(readGallerySpec(name), {
        onFailure: () => [],
        onSuccess: (source) => [[name, source] as const],
      }),
    { concurrency: 16 },
  );
  return { names, sources: Object.fromEntries(sources.flat()) };
});

/** Gallery specs Load and show files relative to gallery/, and nothing outside it. */
const readGalleryFile: FileReader = Effect.fnUntraced(function* (requested, maxBytes) {
  const target = path.resolve(ROOT, requested);
  if (path.isAbsolute(requested) || !contains(ROOT, target))
    return yield* refuse("gallery specs can only load files in gallery/");
  return yield* Effect.gen(function* () {
    const { size } = yield* attempt(() => stat(target));
    if (size > maxBytes) return yield* refuse(`${size} bytes is over the ${maxBytes}-byte limit`);
    const encoding = isBinary(requested) ? ("base64" as const) : ("utf8" as const);
    const content = yield* attempt((signal) => readFile(target, { encoding, signal }));
    return { content, encoding };
  }).pipe(
    Effect.catchTag("CallFailed", ({ code, message }) =>
      refuse(code === "ENOENT" ? "file not found" : message),
    ),
  );
});

export const loadGalleryFile = (
  requested: string,
  options?: { raw?: boolean },
): Effect.Effect<LoadedData> => loadData(readGalleryFile, requested, options);

export const loadGalleryImage = (requested: string): Effect.Effect<LoadedImage> =>
  loadImage(readGalleryFile, requested);

export const loadGalleryVideo = (requested: string): Effect.Effect<LoadedImage> =>
  loadVideo(readGalleryFile, requested);

/** Excalifont (Latin) as a data URL, for Excalidraw-style diagrams; read once. */
export const sketchFont = Effect.flatMap(SharedWork, ({ keep }) =>
  keep(
    "sketch-font",
    Effect.map(
      attempt(() => readFile(packagePath("assets", "fonts", "Excalifont-Regular-latin.woff2"))),
      (bytes) => `data:font/woff2;base64,${bytes.toString("base64")}`,
    ),
  ),
);
