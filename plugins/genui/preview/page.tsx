// Browser-only preview entry. The SDK's isolated slot supplies hooks without
// opening BB, connecting to the user's account or exposing any live RPCs.
import { renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { compile, type LoadedData } from "../core";
import type { LoadedImage } from "../data-source";
import { LiveUi } from "../ui/LiveUi";
import { useImageLoader } from "../ui/useLoadedData";

export interface PreviewData {
  source: string;
  files: [string, LoadedData][];
  images: [string, LoadedImage][];
  font: string;
}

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

export function mount(data: PreviewData) {
  const images = new Map(data.images);
  const unavailable = () => ({ ok: false, error: "Unavailable in offline preview" });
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
    },
  });
}
