/** The page of `wheel.test.ts`: one reply block at a time, halfway down a long chat that scrolls. */
import { renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { LiveUi } from "../src/app/block/LiveUi";
import { useImageLoader, useTextLoader } from "../src/app/block/useLoadedData";
import type { LoadedImage } from "../src/contract/files";
import type { ThreadsResult } from "../src/core/components/project/project";
import { compile, type LoadedData } from "../src/core/language";
import { loadComponents } from "./chunks";

export interface Block {
  source: string;
  files: [string, LoadedData][];
  /** The Animations setting, off unless given. */
  animations?: boolean;
  /** Drawn as in a thread, whose subthreads these are. */
  threads?: ThreadsResult;
}

function Chat({ block }: { block: Block }) {
  const loadImage = useImageLoader("gallery");
  const readText = useTextLoader("gallery");
  const { program, diagnostics } = compile(block.source);
  if (!program) throw new Error(diagnostics.map((diagnostic) => diagnostic.message).join("\n"));
  const spacer = <div style={{ height: 3000 }} />;
  return (
    <div
      id="chat"
      style={{ height: "100vh", overflowX: "hidden", overflowY: "auto", overflowAnchor: "none" }}
    >
      {spacer}
      <div id="block" style={{ maxWidth: 760, margin: "0 auto", padding: "0 16px" }}>
        <LiveUi
          program={program}
          compileDiagnostics={diagnostics}
          source={block.source}
          stateKey="wheel"
          data={new Map(block.files)}
          answers={{ kind: "gallery" }}
          openFile={null}
          loadImage={loadImage}
          readText={readText}
          loadVideo={null}
          threadId={block.threads === undefined ? null : "thr_wheel"}
          blockKey={null}
        />
      </div>
      {spacer}
    </div>
  );
}

let shown: ReturnType<typeof renderSlot> | undefined;
function showBlock(block: Block) {
  shown?.unmount();
  localStorage.clear(); // an answer in the last block is not one in this
  const unavailable = () => ({ ok: false, error: "Unavailable offline" });
  shown = renderSlot(
    { component: Chat },
    { block },
    {
      pluginId: "genui",
      settings: { animations: block.animations ?? false },
      rpc: {
        gallery_data: (input) => window.readGalleryFile((input as { path: string }).path),
        gallery_media: (input) => window.readGalleryImage((input as { path: string }).path),
        project_threads: () => block.threads ?? unavailable(),
        sketch_font: () => ({ dataUrl: "" }),
        web_image: unavailable,
        web_search: unavailable,
        web_photo: unavailable,
        web_geocode: unavailable,
        web_tile: unavailable,
      },
    },
  );
}

declare global {
  interface Window {
    /** Both from the test, which can read the gallery's folder. */
    readGalleryFile: (path: string) => Promise<LoadedData>;
    readGalleryImage: (path: string) => Promise<LoadedImage>;
    showBlock: (block: Block) => void;
  }
}
// Every component's code first, so that a block is drawn whole.
void loadComponents().then(() => (window.showBlock = showBlock));
