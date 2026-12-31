// What the server hands the offline preview page (app/preview-page.tsx), which
// it bundles and runs in its own Chromium to photograph a block.
import type { LoadedData } from "../core/language/data";
import type { LoadedImage } from "./files";

export interface PreviewData {
  readonly source: string;
  readonly files: readonly (readonly [key: string, file: LoadedData])[];
  readonly images: readonly (readonly [path: string, image: LoadedImage])[];
  /** The hand-drawn font as a data URL, or "" for a block without a diagram. */
  readonly font: string;
}

/** The bundle's global. */
export interface PreviewPage {
  /** Resolves once the block is on the page, with the code of every component it uses. */
  mount(data: PreviewData): Promise<void>;
}
