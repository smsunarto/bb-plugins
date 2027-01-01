// Browser-only preview entry. The SDK's isolated slot supplies hooks without
// opening BB, connecting to the user's account or exposing any live RPCs.
import { renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { compile } from "../core/language";
import { calledNames } from "../core/language/ast";
import type { PreviewData, PreviewPage } from "../contract/preview";
import { LiveUi } from "./block/LiveUi";
import { useImageLoader } from "./block/useLoadedData";
import { chunksOf, loadChunk } from "./chunks";

function Preview({ source, files }: PreviewData) {
  const loadImage = useImageLoader("gallery");
  const { program, diagnostics } = compile(source);
  if (!program) throw new Error("Invalid UI block");
  return (
    <div data-bb-plugin="genui" data-bb-plugin-root="genui" data-genui-fence="">
      <LiveUi
        program={program}
        compileDiagnostics={diagnostics}
        source={source}
        stateKey="preview"
        data={new Map(files)}
        answers={{ kind: "gallery" }}
        openFile={null}
        loadImage={loadImage}
        readText={null}
        loadVideo={null}
        threadId={null}
        blockKey={null}
      />
    </div>
  );
}

export const mount: PreviewPage["mount"] = async (data) => {
  // The names as compiled: a misspelled one is corrected in place.
  const components = calledNames(compile(data.source).statements);
  await Promise.all(chunksOf(components).map((name) => loadChunk(name)));
  const images = new Map(data.images);
  const unavailable = () => ({ ok: false, error: "Unavailable in offline preview" });
  // Project data is never read here, so its blocks are photographed as they
  // look while it loads; the server's report says why (preview/browser.ts).
  const loading = () => new Promise<never>(() => undefined);
  renderSlot({ component: Preview }, data, {
    pluginId: "genui",
    settings: { animations: false },
    rpc: {
      gallery_media: (input) =>
        typeof input === "object" &&
        input !== null &&
        "path" in input &&
        typeof input.path === "string"
          ? (images.get(input.path) ?? unavailable())
          : unavailable(),
      sketch_font: () => ({ dataUrl: data.font }),
      web_image: unavailable,
      web_search: unavailable,
      web_photo: unavailable,
      web_geocode: unavailable,
      web_tile: unavailable,
      project_changes: loading,
      project_patches: loading,
      project_commits: loading,
      project_threads: loading,
      project_environments: loading,
      project_environment: loading,
      project_plugins: loading,
    },
  });
};
