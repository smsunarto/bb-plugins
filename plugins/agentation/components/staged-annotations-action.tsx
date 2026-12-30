import {
  type PointerEvent,
  type ReactNode,
  type RefObject,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal, flushSync } from "react-dom";
import {
  type ComposerMention,
  experimental_usePluginId,
  useComposer,
  useRealtime,
  useRealtimeConnectionState,
  useRpc,
} from "@get-bb/plugin-sdk/app";
import { toast } from "sonner";

import { Badge } from "@bb-plugins/ui/badge";
import { Button, CompactButton } from "@bb-plugins/ui/button";
import {
  Item,
  ItemActions,
  ItemContent,
  ItemGroup,
  ItemMedia,
  ItemSeparator,
} from "@bb-plugins/ui/item";
import { Popover, PopoverContent, PopoverTrigger } from "@bb-plugins/ui/popover";
import { Separator } from "@bb-plugins/ui/separator";
import { Spinner } from "@bb-plugins/ui/spinner";
import { useIsCompactViewport } from "@bb-plugins/ui/hooks/use-compact-viewport";
import { cn } from "@bb-plugins/ui/utils";
import { Icon } from "@bb-plugins/ui/icon";
import type { StoredAnnotation } from "../lib/afs.ts";
import { FEEDBACK_ICON, MENTION_ICON } from "../lib/icons.ts";
import {
  ANNOTATION_MENTION_PROVIDER,
  annotationMentionItemId,
  formatAnnotationMention,
  annotationMentionLabelParts,
  annotationSourceLabel,
  withoutAnnotationMentions,
  type AnnotationMentionLabelParts,
} from "../lib/staging-display.ts";
import { broadcastType, sharedRequest } from "../lib/shared-request.ts";
import type { rpcContract } from "../server.ts";

type Batch = { annotations: StoredAnnotation[]; threadTitles: Record<string, string> };

/** Waits between tries while the staged list cannot be read. */
const RETRY_DELAYS_MS = [2_000, 5_000, 15_000, 30_000] as const;

/** The one thing the list is doing; no id means the whole batch. */
type Action = null | { kind: "send" | "discard"; id: string | null };

/**
 * `threadId` is null in the new-thread composer: no thread exists to send to
 * yet, so sending mentions the annotations and submits the composer. The
 * dispatch that creates the thread assigns them.
 */
function StagedAnnotations({ threadId }: { threadId: string | null }) {
  const rpc = useRpc<typeof rpcContract>();
  const composer = useComposer();
  const pluginId = experimental_usePluginId();
  const [batch, setBatch] = useState<Batch | null>(null);
  // The ref answers "is something already running?" before React re-renders
  // the disabled controls; the state copy is what the render reads.
  const actionRef = useRef<Action>(null);
  const [action, setActionState] = useState<Action>(null);
  const setAction = (next: Action) => {
    actionRef.current = next;
    setActionState(next);
  };
  const refreshSequence = useRef(0);
  const retryTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const anchor = useRef<HTMLSpanElement>(null);
  const hasStaged = batch !== null && batch.annotations.length > 0;
  const chipSlot = useComposerContextSlot(anchor, hasStaged);

  const connected = useRealtimeConnectionState() === "connected";
  const online = useRef(connected);
  /** The last read failed, so coming back to the tab must read again. */
  const owed = useRef(false);

  const refresh = useCallback(
    function read(failures = 0): Promise<void> {
      const sequence = ++refreshSequence.current;
      clearTimeout(retryTimer.current);
      // Every thread composer in every pane shows this action; they share
      // one request per change.
      return sharedRequest("listStagedAnnotations", () => rpc.call("listStagedAnnotations")).then(
        (result) => {
          if (sequence !== refreshSequence.current) return undefined;
          owed.current = false;
          return setBatch(result);
        },
        () => {
          // Keep the last batch: a failed read says nothing about what is waiting.
          if (sequence !== refreshSequence.current) return;
          owed.current = true;
          const delay = RETRY_DELAYS_MS[failures];
          // Coming back into view or online reads again below.
          const away = () => document.hidden || !online.current;
          if (delay === undefined || away()) return;
          retryTimer.current = setTimeout(() => {
            if (!away()) void read(failures + 1);
          }, delay);
        },
      );
    },
    [rpc],
  );

  useEffect(() => {
    void refresh();
    return () => {
      refreshSequence.current += 1;
      clearTimeout(retryTimer.current);
    };
  }, [refresh]);

  // The toolbar's show/hide setting does not touch staging.
  useRealtime(
    "annotations",
    useCallback(
      (payload: unknown) => {
        if (broadcastType(payload) !== "config") void refresh();
      },
      [refresh],
    ),
  );

  // A submitted draft consumes its annotation pills; the server assigns those
  // annotations while resolving the mentions, so re-read the list at once.
  // A known-empty batch has nothing to assign. Broadcasts, retries and
  // reconnects still handle any new feedback from another window.
  const empty = batch?.annotations.length === 0;
  useEffect(
    () =>
      composer.onSubmitted(() => {
        if (!empty || owed.current) void refresh();
      }),
    [composer, empty, refresh],
  );

  // Append the pills after the draft's last word, as typing them there would.
  // Pills already in the draft are not repeated. The list returns focus to the
  // composer once it has closed.
  const mentionAnnotations = (items: readonly { id: string; label: string }[]) => {
    const { text, mentions } = composer.draft;
    const present = annotationMentionIds(mentions, pluginId);
    const parts = items
      .map((item) => ({ ...item, id: annotationMentionItemId(item.id, threadId) }))
      .flatMap((item) =>
        present.has(item.id) ? [] : [{ provider: ANNOTATION_MENTION_PROVIDER, ...item }, " "],
      );
    if (parts.length > 0) {
      const separator = text.length === 0 || /\s$/u.test(text) ? "" : " ";
      composer.insert([separator, ...parts], { at: "end" });
    }
  };

  // An annotation that left staging must leave the draft too, or its pill
  // would resolve against a record this thread already holds or dismissed.
  const forgetMentions = (annotationIds: readonly string[]) => {
    if (annotationIds.length === 0) return;
    const itemIds = new Set(annotationIds.map((id) => annotationMentionItemId(id, threadId)));
    composer.replace((current) => withoutAnnotationMentions(current, pluginId, itemIds));
  };

  useEffect(() => {
    const returned = connected && !online.current;
    online.current = connected;
    if (returned) void refresh();
  }, [connected, refresh]);
  useEffect(() => {
    const seen = () => {
      if (owed.current && online.current && !document.hidden) void refresh();
    };
    document.addEventListener("visibilitychange", seen);
    return () => document.removeEventListener("visibilitychange", seen);
  }, [refresh]);

  // In a composer with a context row, the batch shows there as a chip beside
  // the draft's attachments; elsewhere it stays a button in the action row.
  const asChip = chipSlot !== null;
  const place = (content: ReactNode) => (
    <>
      <span ref={anchor} hidden data-composer-context-anchor={asChip ? "portaled" : ""} />
      {chipSlot === null || content === null
        ? content
        : createPortal(
            // Plugin styles apply only under this plugin's root marker.
            <span
              data-bb-plugin={pluginId}
              {...{ [`data-bb-plugin-scope-${pluginId}`]: "" }}
              className="contents"
            >
              {content}
            </span>,
            chipSlot,
          )}
    </>
  );

  // Draft edits only affect which pills are present, not their labels.
  const staged = useMemo(
    () =>
      batch?.annotations.map((annotation) => {
        const location = annotationSourceLabel(annotation.bb, batch.threadTitles);
        const parts = annotationMentionLabelParts(annotation, location);
        return {
          id: annotation.id,
          label: formatAnnotationMention(parts),
          parts: { ...parts, comment: annotation.comment },
        };
      }) ?? [],
    [batch],
  );
  if (!staged.length) return place(null);

  // Read the reactive draft only for a nonempty chip. The action row
  // keeps every annotation, including those already in the draft.
  const mentioned = asChip ? annotationMentionIds(composer.draft.mentions, pluginId) : null;
  const rows = mentioned?.size
    ? staged.filter((row) => !mentioned.has(annotationMentionItemId(row.id, threadId)))
    : staged;
  if (!rows.length) return place(null);

  const sendAnnotations = async (annotationIds: string[], sendingAnnotationId: string | null) => {
    if (actionRef.current) return;
    setAction({ kind: "send", id: sendingAnnotationId });
    refreshSequence.current += 1;
    try {
      if (threadId === null) {
        const selectedIds = new Set(annotationIds);
        // Submit checks the host editor's rendered readiness. Commit the pills
        // first so an initially empty composer is ready on this same click.
        flushSync(() => mentionAnnotations(rows.filter((row) => selectedIds.has(row.id))));
        await composer.submit();
        await refresh();
        return;
      }
      const result = await rpc.call("sendStagedAnnotations", {
        annotationIds,
        threadId,
      });

      if (result.outcome === "sent") toast.success(result.message);
      else toast.warning(result.message);
      forgetMentions(result.sentIds);
      await refresh();
    } catch (cause) {
      toast.error(
        annotationIds.length === 1
          ? "Could not send the staged annotation"
          : "Could not send the staged annotations",
        {
          description: cause instanceof Error ? cause.message : String(cause),
        },
      );
      await refresh();
    } finally {
      setAction(null);
    }
  };

  // Discarding is recoverable from the panel's Dismissed view, so neither a
  // row nor the whole batch asks first.
  const discardAnnotations = async (
    annotationIds: string[],
    discardingAnnotationId: string | null,
  ) => {
    if (actionRef.current) return;
    setAction({ kind: "discard", id: discardingAnnotationId });
    refreshSequence.current += 1;
    try {
      const result = await rpc.call("discardStagedAnnotations", { annotationIds });
      if (result.outcome === "discarded") toast.success(result.message);
      else toast.warning(result.message);
      forgetMentions(result.discardedIds);
      await refresh();
    } catch (cause) {
      toast.error(
        annotationIds.length === 1
          ? "Could not discard the staged annotation"
          : "Could not discard the staged annotations",
        {
          description: cause instanceof Error ? cause.message : String(cause),
        },
      );
      await refresh();
    } finally {
      setAction(null);
    }
  };

  return place(
    <AnnotationsAction
      asChip={asChip}
      rows={rows}
      action={action}
      canSendOne={threadId !== null}
      onMention={mentionAnnotations}
      onSend={sendAnnotations}
      onDiscard={discardAnnotations}
      onReturnFocus={() => composer.focus()}
    />,
  );
}

/** Item ids of this plugin's annotation pills in a draft. */
function annotationMentionIds(mentions: readonly ComposerMention[], pluginId: string): Set<string> {
  return new Set(
    mentions.flatMap((mention) =>
      mention.kind === "plugin" &&
      mention.pluginId === pluginId &&
      mention.provider === ANNOTATION_MENTION_PROVIDER
        ? [mention.id]
        : [],
    ),
  );
}

function observeNarrowestContextWrapper(
  observer: MutationObserver,
  root: Element,
  slot: HTMLElement | null,
): void {
  observer.disconnect();
  if (slot) {
    // Watch only the direct-child chain from the slot's wrapper up to
    // `[data-promptbox]` (no `subtree: true`) so layout switches or slot
    // removal are noticed without observing sibling editor subtrees like
    // ProseMirror.
    let node: Element | null = slot.parentElement;
    while (node) {
      observer.observe(node, { childList: true });
      if (node === root) break;
      node = node.parentElement;
    }
    return;
  }
  observer.observe(root, { childList: true });
  for (const child of root.children) {
    if (
      !child.matches("[data-promptbox-editor-scroll], [contenteditable]") &&
      child.querySelector('[contenteditable="true"], [data-promptbox-editor-scroll]') === null
    ) {
      observer.observe(child, { childList: true });
    }
  }
}

/**
 * The composer's row of attachment-like chips, when its composer offers one
 * (`[data-composer-context-slot]` inside the `[data-promptbox]` form, as the
 * T3 Composer draws it). Followed as the composer switches layouts, only while
 * staged annotations exist.
 */
function useComposerContextSlot(
  anchor: RefObject<HTMLElement | null>,
  enabled: boolean,
): HTMLElement | null {
  const [slot, setSlot] = useState<HTMLElement | null>(null);
  useLayoutEffect(() => {
    if (!enabled) return;
    const root = anchor.current?.closest("[data-promptbox]");
    if (!root) return;
    let currentSlot: HTMLElement | null = null;
    const sync = () => {
      const next = root.querySelector<HTMLElement>("[data-composer-context-slot]") ?? null;
      if (next !== currentSlot) {
        currentSlot = next;
        setSlot(next);
        observeNarrowestContextWrapper(observer, root, next);
      }
    };
    const observer = new MutationObserver(sync);
    sync();
    observeNarrowestContextWrapper(observer, root, currentSlot);
    return () => observer.disconnect();
  }, [anchor, enabled]);
  return enabled ? slot : null;
}

// The host mounts each action in a 36px-high cell that clips overflow, so the
// button keeps the 32px small size on every pointer and leaves room for its
// focus ring.
const ACTION_BUTTON_CLASS = "mx-px shrink-0";

// Matches the composer's attachment chips: a 32px pill with a hairline edge.
const CHIP_CLASS =
  "h-8 shrink-0 gap-1 rounded-[10px] border border-[color-mix(in_srgb,var(--foreground)_10%,transparent)] bg-background px-2 text-[13px] font-normal text-foreground hover:bg-[color-mix(in_srgb,var(--foreground)_6%,var(--background))]";

// A phone user taps these; Apple's 44px minimum there, the compact kit sizes elsewhere.
const TOUCH_BUTTON_CLASS = "max-md:min-h-11 pointer-coarse:min-h-11";
const TOUCH_ICON_BUTTON_CLASS =
  "shrink-0 max-md:min-h-11 max-md:min-w-11 pointer-coarse:min-h-11 pointer-coarse:min-w-11";

function annotationCountLabel(count: number): string {
  return `${count} annotation${count === 1 ? "" : "s"}`;
}

// Matches the host's hover-card timing: brief enough to feel attached to the
// button, long enough to cross the gap into the list.
const HOVER_CLOSE_DELAY_MS = 100;

/** Closes the list, then runs `after` once focus is free to move. */
type DismissList = (after?: () => void) => void;

/**
 * The staged batch as one button in the composer's action row. A mouse hover
 * previews the list above the composer without taking focus; a click or
 * keyboard activation opens it for interaction.
 */
function AnnotationsAction({
  asChip,
  ...content
}: AnnotationsActionContentProps & { asChip: boolean }) {
  const isCompact = useIsCompactViewport();
  const [open, setOpen] = useState(false);
  // "hover" previews follow the pointer and never move focus; "pinned" lists
  // came from a click or key and behave like an ordinary popover.
  const mode = useRef<"hover" | "pinned" | null>(null);
  const closeTimer = useRef<number | null>(null);
  // Set when the list closes for an action that decides where focus goes.
  const afterClose = useRef<(() => void) | null>(null);
  const restoreFocus = useRef(true);

  const cancelClose = () => {
    if (closeTimer.current !== null) window.clearTimeout(closeTimer.current);
    closeTimer.current = null;
  };
  // On unmount, drop a pending hover close. Reads only the ref, so it runs once.
  useEffect(
    () => () => {
      if (closeTimer.current !== null) window.clearTimeout(closeTimer.current);
    },
    [],
  );

  const changeOpen = (next: boolean) => {
    cancelClose();
    if (next) {
      mode.current ??= "pinned";
      restoreFocus.current = true;
    } else {
      // A preview never took focus, so it must not hand focus to the button.
      if (mode.current === "hover") restoreFocus.current = false;
      mode.current = null;
    }
    setOpen(next);
  };
  const dismiss: DismissList = (after) => {
    afterClose.current = after ?? null;
    restoreFocus.current = false;
    mode.current = null;
    cancelClose();
    setOpen(false);
  };
  const runAfterClose = () => {
    const after = afterClose.current;
    afterClose.current = null;
    after?.();
  };

  // Mentioning the last waiting annotation unmounts the chip before its list
  // finishes closing; run the pending step (focusing the composer) anyway.
  useEffect(
    () => () => {
      const after = afterClose.current;
      afterClose.current = null;
      after?.();
    },
    [],
  );

  // Compact windows show the list as a modal drawer, which opens by tap only.
  const isHover = (event: PointerEvent) => event.pointerType === "mouse" && !isCompact;
  const hoverOpen = (event: PointerEvent) => {
    if (!isHover(event)) return;
    cancelClose();
    if (open) return;
    mode.current = "hover";
    restoreFocus.current = false;
    setOpen(true);
  };
  const hoverClose = (event: PointerEvent) => {
    if (!isHover(event) || mode.current !== "hover") return;
    cancelClose();
    closeTimer.current = window.setTimeout(() => changeOpen(false), HOVER_CLOSE_DELAY_MS);
  };
  const count = content.rows.length;
  const label = annotationCountLabel(count);

  return (
    <Popover open={open} onOpenChange={changeOpen}>
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size={asChip ? undefined : "sm"}
          data-agentation-staging-action=""
          aria-label={label}
          onPointerEnter={hoverOpen}
          onPointerLeave={hoverClose}
          onClick={(event) => {
            // Clicking a hover preview pins it instead of closing it.
            if (open && mode.current === "hover") {
              event.preventDefault();
              cancelClose();
              mode.current = "pinned";
            }
          }}
          className={cn(
            asChip
              ? cn(CHIP_CLASS, "data-[state=open]:bg-state-active")
              : cn(
                  ACTION_BUTTON_CLASS,
                  // The kit's ghost has no muted resting tone; its open state paints the fill.
                  "text-muted-foreground data-[state=open]:text-foreground",
                ),
          )}
        >
          <Icon
            name={FEEDBACK_ICON}
            className={cn("size-4 shrink-0", asChip && "text-muted-foreground")}
            aria-hidden="true"
          />
          {asChip ? (
            <span aria-hidden="true">{label}</span>
          ) : (
            <Badge variant="count">{count}</Badge>
          )}
        </Button>
      </PopoverTrigger>
      <PopoverContent
        side="top"
        align="start"
        mobileTitle={label}
        className={cn(
          "flex flex-col text-sm",
          !isCompact && "max-h-80 w-96 max-w-[calc(100vw-2rem)] overflow-y-auto p-0",
        )}
        onPointerEnter={hoverOpen}
        onPointerLeave={hoverClose}
        onOpenAutoFocus={(event) => {
          if (mode.current === "hover") event.preventDefault();
        }}
        onCloseAutoFocus={(event) => {
          if (!restoreFocus.current) event.preventDefault();
          runAfterClose();
        }}
        onMobileContentAnimationEnd={(isOpen) => {
          if (!isOpen) runAfterClose();
        }}
      >
        <AnnotationsActionContent {...content} label={label} dismiss={dismiss} />
      </PopoverContent>
    </Popover>
  );
}

type AnnotationsActionContentProps = {
  rows: readonly {
    id: string;
    label: string;
    parts: AnnotationMentionLabelParts;
  }[];
  action: Action;
  canSendOne: boolean;
  onMention: (items: readonly { id: string; label: string }[]) => void;
  onSend: (ids: string[], itemId: string | null) => Promise<void>;
  onDiscard: (ids: string[], itemId: string | null) => Promise<void>;
  onReturnFocus: () => void;
};

function AnnotationsActionContent({
  rows,
  action,
  canSendOne,
  onMention,
  onSend,
  onDiscard,
  onReturnFocus,
  label,
  dismiss,
}: AnnotationsActionContentProps & { label: string; dismiss: DismissList }) {
  const isMutating = action !== null;
  return (
    <>
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-2 min-h-10 px-3 py-1">
        <p className="truncate text-xs font-medium text-muted-foreground">{label}</p>
        <div className="flex min-w-0 flex-wrap items-center gap-1">
          <CompactButton
            type="button"
            size="sm"
            variant="ghost"
            className={TOUCH_BUTTON_CLASS}
            disabled={isMutating}
            onClick={() => {
              onMention(rows);
              dismiss(onReturnFocus);
            }}
          >
            <Icon name={MENTION_ICON} aria-hidden="true" />
            Mention all
          </CompactButton>
          <CompactButton
            type="button"
            size="sm"
            className={TOUCH_BUTTON_CLASS}
            disabled={isMutating}
            onClick={() =>
              onSend(
                rows.map((row) => row.id),
                null,
              )
            }
          >
            <Icon name="ArrowUp" aria-hidden="true" />
            {action?.kind === "send" && action.id === null ? "Sending…" : "Send all"}
          </CompactButton>
          <CompactButton
            size="icon-sm"
            variant="ghost"
            tone="danger"
            className={TOUCH_ICON_BUTTON_CLASS}
            disabled={isMutating}
            aria-label="Discard all staged annotations"
            onClick={() => {
              onDiscard(
                rows.map((row) => row.id),
                null,
              );
              dismiss(onReturnFocus);
            }}
          >
            <Icon name="Trash2" aria-hidden="true" />
          </CompactButton>
        </div>
      </div>
      <Separator />
      <ItemGroup className="has-data-[size=xs]:gap-0" aria-busy={isMutating}>
        {rows.map(({ id, label, parts }, index) => (
          <AnnotationRow
            key={id}
            separated={index > 0}
            number={index + 1}
            label={label}
            parts={parts}
            disabled={isMutating}
            isSending={action?.kind === "send" && action.id === id}
            isDiscarding={action?.kind === "discard" && action.id === id}
            onMention={() => {
              onMention([{ id, label }]);
              dismiss(onReturnFocus);
            }}
            onSend={canSendOne ? () => void onSend([id], id) : null}
            onDiscard={() => void onDiscard([id], id)}
          />
        ))}
      </ItemGroup>
    </>
  );
}

function AnnotationRow({
  separated,
  number,
  label,
  parts,
  disabled,
  isSending,
  isDiscarding,
  onMention,
  onSend,
  onDiscard,
}: {
  separated: boolean;
  number: number;
  label: string;
  parts: AnnotationMentionLabelParts;
  disabled: boolean;
  isSending: boolean;
  isDiscarding: boolean;
  onMention: () => void;
  onSend: (() => void) | null;
  onDiscard: () => void;
}) {
  const descriptionId = useId();
  return (
    <>
      {separated ? <ItemSeparator className="my-0" /> : null}
      {/* oxlint-disable-next-line jsx-a11y/prefer-tag-over-role -- ItemGroup is a div with role="list", which cannot hold an <li>. */}
      <Item role="listitem" size="xs" className="min-w-0 flex-nowrap items-start">
        <span id={descriptionId} className="sr-only">
          {label}
        </span>
        <ItemMedia aria-hidden="true">
          <span className="pt-1 text-muted-foreground">{number}.</span>
        </ItemMedia>
        <ItemContent className="group-data-[size=xs]/item:gap-1" aria-hidden="true">
          <div className="flex min-w-0 items-center gap-2 pt-1 text-xs leading-4 text-muted-foreground">
            <Badge variant="secondary" className="min-w-0 max-w-[60%] shrink-0 font-mono">
              <span className="truncate">{parts.target}</span>
            </Badge>
            <span className="min-w-0 truncate">{parts.location}</span>
          </div>
          <p className="break-words whitespace-pre-wrap text-foreground">{parts.comment}</p>
        </ItemContent>
        {/* Send and Discard sit a full gap apart so a missed tap lands on neither. */}
        <ItemActions className="shrink-0 gap-1 max-md:gap-2 pointer-coarse:gap-2">
          <CompactButton
            size="icon-sm"
            variant="ghost"
            tone="muted"
            className={TOUCH_ICON_BUTTON_CLASS}
            disabled={disabled}
            aria-label="Mention annotation in composer"
            aria-describedby={descriptionId}
            onClick={onMention}
          >
            <Icon name={MENTION_ICON} aria-hidden="true" />
          </CompactButton>
          {onSend === null ? null : (
            <CompactButton
              size="icon-sm"
              variant="ghost"
              tone="muted"
              className={TOUCH_ICON_BUTTON_CLASS}
              disabled={disabled}
              aria-label={
                isSending ? "Sending annotation to this thread" : "Send annotation to this thread"
              }
              aria-describedby={descriptionId}
              onClick={onSend}
            >
              {isSending ? <Spinner /> : <Icon name="ArrowUp" aria-hidden="true" />}
            </CompactButton>
          )}
          <CompactButton
            size="icon-sm"
            variant="ghost"
            tone="danger"
            className={TOUCH_ICON_BUTTON_CLASS}
            disabled={disabled}
            aria-label={isDiscarding ? "Discarding annotation" : "Discard annotation"}
            aria-describedby={descriptionId}
            onClick={onDiscard}
          >
            {isDiscarding ? <Spinner /> : <Icon name="Trash2" aria-hidden="true" />}
          </CompactButton>
        </ItemActions>
      </Item>
    </>
  );
}

export function AgentationStagedAnnotationsAction() {
  const { scope } = useComposer();
  if (scope.kind === "thread") return <StagedAnnotations threadId={scope.threadId} />;
  if (scope.kind === "new-thread") return <StagedAnnotations threadId={null} />;
  return null;
}
