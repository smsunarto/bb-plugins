import { VideoThumbnail } from "@bb-plugins/ui/video-thumbnail";
import { useEffect, useState, type ReactElement, type ReactNode } from "react";
import {
  experimental_ImageLightbox as ImageLightbox,
  experimental_useComposerRenderer as useComposerRenderer,
  type ComposerAttachment,
  type ExperimentalComposerPendingUpload as PendingAttachmentUpload,
  type ExperimentalComposerRendererApi,
} from "@get-bb/plugin-sdk/app";
import { isImageAttachment, isVideoAttachment, wrappedIndex } from "./attachments";
import { useComposerHandle } from "./composer-handle";
import { LongPressHint, TooltipHint, type LongPressAction } from "./LongPressHint";
import {
  groupContextMentions,
  withoutMentions,
  type ContextMentionGroup,
} from "./context-mentions";
import { Button } from "@bb-plugins/ui/button";
import { Icon } from "@bb-plugins/ui/icon";
import { Skeleton } from "@bb-plugins/ui/skeleton";
import { TooltipProvider } from "@bb-plugins/ui/tooltip";
import { cn } from "@/lib/utils";

function resolveAttachmentPreviewSrc(
  renderer: ExperimentalComposerRendererApi,
  path: string,
  attachmentProjectId: string | undefined,
): string {
  return renderer.attachmentSrc(path, attachmentProjectId);
}

/* ChatGPT-style tiles: 120px tall, image tiles square, file tiles wider with a name footer. */
const TILE_CLASS =
  "relative flex h-[120px] shrink-0 flex-col overflow-hidden rounded-[12px] border border-[color-mix(in_srgb,var(--foreground)_10%,transparent)] bg-background";
const IMAGE_TILE_CLASS = `${TILE_CLASS} w-[120px]`;
const NO_PENDING_UPLOADS: readonly PendingAttachmentUpload[] = [];
const FILE_TILE_CLASS = `${TILE_CLASS} w-[160px]`;
function RemoveButton({ label, onRemove }: { label: string; onRemove: () => void }) {
  return (
    <Button
      type="button"
      variant="ghost"
      size="icon"
      data-t3-attachment-remove=""
      onMouseDown={(event) => event.preventDefault()}
      onClick={(event) => {
        event.currentTarget.blur();
        onRemove();
      }}
      className="group/attachment-remove absolute right-1 top-1 z-10 size-5 rounded-full hover:bg-transparent max-md:pointer-coarse:size-7"
      aria-label={label}
    >
      <span className="inline-flex size-5 items-center justify-center rounded-full bg-black/60 text-white transition-colors group-hover/attachment-remove:bg-black/80">
        <Icon name="X" className="size-3" />
      </span>
    </Button>
  );
}

interface AttachmentPreviewProps {
  attachments: readonly ComposerAttachment[];
  pendingUploads?: readonly PendingAttachmentUpload[];
  attachmentProjectId?: string;
  expandedImagePath: string | null;
  onExpandedImagePathChange: (path: string | null) => void;
  onRemoveAttachment?: (path: string) => void;
}

function isImageUpload(upload: PendingAttachmentUpload): boolean {
  return (
    upload.file.type.startsWith("image/") ||
    isVideoAttachment({ path: upload.file.name, mimeType: upload.file.type })
  );
}

function ImageUploadPreview({ file }: { file: File }) {
  const [previewUrl, setPreviewUrl] = useState<string>();
  useEffect(() => {
    const url = URL.createObjectURL(file);
    // The URL is created and revoked as one effect pair; creating it in render would leak it.
    // oxlint-disable-next-line react/set-state-in-effect
    setPreviewUrl(url);
    return () => URL.revokeObjectURL(url);
  }, [file]);

  return (
    <output aria-label={`Uploading ${file.name}`} className={IMAGE_TILE_CLASS}>
      <span className="block size-full">
        {previewUrl ? (
          isVideoAttachment({ path: file.name, mimeType: file.type }) ? (
            <VideoThumbnail src={previewUrl} className="opacity-50" />
          ) : (
            <img src={previewUrl} alt="" className="size-full object-cover opacity-50" />
          )
        ) : null}
      </span>
      <span className="absolute inset-x-0 bottom-0 flex items-center justify-center gap-1 bg-background/90 py-1 text-xs text-foreground">
        <Icon name="Loading" className="size-3 animate-spin motion-reduce:animate-none" />
        Uploading
      </span>
    </output>
  );
}

function ImageThumbnail({ src, alt }: { src: string; alt: string }) {
  const [isLoading, setIsLoading] = useState(true);
  const finish = () => setIsLoading(false);
  return (
    <>
      {isLoading ? <Skeleton className="absolute inset-0 rounded-none" /> : null}
      <img
        src={src}
        alt={alt}
        className="relative size-full object-cover"
        loading="lazy"
        decoding="async"
        onLoad={finish}
        onError={finish}
      />
    </>
  );
}

function FileAttachmentName({ name, open }: { name: string; open: (() => void) | null }) {
  if (!open) {
    return (
      <span className="truncate" title={name}>
        {name}
      </span>
    );
  }
  return (
    <Button
      type="button"
      variant="link"
      size="sm"
      onMouseDown={(event) => event.preventDefault()}
      onClick={open}
      className="block h-auto min-w-0 truncate p-0 text-[13px] font-normal text-foreground focus-visible:underline"
    >
      {name}
    </Button>
  );
}

function FileTile({
  name,
  children,
  footer,
  onOpen,
  onRemove,
}: {
  name: string;
  children?: ReactNode;
  footer: ReactNode;
  onOpen?: () => void;
  onRemove?: () => void;
}) {
  const actions: LongPressAction[] = [];
  if (onOpen) actions.push({ key: "open", label: "Open", icon: "ExternalLink", onSelect: onOpen });
  if (onRemove) {
    actions.push({
      key: "remove",
      label: "Remove",
      icon: "X",
      destructive: true,
      onSelect: onRemove,
    });
  }
  return (
    <LongPressHint label={name} actions={actions}>
      <div data-t3-attachment-file="" className={FILE_TILE_CLASS} title={name}>
        <span className="flex min-h-0 flex-1 items-center justify-center text-muted-foreground">
          <Icon name="File" className="size-6" />
        </span>
        <span className="flex h-9 min-w-0 shrink-0 items-center gap-1 bg-[color-mix(in_srgb,var(--foreground)_6%,transparent)] px-2 text-[13px] text-foreground">
          <Icon name="File" className="size-4 shrink-0" />
          {footer}
        </span>
        {children}
      </div>
    </LongPressHint>
  );
}

/** An attached file's tile, opened from its name or from its long-press drawer. */
function AttachedFileTile({
  attachment,
  onRemove,
}: {
  attachment: ComposerAttachment;
  onRemove?: () => void;
}) {
  const resolveMentionLink = useComposerRenderer().input.resolveMentionLink;
  const resolved = resolveMentionLink({
    kind: "attachment",
    path: attachment.path,
    label: attachment.name,
  });
  const open = resolved ? () => resolved() : null;
  return (
    <FileTile
      name={attachment.name}
      onOpen={open ?? undefined}
      onRemove={onRemove}
      footer={
        <span className="flex min-w-0 flex-1">
          <FileAttachmentName name={attachment.name} open={open} />
        </span>
      }
    >
      {onRemove ? <RemoveButton label={`Remove ${attachment.name}`} onRemove={onRemove} /> : null}
    </FileTile>
  );
}

function FileUploadPreview({ file }: { file: File }) {
  return (
    <output aria-label={`Uploading ${file.name}`} className="contents">
      <FileTile
        name={file.name}
        footer={
          <>
            <span className="min-w-0 flex-1 truncate" title={file.name}>
              {file.name}
            </span>
            <Icon
              name="Loading"
              className="size-3 shrink-0 animate-spin motion-reduce:animate-none"
            />
          </>
        }
      />
    </output>
  );
}

const CONTEXT_CHIP_LABEL_CLASS = "h-full gap-1 rounded-lg pl-2 pr-1 text-[13px] font-normal";

function ContextMentionChip({ group }: { group: ContextMentionGroup }) {
  const composer = useComposerHandle();
  const resolveMentionLink = useComposerRenderer().input.resolveMentionLink;
  const first = group.mentions[0]!;
  const open = resolveMentionLink({
    kind: "plugin",
    pluginId: first.pluginId,
    provider: first.provider,
    id: first.id,
    label: first.label,
    icon: first.icon,
  });
  const keys = new Set(group.mentions.map((mention) => `${mention.from}:${mention.to}`));
  const names = group.mentions.map((mention) => mention.label).join("\n");
  const remove = () =>
    composer.replace((current) =>
      withoutMentions(current, (mention) => keys.has(`${mention.from}:${mention.to}`)),
    );
  const actions: LongPressAction[] = [
    ...(open ? [{ key: "open", label: "Open", icon: "ExternalLink", onSelect: () => open() }] : []),
    { key: "remove", label: "Remove", icon: "X", destructive: true, onSelect: remove },
  ];
  const label = (
    <>
      <Icon name="MessageSquare" className="size-4 shrink-0 text-muted-foreground" />
      {group.label}
    </>
  );
  return (
    <span
      data-t3-context-chip=""
      className="relative inline-flex h-8 shrink-0 items-center rounded-[10px] border border-[color-mix(in_srgb,var(--foreground)_10%,transparent)] bg-background text-[13px] text-foreground"
    >
      <TooltipProvider delayDuration={300}>
        <TooltipHint label={names} actions={actions} tooltipClassName="whitespace-pre-line">
          {open ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onMouseDown={(event) => event.preventDefault()}
              onClick={open}
              className={CONTEXT_CHIP_LABEL_CLASS}
            >
              {label}
            </Button>
          ) : (
            <span className={cn("inline-flex items-center", CONTEXT_CHIP_LABEL_CLASS)}>
              {label}
            </span>
          )}
        </TooltipHint>
      </TooltipProvider>
      <Button
        type="button"
        variant="ghost"
        size="icon"
        onMouseDown={(event) => event.preventDefault()}
        onClick={remove}
        aria-label={`Remove ${group.label}`}
        className="mr-1 size-6 rounded-full text-muted-foreground"
      >
        <Icon name="X" className="size-3" />
      </Button>
    </span>
  );
}

/** One kind's tiles in pick order: an upload goes before the first later pick that finished ahead of it. */
function inPickOrder(
  attachments: readonly ComposerAttachment[],
  uploads: readonly PendingAttachmentUpload[],
  renderAttachment: (attachment: ComposerAttachment, index: number) => ReactElement,
  Upload: (props: { file: File }) => ReactElement,
): ReactElement[] {
  const tiles = attachments.map(renderAttachment);
  for (const upload of [...uploads].reverse()) {
    const index = attachments.findIndex((item) => upload.followingPaths?.includes(item.path));
    tiles.splice(
      index < 0 ? attachments.length : index,
      0,
      <Upload key={upload.id} file={upload.file} />,
    );
  }
  return tiles;
}

export function AttachmentPreview({
  attachments,
  pendingUploads = NO_PENDING_UPLOADS,
  attachmentProjectId,
  expandedImagePath,
  onExpandedImagePathChange,
  onRemoveAttachment,
}: AttachmentPreviewProps) {
  const renderer = useComposerRenderer();
  const contextGroups = groupContextMentions(useComposerHandle().draft.mentions);
  const imageAttachments = attachments.filter(
    (attachment) => isImageAttachment(attachment) || isVideoAttachment(attachment),
  );
  const nonImageAttachments = attachments.filter(
    (attachment) => !isImageAttachment(attachment) && !isVideoAttachment(attachment),
  );
  const imageUploads = pendingUploads.filter(isImageUpload);
  const fileUploads = pendingUploads.filter((upload) => !isImageUpload(upload));
  const attachmentImageItems = imageAttachments.map((attachment) => ({
    mediaType: isVideoAttachment(attachment) ? ("video" as const) : ("image" as const),
    alt: attachment.name,
    src: resolveAttachmentPreviewSrc(
      renderer,
      attachment.path,
      attachment.sourceProjectId ?? attachmentProjectId,
    ),
  }));
  const hasMultipleAttachmentImages = imageAttachments.length > 1;
  const expandedImageIndex = imageAttachments.findIndex((item) => item.path === expandedImagePath);
  const currentAttachmentImage = attachmentImageItems[expandedImageIndex];

  useEffect(() => {
    if (expandedImagePath !== null && expandedImageIndex < 0) onExpandedImagePathChange(null);
  }, [expandedImagePath, expandedImageIndex, onExpandedImagePathChange]);

  function stepImage(direction: "previous" | "next") {
    if (expandedImageIndex < 0 || !hasMultipleAttachmentImages) return;
    const index = wrappedIndex({
      currentIndex: expandedImageIndex,
      direction,
      itemCount: imageAttachments.length,
    });
    onExpandedImagePathChange(imageAttachments[index]!.path);
  }

  // The row stays mounted, empty and hidden, so other plugins can
  // place chips in its context slot (see composer.css).
  return (
    <>
      <div data-t3-attachments="" className="flex flex-wrap items-end gap-2 p-1">
        {inPickOrder(
          nonImageAttachments,
          fileUploads,
          (attachment) => (
            <AttachedFileTile
              key={attachment.path}
              attachment={attachment}
              onRemove={onRemoveAttachment ? () => onRemoveAttachment(attachment.path) : undefined}
            />
          ),
          FileUploadPreview,
        )}
        {inPickOrder(
          imageAttachments,
          imageUploads,
          (attachment, index) => (
            <div key={attachment.path} className={IMAGE_TILE_CLASS}>
              <button
                type="button"
                className="block size-full cursor-zoom-in"
                onClick={() => onExpandedImagePathChange(attachment.path)}
                aria-label={attachment.name}
              >
                {isVideoAttachment(attachment) ? (
                  <VideoThumbnail src={attachmentImageItems[index]!.src} />
                ) : (
                  <ImageThumbnail
                    key={attachmentImageItems[index]!.src}
                    src={attachmentImageItems[index]!.src}
                    alt={attachment.name}
                  />
                )}
              </button>
              {onRemoveAttachment ? (
                <RemoveButton
                  label={`Remove ${attachment.name}`}
                  onRemove={() => onRemoveAttachment(attachment.path)}
                />
              ) : null}
            </div>
          ),
          ImageUploadPreview,
        )}
        {contextGroups.map((group) => (
          <ContextMentionChip key={group.key} group={group} />
        ))}
        {/* Other plugins portal attachment-like chips here, such as Agentation's staged annotations. */}
        <span data-composer-context-slot="" className="contents" />
      </div>

      <ImageLightbox
        imageSrc={currentAttachmentImage?.src ?? null}
        imageAlt={currentAttachmentImage?.alt ?? "Attached image"}
        title="Attached media preview"
        mediaType={currentAttachmentImage?.mediaType}
        hasMultipleImages={hasMultipleAttachmentImages}
        onPrevious={() => stepImage("previous")}
        onNext={() => stepImage("next")}
        onClose={() => onExpandedImagePathChange(null)}
      />
    </>
  );
}
