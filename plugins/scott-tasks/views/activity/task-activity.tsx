import { useMemo, useRef, useState } from "react";
import { HugeiconsIcon } from "@hugeicons/react";
import ArrowUp02Icon from "@hugeicons/core-free-icons/ArrowUp02Icon";
import AttachmentIcon from "@hugeicons/core-free-icons/AttachmentIcon";
import File01Icon from "@hugeicons/core-free-icons/File01Icon";
import Notification02Icon from "@hugeicons/core-free-icons/Notification02Icon";
import NotificationOff02Icon from "@hugeicons/core-free-icons/NotificationOff02Icon";
import { CompactButton } from "@bb-plugins/ui/button";
import { Separator } from "@bb-plugins/ui/separator";
import { EmptyState } from "@bb-plugins/ui/empty-state";
import { FieldError } from "@bb-plugins/ui/field";
import { Toggle } from "@bb-plugins/ui/toggle";
import { Hint } from "../../components/hint.js";
import { cn } from "@/lib/utils";
import { TasksEditor } from "../../editor/deferred-tasks-editor.js";
import { experimental_saveFile, useBbNavigate } from "@get-bb/plugin-sdk/app";
import { useQuery } from "@tanstack/react-query";
import { useMentionItems, useTasksRpc } from "../../shell/data.js";
import { isPendingActivity, useActivityWithPending } from "../../shell/pending-activity.js";
import { commentsQuery } from "../../shell/query.js";
import { Lightbox } from "../detail/attachments.js";
import {
  AttachmentChip,
  settleStagedUploads,
  stageFiles,
  uploadStagedAttachments,
  useStagedAttachmentRetry,
  type StagedAttachment,
} from "../../components/staged-attachments.js";
import { attachmentDownloadUrl } from "../../shared/attachments.js";
import type { Attachment, Comment, DisplayComment } from "../../shared/contract.js";
import { errorMessage } from "../../shared/errors.js";
import { formatFileSize, formatRelativeTime, splitSystemBody, useNowTick } from "./time.js";
import { CommentAuthor } from "./comment-author.js";
import { CommentProviderAvatar } from "./provider-logo.js";

function useActivityFeed(taskId: string) {
  return useQuery(commentsQuery(taskId));
}

type AgentNotificationTarget =
  | { kind: "ready"; title: string }
  | { kind: "none" }
  | { kind: "unavailable" };

export function agentNotificationTarget(
  comments: readonly DisplayComment[],
): AgentNotificationTarget {
  for (let index = comments.length - 1; index >= 0; index -= 1) {
    const source = comments[index]?.source;
    if (source?.kind !== "agent") continue;
    return source.threadTitle === null
      ? { kind: "unavailable" }
      : { kind: "ready", title: source.threadTitle };
  }
  return { kind: "none" };
}

function UserAvatar({ name }: { name: string }) {
  const initial = (name.trim()[0] ?? "S").toUpperCase();
  return (
    <span
      aria-hidden
      className="z-[1] flex size-5 shrink-0 items-center justify-center rounded-full bg-surface-recessed-solid text-2xs font-medium text-muted-foreground outline outline-2 outline-background"
    >
      {initial}
    </span>
  );
}

function FileAttachmentCard({ attachment }: { attachment: Attachment }) {
  return (
    <a
      href={attachmentDownloadUrl(attachment.id)}
      download={attachment.fileName}
      onClick={(event) => {
        event.preventDefault();
        void experimental_saveFile({
          url: attachmentDownloadUrl(attachment.id),
          fileName: attachment.fileName,
        });
      }}
      title={`${attachment.fileName} · ${formatFileSize(attachment.sizeBytes)}`}
      className="inline-flex min-w-0 max-w-60 items-center gap-2 rounded-md border border-border bg-card min-h-11 px-3 py-1 text-xs shadow-2xs hover:border-input hover:bg-state-hover focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
    >
      <span className="flex size-6 shrink-0 items-center justify-center rounded-sm bg-secondary text-muted-foreground">
        <HugeiconsIcon icon={File01Icon} className="size-3.5" />
      </span>
      <span className="min-w-0">
        <span className="block truncate">{attachment.fileName}</span>
        <small className="block text-2xs text-muted-foreground">
          {formatFileSize(attachment.sizeBytes)}
        </small>
      </span>
    </a>
  );
}

function ImageAttachmentFigure({
  attachment,
  onOpenImage,
}: {
  attachment: Attachment;
  onOpenImage: (attachment: Attachment) => void;
}) {
  return (
    <figure className="relative m-0 flex min-w-0 max-w-full flex-col">
      <button
        type="button"
        aria-label={`View ${attachment.fileName}`}
        title={attachment.fileName}
        className="block max-w-53 rounded-md focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring @2xl:max-w-71"
        onClick={() => onOpenImage(attachment)}
      >
        <img
          src={attachmentDownloadUrl(attachment.id)}
          alt={attachment.fileName}
          className="h-24 w-auto min-w-15 max-w-full cursor-zoom-in rounded-md border border-border bg-muted object-cover hover:border-input @2xl:h-32 @2xl:min-w-20"
        />
      </button>
      <figcaption
        title={attachment.fileName}
        className="mt-1 w-0 min-w-full truncate px-1 text-center text-2xs text-muted-foreground"
      >
        {attachment.fileName}
      </figcaption>
    </figure>
  );
}

export function AttachmentTracks({
  attachments,
  onOpenImage,
}: {
  attachments: Attachment[];
  onOpenImage: (attachment: Attachment) => void;
}) {
  const files = attachments.filter((attachment) => !attachment.isImage);
  const images = attachments.filter((attachment) => attachment.isImage);
  return (
    <div className="mt-2">
      {files.length > 0 ? (
        <div className="flex flex-wrap items-start gap-2">
          {files.map((attachment) => (
            <FileAttachmentCard key={attachment.id} attachment={attachment} />
          ))}
        </div>
      ) : null}
      {images.length > 0 ? (
        <div
          className={cn("flex flex-wrap items-start gap-x-3 gap-y-2", files.length > 0 && "mt-2")}
        >
          {images.map((attachment) => (
            <ImageAttachmentFigure
              key={attachment.id}
              attachment={attachment}
              onOpenImage={onOpenImage}
            />
          ))}
        </div>
      ) : null}
    </div>
  );
}

/** Each segment with its offset in the body, a stable key for segments that can repeat. */
function withOffsets<T extends { text: string }>(segments: readonly T[]) {
  let at = 0;
  return segments.map((segment) => {
    const entry = { segment, at };
    at += segment.text.length;
    return entry;
  });
}

function SystemEvent({ comment, nowMs }: { comment: Comment; nowMs: number }) {
  return (
    <div
      data-activity-line=""
      data-pending-activity={isPendingActivity(comment.id) || undefined}
      className="relative z-[1] my-2 flex items-center gap-2 text-xs text-muted-foreground"
    >
      <span
        aria-hidden
        className="mx-1.5 size-2 shrink-0 rounded-full border border-border bg-background"
      />
      <span className="min-w-0 truncate">
        {withOffsets(splitSystemBody(comment.body, comment.authorName)).map(({ segment, at }) =>
          segment.bold ? (
            <span key={at} className="font-medium text-foreground/80">
              {segment.text}
            </span>
          ) : (
            <span key={at}>{segment.text}</span>
          ),
        )}
        <span className="text-muted-foreground">
          {" · "}
          {formatRelativeTime(comment.createdAt, nowMs)}
        </span>
      </span>
    </div>
  );
}

function CommentCard({ comment, nowMs }: { comment: DisplayComment; nowMs: number }) {
  const { attachments, source } = comment;
  const navigate = useBbNavigate();
  const [lightbox, setLightbox] = useState<Attachment | null>(null);
  return (
    <div className="relative mb-4 flex gap-3">
      {source.kind === "agent" ? (
        <CommentProviderAvatar provider={source.provider} />
      ) : (
        <UserAvatar name={comment.authorName} />
      )}
      <div className="min-w-0 flex-1">
        <div className="mb-1 flex items-baseline gap-1 text-xs">
          <CommentAuthor comment={comment} onOpenThread={navigate.toThread} />
          <time className="text-2xs text-muted-foreground">
            {formatRelativeTime(comment.createdAt, nowMs)}
          </time>
        </div>
        <TasksEditor
          value={comment.body}
          onChange={() => {}}
          readOnly
          variant="comment"
          onOpenThread={(threadId) => navigate.toThread(threadId)}
        />
        {attachments.length > 0 ? (
          <AttachmentTracks attachments={attachments} onOpenImage={setLightbox} />
        ) : null}
        {lightbox ? <Lightbox attachment={lightbox} onClose={() => setLightbox(null)} /> : null}
        {source.kind === "user" && comment.notifiedCount > 0 ? (
          <div className="mt-1 flex items-center gap-1 text-2xs font-medium text-success">
            <HugeiconsIcon icon={Notification02Icon} className="size-2.5" />
            notified the last responding agent
          </div>
        ) : null}
      </div>
    </div>
  );
}

interface ComposerProps {
  taskId: string;
  notificationTarget: AgentNotificationTarget;
}

export function CommentComposer({ taskId, notificationTarget }: ComposerProps) {
  const rpc = useTasksRpc();
  const navigate = useBbNavigate();
  const mentionItems = useMentionItems();
  const [body, setBody] = useState("");
  const [notify, setNotify] = useState(true);
  const [pendingFiles, setPendingFiles] = useState<StagedAttachment[]>([]);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const sendingRef = useRef(false);

  const staged = pendingFiles.filter((entry) => entry.status === "staged");
  const canSend = !sending && (body.trim().length > 0 || staged.length > 0);

  const removeFile = (id: number) =>
    setPendingFiles((files) => files.filter((entry) => entry.id !== id));

  const retryUpload = useStagedAttachmentRetry(setPendingFiles, () => setError(null));

  const send = async () => {
    if (!canSend || sendingRef.current) return;
    sendingRef.current = true;
    setSending(true);
    setError(null);
    const text = body.trim();
    try {
      const comment: Comment = (
        await rpc.call("createComment", {
          taskId,
          body: text,
          notify: notify && notificationTarget.kind === "ready",
          allowEmptyBody: text.length === 0,
        })
      ).comment;
      setBody("");
      const failed = await uploadStagedAttachments(staged, {
        kind: "comment",
        commentId: comment.id,
      });
      setPendingFiles((files) => settleStagedUploads(files, staged, failed));
      if (failed.length > 0) {
        setError(
          `The comment posted, but ${failed.length} attachment${failed.length > 1 ? "s" : ""} failed to upload — retry below.`,
        );
      }
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      sendingRef.current = false;
      setSending(false);
    }
  };

  return (
    <div className="rounded-md border border-border-hairline bg-card px-3 pb-2 pt-3 transition-colors focus-within:border-input focus-within:ring-1 focus-within:ring-ring">
      {/* A long draft scrolls here, capped at 40% of the panel the page scrolls in (or of the
          viewport outside one), so the pinned composer never covers the task and Send stays
          below it. A short draft is its own height, as before. */}
      <div
        data-comment-composer-body=""
        className="max-h-[calc(var(--tasks-panel-height,100dvh)*0.4)] overflow-y-auto overscroll-contain"
      >
        <TasksEditor
          value={body}
          onChange={setBody}
          variant="comment"
          placeholder="Leave a comment… @-mention tasks and threads to link them"
          ariaLabel="Comment"
          className="min-h-11"
          mentionItems={mentionItems}
          onOpenThread={(threadId) => navigate.toThread(threadId)}
          onSubmit={() => void send()}
        />
        {pendingFiles.length > 0 ? (
          <div className="mt-2 flex flex-wrap gap-2">
            {pendingFiles.map((entry) => (
              <AttachmentChip
                key={entry.id}
                entry={entry}
                onRemove={() => removeFile(entry.id)}
                onRetry={retryUpload}
              />
            ))}
          </div>
        ) : null}
        <FieldError role="none" className="mt-2">
          {error}
        </FieldError>
      </div>
      <div className="mt-2 flex items-center gap-2">
        <AgentNotificationControl
          target={notificationTarget}
          checked={notify}
          onCheckedChange={setNotify}
        />
        <input
          ref={fileInputRef}
          type="file"
          multiple
          className="hidden"
          onChange={(event) => {
            const files = [...(event.target.files ?? [])];
            if (files.length > 0) setPendingFiles((current) => [...current, ...stageFiles(files)]);
            event.target.value = "";
          }}
        />
        <CompactButton
          type="button"
          size="icon-sm"
          variant="ghost"
          tone="muted"
          aria-label="Attach file"
          className="shrink-0 max-md:pointer-coarse:size-11"
          onClick={() => fileInputRef.current?.click()}
        >
          <HugeiconsIcon icon={AttachmentIcon} className="size-3.5" />
        </CompactButton>
        <CompactButton
          type="button"
          size="icon-sm"
          aria-label="Comment"
          disabled={!canSend}
          className="shrink-0 max-md:pointer-coarse:size-11"
          onClick={() => void send()}
        >
          <HugeiconsIcon icon={ArrowUp02Icon} className="size-3.5" />
        </CompactButton>
      </div>
    </div>
  );
}

export function AgentNotificationControl({
  target,
  checked,
  onCheckedChange,
}: {
  target: AgentNotificationTarget;
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
}) {
  const enabled = target.kind === "ready";
  const on = enabled && checked;
  const label =
    target.kind === "ready"
      ? `Notify ${target.title}`
      : target.kind === "none"
        ? "No prior agent reply to notify"
        : "Latest responding agent can’t be notified";
  return (
    <Hint label={label}>
      <span className="mr-auto flex shrink-0">
        <Toggle
          size="sm"
          pressed={on}
          aria-disabled={!enabled}
          aria-label={label}
          onPressedChange={(pressed) => {
            if (enabled) onCheckedChange(pressed);
          }}
          className={cn(
            "size-7 min-w-0 p-0 max-md:pointer-coarse:size-11",
            !enabled &&
              "cursor-not-allowed opacity-60 hover:bg-transparent hover:text-muted-foreground",
          )}
        >
          <HugeiconsIcon
            icon={on ? Notification02Icon : NotificationOff02Icon}
            className="size-3.5"
          />
        </Toggle>
      </span>
    </Hint>
  );
}

interface TaskActivityProps {
  taskId: string;
}

/** The task's activity feed with the lines of its edits still on their way. */
function useTaskActivity(taskId: string) {
  const feed = useActivityFeed(taskId);
  const loaded = useMemo(() => feed.data ?? [], [feed.data]);
  const comments = useActivityWithPending(taskId, loaded);
  return { feed, comments };
}

export function TaskActivity({ taskId }: TaskActivityProps) {
  const { feed, comments } = useTaskActivity(taskId);
  const nowMs = useNowTick();

  // Nothing is drawn below the feed (the composer is the page's own row, see
  // `TaskCommentComposer`), so the feed grows as it loads and holds no place for itself.
  return (
    <section aria-label="Activity" data-task-activity="">
      <Separator className="mt-6" />
      <h2 className="pb-3 pt-4 text-sm font-semibold">Activity</h2>
      <div
        className={cn(
          "relative",
          comments.length > 0 &&
            "before:absolute before:bottom-2 before:left-2.5 before:top-2 before:w-px before:bg-border-hairline",
        )}
      >
        {feed.error ? (
          <div className="text-xs text-destructive">{errorMessage(feed.error)}</div>
        ) : null}
        {comments.length === 0 && !feed.error && !feed.isLoading ? (
          <EmptyState message="No activity yet." />
        ) : null}
        {comments.map((comment) =>
          comment.source.kind === "system" ? (
            <SystemEvent key={comment.id} comment={comment} nowMs={nowMs} />
          ) : (
            <CommentCard key={comment.id} comment={comment} nowMs={nowMs} />
          ),
        )}
      </div>
    </section>
  );
}

/**
 * The task's comment composer, which the detail page draws in its own row pinned to the bottom,
 * apart from the feed, so the feed loading or growing never moves it.
 */
export function TaskCommentComposer({ taskId }: TaskActivityProps) {
  const { comments } = useTaskActivity(taskId);
  const notificationTarget = useMemo(() => agentNotificationTarget(comments), [comments]);
  return <CommentComposer taskId={taskId} notificationTarget={notificationTarget} />;
}
