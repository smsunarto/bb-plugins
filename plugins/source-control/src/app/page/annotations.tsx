/**
 * What the diff shows under a line (boards A and A3): each finding or
 * comment with the checkbox the rail and the thread tab share, its replies,
 * the reader's pending drafts with Edit and Delete, and the composer that
 * writes one. Text being typed lives in its composer alone, so a keystroke
 * redraws that composer and nothing else.
 */
import { ThreadTitle } from "@get-bb/plugin-sdk/app";
import { memo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import type { ChangeKey } from "../../core/ids.ts";
import { isReaderReply, type Anchor, type Draft, type ItemReply } from "../../core/items.ts";
import { Button } from "@bb-plugins/ui/button";
import { Textarea } from "@bb-plugins/ui/textarea";
import { useEscapeLayer } from "../escape.ts";
import { cx } from "../format.ts";
import { Hint, REVIEW_TARGET, TEXT_LINK } from "../ui.tsx";
import { newDraftId, type ReviewActions } from "../review-data.ts";
import { BotIcon, useAskAgent } from "./ask-panel.tsx";
import { useRevealComposer } from "./review-bar.tsx";
import { useIsFocused } from "./review-focus.ts";
import {
  closeComposer as closeStoredComposer,
  editComposerKey,
  getComposerDraft,
  openEditComposer,
  openReplyComposer,
  replyComposerKey,
  setComposerText,
  useIsComposerOpen,
} from "./composer-drafts.ts";
import { draftAnchorId, itemAuthor, type Entry, type ItemEntry } from "../review-model.ts";
import {
  BotMark,
  Checkbox,
  FixingMark,
  Me,
  GitHubAvatar,
  PriorityChip,
  StatePill,
  YouMark,
} from "../review-ui.tsx";
import { PrMarkdown } from "../pr-markdown.tsx";
import { FieldError } from "@bb-plugins/ui/field";

/** A new comment being written on a line. */
export type ComposerEntry = {
  kind: "composer";
  id: string;
  composerKey: string;
  draftId: string;
  anchor: Anchor;
};
export type LineEntry = Entry | ComposerEntry;

/** What every annotation of one file shares; one object for the file's life. */
export type AnnotationContext = {
  changeKey: ChangeKey | null;
  actions: ReviewActions;
  closeComposer(composerKey: string, keepDraft?: boolean): void;
};

/** Only for tests: told each time a line's annotations draw. */
export const annotationProbe: { onRender: ((key: string) => void) | null } = { onRender: null };

function blockClass(inset: boolean): string {
  // Under a diff line, the block starts at the code column; above the diff, it lines up with it.
  return cx(
    "flex min-w-0 flex-col gap-2 border-y border-solid border-border-hairline bg-sidebar py-3 pe-4 text-start whitespace-normal",
    "aria-[current=true]:border-primary/50 aria-[current=true]:bg-primary/10",
    inset ? "ps-4" : "ps-15",
  );
}

// ── Composer ───────────────────────────────────────────────────────────

function CommentHeader({ anchor }: { anchor: Anchor }) {
  return (
    <div className="flex items-center gap-2">
      <Me />
      {anchor.line ? (
        <span className="min-w-0 truncate text-xs text-muted-foreground" title={anchor.path}>
          {anchor.side === "LEFT" ? "Old line" : "Line"} {anchor.line}
        </span>
      ) : null}
      <span className="ms-auto hidden text-[11px] whitespace-nowrap text-muted-foreground pointer-fine:inline">
        {/Mac|iPhone|iPad/.test(navigator.platform) ? "⌘ Enter" : "Ctrl + Enter"}
      </span>
    </div>
  );
}

function Composer({
  changeKey,
  composerKey,
  actions,
  draftId,
  anchor,
  replyTo,
  initial,
  submitLabel,
  primary,
  onDone,
}: {
  changeKey: ChangeKey | null;
  composerKey: string;
  actions: ReviewActions;
  draftId: string;
  anchor: Anchor;
  replyTo: string | null;
  initial: string;
  submitLabel: string;
  /** A new comment's button is filled; a reply's is outlined. */
  primary: boolean;
  onDone: (keepDraft?: boolean) => void;
}) {
  // A new comment can be asked of the agent instead (a guess: A2 and A3 draw no line entry).
  const askAgent = useAskAgent();
  const canAsk = askAgent !== null && replyTo === null && initial === "";
  const [text, setText] = useState(() => getComposerDraft(changeKey, composerKey)?.text ?? initial);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const body = text.trim();
  const dirty = body.length > 0 && text !== initial;
  // Escape inside the composer closes it while preserving dirty text in the draft buffer.
  const root = useRef<HTMLDivElement>(null);
  useEscapeLayer(root, () => onDone(dirty));
  useRevealComposer(root);
  const submit = () => {
    if (!body || saving) return;
    setSaving(true);
    setError(null);
    actions.saveDraft({ id: draftId, anchor, body, replyTo }).then(
      () => onDone(false),
      (reason: unknown) => {
        setSaving(false);
        setError(reason instanceof Error ? reason.message : "Couldn't save the comment.");
      },
    );
  };
  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (
      event.key === "Enter" &&
      (event.metaKey || event.ctrlKey) &&
      !event.nativeEvent.isComposing
    ) {
      event.preventDefault();
      submit();
    }
  };
  return (
    <div
      ref={root}
      className="@container/editor flex min-w-0 flex-col gap-2"
      data-testid="sc-composer"
    >
      <CommentHeader anchor={anchor} />
      <Textarea
        // oxlint-disable-next-line jsx-a11y/no-autofocus -- opened by the reader's own click
        autoFocus
        value={text}
        aria-label={replyTo ? "Reply" : "Comment"}
        aria-keyshortcuts="Control+Enter Meta+Enter"
        placeholder={replyTo ? "Reply…" : "Leave a comment…"}
        onChange={(event) => {
          const next = event.target.value;
          setText(next);
          setComposerText(changeKey, composerKey, next);
        }}
        onKeyDown={onKeyDown}
        className={cx(
          "w-full min-w-0 resize-y font-sans text-[13px] leading-5",
          replyTo ? "min-h-10" : "min-h-14",
        )}
      />
      <div className="flex min-w-0 flex-wrap items-center justify-end gap-2 max-md:pointer-coarse:gap-x-2">
        {error ? <FieldError className="min-w-0 flex-1">{error}</FieldError> : null}
        {canAsk ? (
          <Button
            variant="link"
            size="sm"
            data-testid="sc-ask-line"
            aria-label="Ask agent"
            className={cx(
              TEXT_LINK,
              "relative me-auto flex items-center gap-1 px-2",
              REVIEW_TARGET,
            )}
            disabled={!body || saving}
            onClick={(event) => {
              askAgent({
                trigger: event.currentTarget,
                line: {
                  path: anchor.path,
                  line: anchor.line,
                  old: anchor.side === "LEFT",
                  text: body,
                },
              });
              onDone(false);
            }}
          >
            <span className="hidden @max-[280px]/editor:inline-flex">
              <BotIcon />
            </span>
            <span className="@max-[280px]/editor:hidden">Ask agent</span>
          </Button>
        ) : null}
        <Button
          variant="link"
          size="sm"
          className={cx(TEXT_LINK, "relative px-2", REVIEW_TARGET)}
          onClick={() => onDone(false)}
        >
          Cancel
        </Button>
        <Button
          size="xs"
          variant={primary ? "default" : "outline"}
          disabled={!body || saving}
          onClick={submit}
          className={cx(REVIEW_TARGET, !primary && "border-border")}
        >
          {saving ? "Saving…" : submitLabel}
        </Button>
      </div>
    </div>
  );
}

// ── Drafts ─────────────────────────────────────────────────────────────

/** A pending draft: "You · Pending", Edit and Delete, then its text, or its composer while edited. */
const DraftBody = memo(function DraftBody({
  draft,
  changeKey,
  actions,
}: {
  draft: Draft;
  changeKey: ChangeKey | null;
  actions: ReviewActions;
}) {
  const composerKey = editComposerKey(draft.id);
  const storedOpen = useIsComposerOpen(changeKey, composerKey);
  const [localEditing, setLocalEditing] = useState(false);
  const editing = changeKey ? storedOpen : localEditing;
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const startEdit = () => {
    if (changeKey) openEditComposer(changeKey, draft.id, draft.anchor.path, draft.body);
    else setLocalEditing(true);
  };
  const endEdit = (keepDraft = false) => {
    if (changeKey) closeStoredComposer(changeKey, composerKey, { keepDraft });
    else setLocalEditing(false);
  };
  if (editing)
    return (
      <Composer
        changeKey={changeKey}
        composerKey={composerKey}
        actions={actions}
        draftId={draft.id}
        anchor={draft.anchor}
        replyTo={draft.replyTo}
        initial={draft.body}
        submitLabel="Save"
        primary={draft.replyTo === null}
        onDone={endEdit}
      />
    );
  const onDelete = () => {
    setDeleting(true);
    setError(null);
    actions.deleteDraft(draft.id).then(
      () => closeStoredComposer(changeKey, composerKey, { keepDraft: false }),
      (reason: unknown) => {
        setDeleting(false);
        setError(reason instanceof Error ? reason.message : "Couldn't delete the comment.");
      },
    );
  };
  return (
    <div className="flex min-w-0 flex-col gap-2" data-testid="sc-draft" data-draft={draft.id}>
      <div className="flex min-w-0 flex-wrap items-center gap-2 max-md:pointer-coarse:gap-x-2">
        <Me />
        {draft.state === "outdated" ? (
          <StatePill tone="quiet">Outdated</StatePill>
        ) : (
          <StatePill tone="warning">Pending</StatePill>
        )}
        <span className="min-w-0 flex-1" />
        <Button
          variant="link"
          size="sm"
          className={cx(TEXT_LINK, "relative", REVIEW_TARGET)}
          onClick={startEdit}
        >
          Edit
        </Button>
        <Button
          variant="link"
          size="sm"
          className={cx(TEXT_LINK, "relative", REVIEW_TARGET)}
          disabled={deleting}
          onClick={onDelete}
        >
          {deleting ? "Deleting…" : "Delete"}
        </Button>
      </div>
      <p className="m-0 min-w-0 text-[13px] leading-5 whitespace-pre-wrap text-foreground [overflow-wrap:anywhere]">
        {draft.body}
      </p>
      {error ? <FieldError>{error}</FieldError> : null}
    </div>
  );
});

// ── Items ──────────────────────────────────────────────────────────────

/** A later comment in an item's thread: a person's, or an agent thread's answer named by its title. */
function Reply({ reply }: { reply: ItemReply }) {
  const { author, body, threadId } = reply;
  return (
    <div
      className="flex min-w-0 flex-col gap-1"
      data-testid="sc-reply-row"
      data-agent={threadId ? "" : undefined}
    >
      <div className="flex min-w-0 items-center gap-2">
        {isReaderReply(reply) ? (
          <Me />
        ) : (
          <>
            {threadId ? <BotMark /> : <GitHubAvatar login={author} className="size-3.5" />}
            <span
              title={author}
              className="min-w-0 truncate text-xs leading-4 font-semibold text-foreground"
            >
              {author}
            </span>
          </>
        )}
        {threadId ? (
          <span className="min-w-0 truncate text-xs leading-4 text-(--tertiary-foreground)">
            <ThreadTitle threadId={threadId} />
          </span>
        ) : null}
      </div>
      <PrMarkdown
        content={body}
        className="min-w-0 text-[13px] leading-5 text-foreground [overflow-wrap:anywhere]"
      />
    </div>
  );
}

function ItemMark({ item }: { item: ItemEntry["item"] }) {
  if (item.priority !== null) return <PriorityChip priority={item.priority} />;
  const { origin } = item;
  if (origin.kind === "forge" && !origin.bot)
    return <GitHubAvatar login={origin.author} className="size-3.5" />;
  if (origin.kind === "reader")
    return origin.author ? (
      <GitHubAvatar login={origin.author} className="size-3.5" />
    ) : (
      <YouMark />
    );
  return <BotMark />;
}

/** "Ask agent to fix", or "Agent working" once a batch took it. */
function FixToggle({ entry, actions }: { entry: ItemEntry; actions: ReviewActions }) {
  const { item, checked } = entry;
  if (entry.fixing)
    return (
      <span
        className="flex h-6 shrink-0 items-center gap-2 px-2"
        data-testid="sc-annotation-fixing"
      >
        <FixingMark />
        <span className="text-xs leading-4 font-medium whitespace-pre text-warning">
          Agent working
        </span>
      </span>
    );
  return (
    <Checkbox
      checked={checked}
      label="Ask agent to fix"
      testId="sc-annotation-check"
      onChange={(next) => actions.setSelected([item.id], next)}
      className={cx(
        "h-6 gap-2 rounded-md px-2",
        checked ? "bg-primary/12" : "hover:bg-surface-raised",
      )}
    >
      <span className="text-xs leading-4 font-medium whitespace-pre text-foreground">
        Ask agent to fix
      </span>
    </Checkbox>
  );
}

/**
 * Reply for a thread that takes one (a GitHub thread, or the reader's own
 * comment the agent answered); Dismiss for what bb keeps (a finding, or the
 * reader's comment once settled).
 */
function ItemAction({
  item,
  actions,
  replying,
  onReply,
}: {
  item: ItemEntry["item"];
  actions: ReviewActions;
  replying: boolean;
  onReply: () => void;
}) {
  const [dismissing, setDismissing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const reply =
    item.origin.kind === "bb" ? null : (
      <Button
        variant="link"
        size="sm"
        className={cx(TEXT_LINK, "relative", REVIEW_TARGET)}
        data-testid="sc-reply"
        disabled={replying}
        onClick={onReply}
      >
        Reply
      </Button>
    );
  if (item.origin.kind === "forge") return reply;
  const onDismiss = async () => {
    setDismissing(true);
    setError(null);
    try {
      await actions.dismissItem(item.id);
    } catch (reason) {
      setDismissing(false);
      setError(reason instanceof Error ? reason.message : "Couldn't dismiss it.");
    }
  };
  return (
    <>
      {reply}
      <Button
        variant="link"
        size="sm"
        className={cx(TEXT_LINK, "relative", REVIEW_TARGET)}
        data-testid="sc-dismiss"
        disabled={dismissing}
        onClick={() => void onDismiss()}
      >
        {dismissing ? "Dismissing…" : "Dismiss"}
      </Button>
      {error ? <FieldError className="basis-full">{error}</FieldError> : null}
    </>
  );
}

const ItemBlock = memo(function ItemBlock({
  entry,
  inset,
  context,
}: {
  entry: ItemEntry;
  inset: boolean;
  context: AnnotationContext;
}) {
  const { item } = entry;
  const focused = useIsFocused(item.id);
  const composerKey = replyComposerKey(item.id);
  const storedReplyOpen = useIsComposerOpen(context.changeKey, composerKey);
  const [localReplyId, setLocalReplyId] = useState<string | null>(null);
  const replying = context.changeKey ? storedReplyOpen : localReplyId !== null;
  const replyDraftId = context.changeKey
    ? (getComposerDraft(context.changeKey, composerKey)?.draftId ?? newDraftId())
    : (localReplyId ?? "");
  const startReply = () => {
    if (context.changeKey) openReplyComposer(context.changeKey, item.id, item.anchor.path);
    else setLocalReplyId(newDraftId());
  };
  const endReply = (keepDraft = false) => {
    if (context.changeKey) closeStoredComposer(context.changeKey, composerKey, { keepDraft });
    else setLocalReplyId(null);
  };
  const thread = item.replies.length > 0 || entry.replies.length > 0 || replying;
  return (
    <div
      className={blockClass(inset)}
      data-sc-anchor={item.id}
      aria-current={focused || undefined}
      data-testid="sc-annotation"
      data-item={item.id}
    >
      <div className="flex min-w-0 flex-wrap items-center gap-2 max-md:pointer-coarse:gap-x-2">
        <div className="flex min-w-0 items-center gap-2">
          <ItemMark item={item} />
          <span
            title={item.title ?? itemAuthor(item)}
            className="min-w-0 truncate text-[13px] leading-5 font-semibold text-foreground"
          >
            {item.title ?? itemAuthor(item)}
          </span>
        </div>
        {entry.label ? (
          <span
            title={entry.label}
            className="min-w-0 truncate text-xs leading-4 text-muted-foreground"
          >
            {entry.label}
          </span>
        ) : null}
        {entry.outdated ? <StatePill tone="quiet">Outdated</StatePill> : null}
        {item.state === "resolved" ? <StatePill tone="quiet">Resolved</StatePill> : null}
        <span className="min-w-0 flex-1" />
        <FixToggle entry={entry} actions={context.actions} />
        <ItemAction
          item={item}
          actions={context.actions}
          replying={replying}
          onReply={startReply}
        />
      </div>
      <PrMarkdown
        content={item.body}
        className="min-w-0 text-[13px] leading-5 text-foreground [overflow-wrap:anywhere]"
      />
      {thread ? (
        <div className="flex min-w-0 gap-2">
          <span aria-hidden className="w-0.5 shrink-0 rounded-full bg-border" />
          <div className="flex min-w-0 flex-1 flex-col gap-2">
            {item.replies.map((reply) => (
              <Reply key={reply.id} reply={reply} />
            ))}
            {entry.replies.map((draft) => (
              <DraftBody
                key={draft.id}
                draft={draft}
                changeKey={context.changeKey}
                actions={context.actions}
              />
            ))}
            {replying ? (
              <Composer
                changeKey={context.changeKey}
                composerKey={composerKey}
                actions={context.actions}
                draftId={replyDraftId}
                anchor={item.anchor}
                replyTo={item.id}
                initial=""
                submitLabel="Add reply"
                primary={false}
                onDone={endReply}
              />
            ) : null}
          </div>
        </div>
      ) : null}
    </div>
  );
});

const DraftBlock = memo(function DraftBlock({
  draft,
  inset,
  context,
}: {
  draft: Draft;
  inset: boolean;
  context: AnnotationContext;
}) {
  const id = draftAnchorId(draft);
  const focused = useIsFocused(id);
  return (
    <div className={blockClass(inset)} data-sc-anchor={id} aria-current={focused || undefined}>
      <DraftBody draft={draft} changeKey={context.changeKey} actions={context.actions} />
    </div>
  );
});

const NewComment = memo(function NewComment({
  entry,
  inset,
  context,
}: {
  entry: ComposerEntry;
  inset: boolean;
  context: AnnotationContext;
}) {
  return (
    <div className={blockClass(inset)} data-sc-anchor={entry.id}>
      <Composer
        changeKey={context.changeKey}
        composerKey={entry.composerKey}
        actions={context.actions}
        draftId={entry.draftId}
        anchor={entry.anchor}
        replyTo={null}
        initial=""
        submitLabel="Add comment"
        primary
        onDone={(keepDraft) => context.closeComposer(entry.composerKey, keepDraft)}
      />
    </div>
  );
});

/** Everything under one line (or above the diff), in order. Redraws only when its entries change. */
export const LineThread = memo(function LineThread({
  lineKey,
  entries,
  inset,
  context,
}: {
  lineKey: string;
  entries: readonly LineEntry[];
  inset: boolean;
  context: AnnotationContext;
}) {
  annotationProbe.onRender?.(lineKey);
  const blocks: ReactNode[] = entries.map((entry) => {
    if (entry.kind === "item")
      return <ItemBlock key={entry.id} entry={entry} inset={inset} context={context} />;
    if (entry.kind === "draft")
      return <DraftBlock key={entry.id} draft={entry.draft} inset={inset} context={context} />;
    return <NewComment key={entry.id} entry={entry} inset={inset} context={context} />;
  });
  return (
    <div
      // A long finding title must not set the diff grid's minimum column width.
      className="flex min-w-0 flex-col font-sans [contain:inline-size]"
      data-testid="sc-line-thread"
      data-line={lineKey}
    >
      {blocks}
    </div>
  );
});

/**
 * The "+" Pierre shows in the gutter of the hovered line (board A3). Pierre's
 * slot right-aligns it to the gutter edge, over the line number; the negative
 * right margin pushes it past the edge so it starts after the number, as
 * Pierre's built-in button does.
 */
export function AddCommentButton({ onClick }: { onClick: () => void }) {
  return (
    <Hint label="Comment on this line">
      <Button
        size="icon"
        aria-label="Comment on this line"
        data-testid="sc-add-comment"
        onClick={onClick}
        className="mr-[calc(1ch-16px)] size-4 rounded-sm bg-(--primary) p-0 text-primary-foreground hover:bg-(--primary) pointer-coarse:hidden [&_svg]:size-2.5"
      >
        <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden>
          <path
            d="M5 2V8M2 5H8"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.6"
            strokeLinecap="round"
          />
        </svg>
      </Button>
    </Hint>
  );
}
