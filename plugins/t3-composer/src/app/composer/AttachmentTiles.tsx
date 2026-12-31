import { VideoThumbnail } from "@bb-plugins/ui/video-thumbnail";
import { useEffect, useState, type ReactElement, type ReactNode } from "react";
import {
  experimental_ImageLightbox as ImageLightbox,
  experimental_useComposerRenderer as useComposerRenderer,
  type ComposerAttachment,
  type ExperimentalComposerPendingUpload as PendingAttachmentUpload,
  type ExperimentalComposerRendererApi,
} from "@get-bb/plugin-sdk/app";
import { isVideoAttachment, wrappedIndex } from "../../core/attachments";
import { FILE_TILE_CLASS, IMAGE_TILE_CLASS } from "./attachment-tile";
import { useComposerHandle } from "./composer-handle";
import { LongPressHint, TooltipHint, type LongPressAction } from "./LongPressHint";
import { withoutMentions, type ContextMentionGroup } from "../../core/context-mentions";
import { Button } from "@bb-plugins/ui/button";
import { Icon } from "@bb-plugins/ui/icon";
import { Skeleton } from "@bb-plugins/ui/skeleton";
import { Spinner } from "@bb-plugins/ui/spinner";
import { TooltipProvider } from "@bb-plugins/ui/tooltip";
import { cn } from "@bb-plugins/ui/utils";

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
        <Spinner className="size-3" />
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
        <span className="flex h-9 min-w-0 shrink-0 items-center gap-1 bg-foreground/6 px-2 text-[13px] text-foreground">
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
            <Spinner className="size-3" />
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
      className="relative inline-flex h-8 shrink-0 items-center border border-foreground/10 bg-background text-[13px] text-foreground"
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

/** A picture as bb serves it. */
function pictureOf(
  renderer: ExperimentalComposerRendererApi,
  attachment: ComposerAttachment,
  attachmentProjectId: string | undefined,
) {
  return {
    mediaType: isVideoAttachment(attachment) ? ("video" as const) : ("image" as const),
    alt: attachment.name,
    src: renderer.attachmentSrc(attachment.path, attachment.sourceProjectId ?? attachmentProjectId),
  };
}

export function AttachmentTiles({
  pictures,
  files,
  pictureUploads,
  fileUploads,
  contextGroups,
  attachmentProjectId,
  onExpand,
  onRemove,
}: {
  pictures: readonly ComposerAttachment[];
  files: readonly ComposerAttachment[];
  pictureUploads: readonly PendingAttachmentUpload[];
  fileUploads: readonly PendingAttachmentUpload[];
  contextGroups: readonly ContextMentionGroup[];
  attachmentProjectId: string | undefined;
  onExpand: (path: string) => void;
  onRemove: ((path: string) => void) | undefined;
}) {
  const renderer = useComposerRenderer();
  return (
    <>
      {inPickOrder(
        files,
        fileUploads,
        (attachment) => (
          <AttachedFileTile
            key={attachment.path}
            attachment={attachment}
            onRemove={onRemove ? () => onRemove(attachment.path) : undefined}
          />
        ),
        FileUploadPreview,
      )}
      {inPickOrder(
        pictures,
        pictureUploads,
        (attachment) => {
          const { mediaType, src } = pictureOf(renderer, attachment, attachmentProjectId);
          return (
            <div key={attachment.path} className={IMAGE_TILE_CLASS}>
              <button
                type="button"
                className="block size-full cursor-zoom-in"
                onClick={() => onExpand(attachment.path)}
                aria-label={attachment.name}
              >
                {mediaType === "video" ? (
                  <VideoThumbnail src={src} />
                ) : (
                  <ImageThumbnail key={src} src={src} alt={attachment.name} />
                )}
              </button>
              {onRemove ? (
                <RemoveButton
                  label={`Remove ${attachment.name}`}
                  onRemove={() => onRemove(attachment.path)}
                />
              ) : null}
            </div>
          );
        },
        ImageUploadPreview,
      )}
      {contextGroups.map((group) => (
        <ContextMentionChip key={group.key} group={group} />
      ))}
    </>
  );
}

/** The picture opened from its tile, full screen. */
export function AttachmentLightbox({
  pictures,
  attachmentProjectId,
  expandedPath,
  onExpand,
}: {
  pictures: readonly ComposerAttachment[];
  attachmentProjectId: string | undefined;
  expandedPath: string | null;
  onExpand: (path: string | null) => void;
}) {
  const renderer = useComposerRenderer();
  const index = pictures.findIndex((item) => item.path === expandedPath);
  const expanded = pictures[index] && pictureOf(renderer, pictures[index], attachmentProjectId);
  const hasMultiple = pictures.length > 1;

  useEffect(() => {
    if (expandedPath !== null && index < 0) onExpand(null);
  }, [expandedPath, index, onExpand]);

  function step(direction: "previous" | "next") {
    if (index < 0 || !hasMultiple) return;
    const next = wrappedIndex({ currentIndex: index, direction, itemCount: pictures.length });
    onExpand(pictures[next]!.path);
  }

  return (
    <ImageLightbox
      imageSrc={expanded?.src ?? null}
      imageAlt={expanded?.alt ?? "Attached image"}
      title="Attached media preview"
      mediaType={expanded?.mediaType}
      hasMultipleImages={hasMultiple}
      onPrevious={() => step("previous")}
      onNext={() => step("next")}
      onClose={() => onExpand(null)}
    />
  );
}
