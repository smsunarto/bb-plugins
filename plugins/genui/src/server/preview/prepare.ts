// Everything one block needs to draw offline: a ```ui spec with the files and
// images it shows, or an ```app page with the libraries it declares.
import { readFile } from "node:fs/promises";
import { Effect } from "effect";
import type { PreviewData } from "../../contract/preview";
import { appLibraries } from "../../core/app-block/appLibraries";
import {
  collectLoads,
  compile,
  dataKey,
  evaluate,
  formatDiagnostics,
  initialState,
} from "../../core/language";
import { localImages, projectRequests } from "../../core/markdown";
import { attempt } from "../bb";
import { Bundles } from "../browser-bundle";
import { sketchFont } from "../files/gallery";
import { packagePath } from "../files/package";
import { refuse, type LoadFailed } from "../files/read";
import { ThreadFiles } from "../files/thread-files";

const MAX_FILES = 16;
const MAX_ASSET_CHARS = 8 * 1024 * 1024;

export type PreparedBlock =
  | { readonly kind: "app"; readonly html: string; readonly scripts: readonly string[] }
  | {
      readonly kind: "ui";
      readonly script: string;
      readonly css: string;
      readonly data: PreviewData;
      /** The block shows live project data, which a preview can't read. */
      readonly project: boolean;
    };

/** Reads on the checkout's host: a few at a time, and none after the first that fails. */
const readAssets = <A, B, E, R>(items: readonly A[], read: (item: A) => Effect.Effect<B, E, R>) =>
  Effect.forEach(items, read, { concurrency: 3 });

export const prepareUi = Effect.fnUntraced(function* (threadId: string, source: string) {
  const threadFiles = yield* ThreadFiles;
  const bundles = yield* Bundles;
  const { program, diagnostics } = compile(source);
  if (!program) return yield* refuse(formatDiagnostics(diagnostics));

  let remaining = MAX_ASSET_CHARS;
  const charge = (chars: number) =>
    Effect.suspend(() => {
      remaining -= chars;
      return remaining < 0
        ? refuse("Preview data exceeds 8 MiB. Use a smaller sample.")
        : Effect.void;
    });

  const requests = collectLoads(program);
  if (requests.length > MAX_FILES) return yield* refuse("Preview at most 16 files at once.");
  const files = yield* readAssets(
    requests,
    Effect.fnUntraced(function* (request): Effect.fn.Return<
      PreviewData["files"][number],
      LoadFailed
    > {
      const file = yield* threadFiles.data(threadId, request.path, request);
      if (!file.ok) return yield* refuse(file.error);
      yield* charge(Buffer.byteLength(JSON.stringify(file)));
      return [dataKey(request), file];
    }),
  );

  const data = new Map(files);
  const { roots } = evaluate(program, initialState(program, data), data);
  const paths = [...new Set(localImages(roots))];
  if (paths.length > MAX_FILES) return yield* refuse("Preview at most 16 images at once.");
  const images = yield* readAssets(
    paths,
    Effect.fnUntraced(function* (path): Effect.fn.Return<
      PreviewData["images"][number],
      LoadFailed
    > {
      const image = yield* threadFiles.image(threadId, path);
      if (!image.ok) return yield* refuse(image.error);
      yield* charge(image.dataUrl.length);
      return [path, image];
    }),
  );

  const [script, css, font] = yield* Effect.all(
    [
      bundles.previewPage,
      attempt((signal) => readFile(packagePath("dist", "app.css"), { encoding: "utf8", signal })),
      source.includes("Diagram") ? sketchFont : Effect.succeed(""),
    ],
    { concurrency: "unbounded" },
  );
  return {
    kind: "ui",
    script,
    css,
    data: { source, files, images, font },
    project: projectRequests(roots).length > 0,
  } satisfies PreparedBlock;
});

export const prepareApp = Effect.fnUntraced(function* (html: string) {
  const bundles = yield* Bundles;
  const libraries = appLibraries(html);
  if (!libraries.ok) return yield* refuse(libraries.error);
  const scripts = yield* Effect.forEach(libraries.names, bundles.library, {
    concurrency: "unbounded",
  });
  return { kind: "app", html, scripts } satisfies PreparedBlock;
});
