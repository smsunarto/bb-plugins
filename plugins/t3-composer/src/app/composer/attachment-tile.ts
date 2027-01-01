import type { ExperimentalComposerPendingUpload as PendingUpload } from "@get-bb/plugin-sdk/app";
import { isVideoAttachment } from "../../core/attachments";

/* ChatGPT-style tiles: 120px tall, image tiles square, file tiles wider with a name footer. */
const TILE_CLASS =
  "relative flex h-[120px] shrink-0 flex-col overflow-hidden rounded-xl border border-foreground/10 bg-background";
export const IMAGE_TILE_CLASS = `${TILE_CLASS} w-[120px]`;
export const FILE_TILE_CLASS = `${TILE_CLASS} w-[160px]`;

export function isPictureUpload(upload: PendingUpload): boolean {
  return (
    upload.file.type.startsWith("image/") ||
    isVideoAttachment({ path: upload.file.name, mimeType: upload.file.type })
  );
}
