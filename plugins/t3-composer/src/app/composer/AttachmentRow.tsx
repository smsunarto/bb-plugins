import type {
  ComposerAttachment,
  ExperimentalComposerPendingUpload as PendingUpload,
} from "@get-bb/plugin-sdk/app";
import { Skeleton } from "@bb-plugins/ui/skeleton";
import { isPictureAttachment } from "../../core/attachments";
import { groupContextMentions } from "../../core/context-mentions";
import { FILE_TILE_CLASS, IMAGE_TILE_CLASS, isPictureUpload } from "./attachment-tile";
import { ChunkFailure } from "./ChunkFailure";
import { loadAttachmentTiles } from "./chunks";
import { useComposerHandle } from "./composer-handle";
import { useChunk } from "./useChunk";

const NO_UPLOADS: readonly PendingUpload[] = [];

export interface AttachmentRowProps {
  attachments: readonly ComposerAttachment[];
  pendingUploads?: readonly PendingUpload[];
  attachmentProjectId?: string;
  expandedImagePath: string | null;
  onExpandedImagePathChange: (path: string | null) => void;
  onRemoveAttachment?: (path: string) => void;
}

function Placeholder({ className }: { className: string }) {
  return (
    <div aria-hidden className={className}>
      <Skeleton className="size-full rounded-none" />
    </div>
  );
}

/** The draft's attachments, with tiles standing in for them until their code has loaded. */
export function AttachmentRow({
  attachments,
  pendingUploads = NO_UPLOADS,
  attachmentProjectId,
  expandedImagePath,
  onExpandedImagePathChange,
  onRemoveAttachment,
}: AttachmentRowProps) {
  const contextGroups = groupContextMentions(useComposerHandle().draft.mentions);
  const isEmpty =
    attachments.length === 0 && pendingUploads.length === 0 && contextGroups.length === 0;
  const { chunk, isFailed, retry } = useChunk(loadAttachmentTiles, !isEmpty);
  const pictures = attachments.filter(isPictureAttachment);
  const files = attachments.filter((attachment) => !isPictureAttachment(attachment));
  const pictureUploads = pendingUploads.filter(isPictureUpload);
  const fileUploads = pendingUploads.filter((upload) => !isPictureUpload(upload));

  let content = null;
  if (isEmpty) content = null;
  else if (chunk)
    content = (
      <chunk.AttachmentTiles
        pictures={pictures}
        files={files}
        pictureUploads={pictureUploads}
        fileUploads={fileUploads}
        contextGroups={contextGroups}
        attachmentProjectId={attachmentProjectId}
        onExpand={onExpandedImagePathChange}
        onRemove={onRemoveAttachment}
      />
    );
  else if (isFailed)
    content = (
      <ChunkFailure
        message="Could not show the attachments"
        onRetry={retry}
        className="w-full px-2"
      />
    );
  else
    content = (
      <>
        {[...files, ...fileUploads].map((_, index) => (
          <Placeholder key={`file-${index}`} className={FILE_TILE_CLASS} />
        ))}
        {[...pictures, ...pictureUploads].map((_, index) => (
          <Placeholder key={`picture-${index}`} className={IMAGE_TILE_CLASS} />
        ))}
        {contextGroups.map((group) => (
          <Skeleton key={group.key} className="h-8 w-28" />
        ))}
      </>
    );

  // The row stays mounted, empty and hidden, so other plugins can
  // place chips in its context slot (see composer.css).
  return (
    <>
      <div data-t3-attachments="" className="flex flex-wrap items-end gap-2 p-1">
        {content}
        {/* Other plugins portal attachment-like chips here, such as Agentation's staged annotations. */}
        <span data-composer-context-slot="" className="contents" />
      </div>
      {chunk ? (
        <chunk.AttachmentLightbox
          pictures={pictures}
          attachmentProjectId={attachmentProjectId}
          expandedPath={expandedImagePath}
          onExpand={onExpandedImagePathChange}
        />
      ) : null}
    </>
  );
}
