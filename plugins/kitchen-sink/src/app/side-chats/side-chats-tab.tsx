import { ThreadChat, type ExperimentalThreadTabProps } from "@get-bb/plugin-sdk/app";
import { useRef, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { Alert, AlertDescription } from "@bb-plugins/ui/alert";
import { Badge } from "@bb-plugins/ui/badge";
import { Button } from "@bb-plugins/ui/button";
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "@bb-plugins/ui/empty";
import { Skeleton } from "@bb-plugins/ui/skeleton";
import { Spinner } from "@bb-plugins/ui/spinner";
import { StatusDot } from "@bb-plugins/ui/status-dot";
import { Textarea } from "@bb-plugins/ui/textarea";
import type { SideChatStatus, SideChatSummary } from "../../shared/side-chats-core.ts";
import { clearSideChatsCache, useSideChatsController } from "./use-side-chats.ts";
import "./side-chats.css";

export { clearSideChatsCache };

function PlusIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path
        d="M8 3.25V12.75M3.25 8H12.75"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
      />
    </svg>
  );
}

function ArrowUpLeftIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path
        d="M11.5 11.5L4.5 4.5M4.5 10V4.5H10"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function TrashIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path
        d="M3.5 4.5H12.5M6 4.5V3.25C6 2.83579 6.33579 2.5 6.75 2.5H9.25C9.66421 2.5 10 2.83579 10 3.25V4.5M4.75 4.5L5.25 12.25C5.29 12.95 5.87 13.5 6.57 13.5H9.43C10.13 13.5 10.71 12.95 10.75 12.25L11.25 4.5"
        stroke="currentColor"
        strokeWidth="1.35"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function CloseIcon() {
  return (
    <svg width="12" height="12" viewBox="0 0 14 14" fill="none" aria-hidden="true">
      <path
        d="M3.5 3.5L10.5 10.5M10.5 3.5L3.5 10.5"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
      />
    </svg>
  );
}

function statusTone(
  status: SideChatStatus,
): "neutral" | "primary" | "success" | "warning" | "destructive" {
  switch (status) {
    case "active":
    case "starting":
    case "pending":
      return "primary";
    case "error":
      return "destructive";
    case "stopping":
      return "warning";
    case "idle":
    default:
      return "success";
  }
}

function SideChatStatusGlyph({ status }: { status: SideChatStatus }) {
  if (status === "active" || status === "starting" || status === "pending") {
    return <Spinner className="size-3 shrink-0 text-primary" />;
  }
  return <StatusDot size="sm" tone={statusTone(status)} />;
}

interface NewSideChatComposerProps {
  draft: string;
  quotedText: string | null;
  creating: boolean;
  onDraftChange: (value: string) => void;
  onClearQuote: () => void;
  onSubmit: () => void;
  textareaRef: { current: HTMLTextAreaElement | null };
  hasExistingChats: boolean;
}

function NewSideChatComposer({
  draft,
  quotedText,
  creating,
  onDraftChange,
  onClearQuote,
  onSubmit,
  textareaRef,
  hasExistingChats,
}: NewSideChatComposerProps) {
  const canSubmit = draft.trim().length > 0 && !creating;
  const showEmptyIntro = !hasExistingChats && !quotedText;

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      if (canSubmit) onSubmit();
    }
  };

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col justify-between gap-3 overflow-y-auto p-3 ks-side-chat-scroll">
      {showEmptyIntro ? (
        <Empty className="min-h-0 flex-1 border-0 p-4">
          <EmptyHeader>
            <EmptyTitle className="truncate">Ephemeral side chats</EmptyTitle>
            <EmptyDescription>
              Ask a quick question grounded in this thread without cluttering its history or
              sidebar. Use /side or /btw from the main composer anytime.
            </EmptyDescription>
          </EmptyHeader>
        </Empty>
      ) : (
        <div className="min-h-0 flex-1" />
      )}

      <div className="flex min-w-0 shrink-0 flex-col gap-2 rounded-lg border border-border bg-surface-raised p-2.5">
        {quotedText ? (
          <div
            data-testid="side-chat-quote-preview"
            className="flex min-w-0 items-start gap-2 rounded-md border border-border-hairline bg-surface-recessed px-2.5 py-2"
          >
            <div className="flex min-w-0 flex-1 flex-col gap-1">
              <span className="truncate text-[11px] font-medium text-muted-foreground">
                Quoted from assistant
              </span>
              <p className="m-0 max-h-24 overflow-y-auto whitespace-pre-wrap break-words text-xs leading-4 text-foreground ks-side-chat-scroll">
                {quotedText}
              </p>
            </div>
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              aria-label="Remove quoted passage"
              className="shrink-0 max-md:min-h-11 max-md:min-w-11 pointer-coarse:min-h-11 pointer-coarse:min-w-11"
              onClick={onClearQuote}
            >
              <CloseIcon />
            </Button>
          </div>
        ) : null}

        <Textarea
          ref={textareaRef}
          aria-label="Ask a side question"
          placeholder="Ask a quick side question (/side, /btw)…"
          value={draft}
          disabled={creating}
          rows={3}
          onChange={(event) => onDraftChange(event.target.value)}
          onKeyDown={handleKeyDown}
          className="min-h-20 w-full resize-none border-0 bg-transparent px-1 py-1 text-sm shadow-none focus-visible:ring-0"
        />

        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border-hairline pt-2">
          <span className="min-w-0 truncate text-[11px] text-muted-foreground">
            Hidden from sidebar &amp; parent history
          </span>
          <Button
            type="button"
            size="sm"
            disabled={!canSubmit}
            className="shrink-0 whitespace-nowrap max-md:min-h-11 max-md:min-w-11 pointer-coarse:min-h-11 pointer-coarse:min-w-11"
            onClick={onSubmit}
          >
            {creating ? <Spinner className="size-3.5" /> : null}
            <span className="truncate">{creating ? "Starting…" : "Ask"}</span>
          </Button>
        </div>
      </div>
    </div>
  );
}

function SideChatListRail({
  sideChats,
  selectedId,
  showingNewComposer,
  onSelect,
}: {
  sideChats: readonly SideChatSummary[];
  selectedId: string | null;
  showingNewComposer: boolean;
  onSelect: (chatId: string) => void;
}) {
  return (
    <nav
      aria-label="Side chats list"
      className="flex max-h-32 shrink-0 flex-wrap gap-1.5 overflow-y-auto border-b border-border-hairline bg-surface-recessed px-3 py-2 ks-side-chat-scroll @2xl/side-chats:max-h-none @2xl/side-chats:w-56 @2xl/side-chats:flex-col @2xl/side-chats:flex-nowrap @2xl/side-chats:border-r @2xl/side-chats:border-b-0 @2xl/side-chats:p-2"
    >
      {sideChats.map((chat) => {
        const selected = !showingNewComposer && selectedId === chat.id;
        return (
          <Button
            key={chat.id}
            type="button"
            variant={selected ? "secondary" : "ghost"}
            size="sm"
            aria-current={selected ? "page" : undefined}
            className="h-auto max-w-full min-w-0 justify-start gap-2 px-2.5 py-1.5 text-left max-md:min-h-11 pointer-coarse:min-h-11 @2xl/side-chats:w-full"
            onClick={() => onSelect(chat.id)}
          >
            <SideChatStatusGlyph status={chat.status} />
            <span className="min-w-0 flex-1 truncate text-xs" title={chat.title}>
              {chat.title}
            </span>
          </Button>
        );
      })}
    </nav>
  );
}

function ActiveSideChatView({
  chat,
  promoting,
  promoted,
  deleting,
  focusRequest,
  onPromote,
  onDelete,
}: {
  chat: SideChatSummary;
  promoting: boolean;
  promoted: boolean;
  deleting: boolean;
  focusRequest: number;
  onPromote: (chat: SideChatSummary) => void;
  onDelete: (chatId: string) => void;
}) {
  return (
    <>
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border-hairline px-3 py-2">
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <SideChatStatusGlyph status={chat.status} />
          <span
            className="min-w-0 flex-1 truncate text-xs font-medium text-foreground"
            title={chat.title}
          >
            {chat.title}
          </span>
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-1.5">
          <Button
            type="button"
            variant="secondary"
            size="sm"
            disabled={promoting || deleting}
            aria-label="Add side chat answer to parent chat"
            className="shrink-0 whitespace-nowrap max-md:min-h-11 max-md:min-w-11 pointer-coarse:min-h-11 pointer-coarse:min-w-11"
            onClick={() => onPromote(chat)}
          >
            {promoting ? <Spinner className="size-3.5" /> : <ArrowUpLeftIcon />}
            <span className="truncate">{promoted ? "Added" : "Add to chat"}</span>
          </Button>
          <Button
            type="button"
            variant="ghost"
            tone="danger"
            size="sm"
            disabled={deleting}
            aria-label="Delete side chat"
            className="shrink-0 whitespace-nowrap max-md:min-h-11 max-md:min-w-11 pointer-coarse:min-h-11 pointer-coarse:min-w-11"
            onClick={() => onDelete(chat.id)}
          >
            {deleting ? <Spinner className="size-3.5" /> : <TrashIcon />}
            <span className="truncate">Delete</span>
          </Button>
        </div>
      </div>

      {chat.quotedText ? (
        <div className="flex shrink-0 items-center gap-2 border-b border-border-hairline bg-surface-recessed px-3 py-1.5">
          <span className="shrink-0 text-[11px] font-medium text-muted-foreground">Quote</span>
          <span
            className="min-w-0 flex-1 truncate text-xs text-muted-foreground"
            title={chat.quotedText}
          >
            {chat.quotedText}
          </span>
        </div>
      ) : null}

      <ThreadChat
        key={chat.id}
        threadId={chat.id}
        variant="compact"
        layout="contained"
        focusRequest={focusRequest}
        className="min-h-0 flex-1"
      />
    </>
  );
}

function SideChatsErrorBanner({ message, onDismiss }: { message: string; onDismiss: () => void }) {
  return (
    <div className="shrink-0 px-3 pt-2">
      <Alert variant="warning" className="w-auto">
        <AlertDescription className="flex flex-wrap items-center justify-between gap-2">
          <span className="min-w-0 flex-1 break-words">{message}</span>
          <Button
            type="button"
            variant="ghost"
            size="xs"
            className="shrink-0 max-md:min-h-11 max-md:min-w-11 pointer-coarse:min-h-11 pointer-coarse:min-w-11"
            onClick={onDismiss}
          >
            Dismiss
          </Button>
        </AlertDescription>
      </Alert>
    </div>
  );
}

/**
 * Resizable thread side-panel tab for ephemeral side chats (`/side`, `/btw`).
 * Keyed per parent `threadId` so switching threads starts cleanly without
 * cascading effects, and styled with `@container/side-chats` so dragging the
 * panel divider across widths never remounts `<ThreadChat>` or drops focus.
 */
export function SideChatsTab(props: ExperimentalThreadTabProps) {
  return <SideChatsTabInner key={props.threadId} {...props} />;
}

function SideChatsTabInner({ threadId }: ExperimentalThreadTabProps) {
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const {
    state,
    activeChat,
    openNewComposer,
    selectChat,
    setDraft,
    clearQuote,
    clearError,
    startSideChat,
    deleteChat,
    promoteToParent,
  } = useSideChatsController(threadId, textareaRef);

  const showingNewComposer = state.composingNew || activeChat === null;
  const showListRail =
    state.sideChats.length > 1 || (state.sideChats.length === 1 && showingNewComposer);

  return (
    <div
      data-bb-plugin="kitchen-sink"
      data-testid="side-chats-tab"
      className="@container/side-chats flex h-full min-h-0 w-full min-w-0 flex-col overflow-hidden bg-background text-foreground"
    >
      <header className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border-hairline px-3 py-2">
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <h2 className="m-0 min-w-0 truncate text-sm font-medium text-foreground">Side chats</h2>
          {state.sideChats.length > 0 ? (
            <Badge variant="count" size="sm" className="shrink-0">
              {state.sideChats.length}
            </Badge>
          ) : null}
        </div>
        <Button
          type="button"
          variant={showingNewComposer ? "secondary" : "outline"}
          size="sm"
          aria-label="New side chat"
          className="shrink-0 whitespace-nowrap max-md:min-h-11 max-md:min-w-11 pointer-coarse:min-h-11 pointer-coarse:min-w-11"
          onClick={openNewComposer}
        >
          <PlusIcon />
          <span className="truncate">New</span>
        </Button>
      </header>

      {state.error ? <SideChatsErrorBanner message={state.error} onDismiss={clearError} /> : null}

      <div className="flex min-h-0 min-w-0 flex-1 flex-col @2xl/side-chats:flex-row">
        {state.loading ? (
          <div data-testid="side-chats-loading" className="flex min-w-0 flex-1 flex-col gap-2 p-3">
            <Skeleton className="h-9 w-full rounded-md" />
            <Skeleton className="h-24 w-full rounded-lg" />
          </div>
        ) : (
          <>
            {showListRail ? (
              <SideChatListRail
                sideChats={state.sideChats}
                selectedId={activeChat?.id ?? null}
                showingNewComposer={showingNewComposer}
                onSelect={selectChat}
              />
            ) : null}

            <section className="flex min-h-0 min-w-0 flex-1 flex-col">
              {showingNewComposer ? (
                <NewSideChatComposer
                  draft={state.draft}
                  quotedText={state.quotedText}
                  creating={state.creating}
                  onDraftChange={setDraft}
                  onClearQuote={clearQuote}
                  onSubmit={() => void startSideChat(state.draft, state.quotedText)}
                  textareaRef={textareaRef}
                  hasExistingChats={state.sideChats.length > 0}
                />
              ) : (
                <ActiveSideChatView
                  chat={activeChat}
                  promoting={state.promotingId === activeChat.id}
                  promoted={state.promotedId === activeChat.id}
                  deleting={state.deletingId === activeChat.id}
                  focusRequest={state.focusRequest}
                  onPromote={(chat) => void promoteToParent(chat)}
                  onDelete={(chatId) => void deleteChat(chatId)}
                />
              )}
            </section>
          </>
        )}
      </div>
    </div>
  );
}
