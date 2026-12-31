import { readFile } from "node:fs/promises";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { browserBundle } from "../browser-bundle";
import {
  collectLoads,
  compile,
  dataKey,
  evaluate,
  formatDiagnostics,
  initialState,
} from "../../core/language";
import { localImages, projectRequests } from "../../core/markdown";
import {
  loadThreadFile,
  loadThreadImage,
  packagePath,
  sketchFontDataUrl,
} from "../files/data-source";
import { mapLimit } from "../../core/kit/map-limit";
import type { PreviewData } from "../../contract/preview";

let bundle: Promise<string> | undefined;

export function uiBundle() {
  // Testing Library's act() needs the development build of React.
  return (bundle ??= browserBundle({
    entryPoints: ["src/app/preview-page.tsx"],
    globalName: "genuiPreview",
    loader: { ".css": "empty" },
    define: { "process.env.NODE_ENV": '"development"' },
  }).catch((error) => {
    bundle = undefined;
    throw error;
  }));
}

// Keep checkout-host reads bounded. After one fails, other workers may finish
// their current read, but must not start the rest of the queue.
function readAssets<T, R>(items: readonly T[], signal: AbortSignal, load: (item: T) => Promise<R>) {
  const failed = new AbortController();
  return mapLimit(items, 3, async (item) => {
    signal.throwIfAborted();
    failed.signal.throwIfAborted();
    try {
      return await load(item);
    } catch (error) {
      failed.abort(error);
      throw error;
    }
  });
}

export async function prepareUi(
  bb: BbPluginApi,
  threadId: string,
  source: string,
  signal: AbortSignal,
) {
  const { program, diagnostics } = compile(source);
  if (!program) throw new Error(formatDiagnostics(diagnostics));
  let remaining = 8 * 1024 * 1024;
  const charge = (chars: number) => {
    remaining -= chars;
    if (remaining < 0) throw new Error("Preview data exceeds 8 MiB. Use a smaller sample.");
  };
  const requests = collectLoads(program);
  if (requests.length > 16) throw new Error("Preview at most 16 files at once.");
  const files = await readAssets(
    requests,
    signal,
    async (request): Promise<PreviewData["files"][number]> => {
      const file = await loadThreadFile(bb, threadId, request.path, request);
      if (!file.ok) throw new Error(file.error);
      charge(Buffer.byteLength(JSON.stringify(file)));
      return [dataKey(request), file];
    },
  );
  const data = new Map(files);
  const result = evaluate(program, initialState(program, data), data);
  const paths = [...new Set(localImages(result.roots))];
  if (paths.length > 16) throw new Error("Preview at most 16 images at once.");
  const images = await readAssets(
    paths,
    signal,
    async (path): Promise<PreviewData["images"][number]> => {
      const image = await loadThreadImage(bb, threadId, path);
      if (!image.ok) throw new Error(image.error);
      charge(image.dataUrl.length);
      return [path, image];
    },
  );
  signal.throwIfAborted();
  const [script, css, font] = await Promise.all([
    uiBundle(),
    readFile(packagePath("dist", "app.css"), "utf8"),
    source.includes("Diagram") ? sketchFontDataUrl() : "",
  ]);
  return {
    kind: "ui" as const,
    script,
    css,
    data: { source, files, images, font },
    project: projectRequests(result.roots).length > 0,
  };
}
