import {
  ThreadChat,
  experimental_useThread as useThread,
  useComposers,
  type ExperimentalThreadTabProps,
} from "@get-bb/plugin-sdk/app";
import { useEffect, useLayoutEffect, type CSSProperties, type ReactNode } from "react";
import { Alert, AlertDescription } from "@bb-plugins/ui/alert";
import { Badge } from "@bb-plugins/ui/badge";
import { Button } from "@bb-plugins/ui/button";
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "@bb-plugins/ui/empty";
import { Skeleton } from "@bb-plugins/ui/skeleton";
import { cn } from "@bb-plugins/ui/utils";
import { Spinner } from "@bb-plugins/ui/spinner";
import { StatusDot } from "@bb-plugins/ui/status-dot";
import type { SideChatStatus, SideChatSummary } from "../../shared/side-chats-core.ts";
import { ENVIRONMENT_LABEL_VAR } from "./composer-styles.ts";
import { useEnvironmentTag } from "./environment-tag.tsx";
import {
  ComposerPlaceholder,
  NewSideChatComposer,
  isSideChatComposer,
} from "./new-side-chat-composer.tsx";
import {
  NEW_CHAT,
  isStarting,
  liveView,
  shownView,
  wantedView,
  type SideChatsState,
  type ViewId,
} from "./side-chats-state.ts";
import {
  clearSideChatsCache,
  useSideChatsController,
  type SideChatsController,
} from "./use-side-chats.ts";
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

function QuotePreview({ text, onRemove }: { text: string; onRemove: () => void }) {
  return (
    <div className="mx-auto w-full max-w-[760px] shrink-0 px-4">
      <div
        data-testid="side-chat-quote-preview"
        className="flex min-w-0 items-start gap-2 rounded-md border border-border-hairline bg-surface-recessed px-2.5 py-2"
      >
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <span className="truncate text-[11px] font-medium text-muted-foreground">
            Quoted from assistant
          </span>
          <p className="m-0 max-h-24 overflow-y-auto whitespace-pre-wrap break-words text-xs leading-4 text-foreground ks-side-chat-scroll">
            {text}
          </p>
        </div>
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          aria-label="Remove quoted passage"
          className="shrink-0 max-md:min-h-11 max-md:min-w-11 pointer-coarse:min-h-11 pointer-coarse:min-w-11"
          onClick={onRemove}
        >
          <CloseIcon />
        </Button>
      </div>
    </div>
  );
}

/** What fills the tab above the composer of a side chat that has not started. */
function NewSideChatIntro({ creating, showIntro }: { creating: boolean; showIntro: boolean }) {
  if (creating) {
    return (
      <output className="flex min-h-0 flex-1 items-center justify-center gap-2 p-4 text-xs text-muted-foreground">
        <Spinner className="size-3.5 shrink-0" />
        <span className="truncate">Starting side chat…</span>
      </output>
    );
  }
  if (!showIntro) return <div className="min-h-0 flex-1" />;
  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-y-auto ks-side-chat-scroll">
      <Empty className="min-h-0 flex-1 border-0 p-4">
        <EmptyHeader>
          <EmptyTitle className="truncate">Ephemeral side chats</EmptyTitle>
          <EmptyDescription>
            Ask a quick question grounded in this thread without cluttering its history or sidebar.
            Use /side or /btw from the main composer anytime.
          </EmptyDescription>
        </EmptyHeader>
      </Empty>
    </div>
  );
}

function SideChatListRail({
  sideChats,
  list,
  selectedId,
  onSelect,
  onRetry,
}: {
  sideChats: readonly SideChatSummary[];
  list: SideChatsState["list"];
  /** Null while a new side chat is being written. */
  selectedId: string | null;
  onSelect: (chatId: string) => void;
  onRetry: () => void;
}) {
  // A narrow tab lists chats only when there is another to go to, or none could be read. A wide
  // one keeps the column throughout, so the composer beside it never moves.
  const useful =
    list === "failed" ||
    list === "retrying" ||
    sideChats.length > 1 ||
    (sideChats.length === 1 && selectedId === null);
  return (
    <nav
      aria-label="Side chats list"
      className={cn(
        "ks-side-chat-rail max-h-32 shrink-0 flex-wrap gap-1.5 overflow-y-auto border-b border-border-hairline bg-surface-recessed px-3 py-2 ks-side-chat-scroll @2xl/side-chats:flex @2xl/side-chats:max-h-none @2xl/side-chats:w-56 @2xl/side-chats:flex-col @2xl/side-chats:flex-nowrap @2xl/side-chats:p-2",
        useful ? "flex" : "hidden",
      )}
    >
      {list === "loading" || list === "retrying" ? (
        <Skeleton className="h-8 w-full max-md:h-11 pointer-coarse:h-11" />
      ) : null}
      {list === "failed" ? (
        <div className="flex w-full min-w-0 items-center justify-between gap-2 pl-2.5 text-xs text-muted-foreground">
          <span className="min-w-0 truncate" title="Side chats unavailable">
            Side chats unavailable
          </span>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="shrink-0 max-md:min-h-11 max-md:min-w-11 pointer-coarse:min-h-11 pointer-coarse:min-w-11"
            onClick={onRetry}
          >
            Try again
          </Button>
        </div>
      ) : null}
      {list === "read" && sideChats.length === 0 ? (
        <span className="truncate px-2.5 py-1.5 text-xs text-muted-foreground">
          No side chats yet
        </span>
      ) : null}
      {sideChats.map((chat) => {
        const selected = selectedId === chat.id;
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

/** Names an opened chat's environment for `composer-styles.ts`, which shows it on a phone. */
function EnvironmentName({ chatId, children }: { chatId: string; children: ReactNode }) {
  const { thread } = useThread(chatId);
  const name = useEnvironmentTag(thread?.environmentId ?? null)?.label;
  return (
    <div
      data-ks-side-chat-opened=""
      data-ks-side-chat-environment={name}
      className="flex min-h-0 flex-1 flex-col"
      style={
        name ? ({ [ENVIRONMENT_LABEL_VAR]: JSON.stringify(name) } as CSSProperties) : undefined
      }
    >
      {children}
    </div>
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
  focusRequest: number | undefined;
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

      <EnvironmentName chatId={chat.id}>
        <ThreadChat
          key={chat.id}
          threadId={chat.id}
          // The main thread's own presentation: "compact" paints the composer's tray black.
          variant="full"
          permissionPolicy="editable"
          layout="contained"
          focusRequest={focusRequest}
          className="min-h-0 flex-1"
        />
      </EnvironmentName>
    </>
  );
}

function SideChatsErrorBanner({
  message,
  action,
  onAction,
}: {
  message: string;
  action: string;
  onAction: () => void;
}) {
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
            onClick={onAction}
          >
            {action}
          </Button>
        </AlertDescription>
      </Alert>
    </div>
  );
}

/** How long a view may take to draw a composer before it is shown without one. */
const COMPOSER_WAIT_MS = 3_000;

/** Reports once a view has its composer on screen, or will not get one. */
function ViewReady({
  view,
  parentThreadId,
  onReady,
}: {
  view: ViewId;
  parentThreadId: string;
  onReady: (view: ViewId) => void;
}) {
  const hasComposer = useComposers().some((composer) =>
    view === NEW_CHAT
      ? isSideChatComposer(composer, parentThreadId)
      : composer.scope.kind === "thread" && composer.scope.threadId === view,
  );
  const thread = useThread(view === NEW_CHAT ? "" : view).status;
  const ready = hasComposer || (view !== NEW_CHAT && (thread === "notFound" || thread === "error"));
  useLayoutEffect(() => {
    if (ready) onReady(view);
  }, [ready, view, onReady]);
  useEffect(() => {
    const timer = setTimeout(() => onReady(view), COMPOSER_WAIT_MS);
    return () => clearTimeout(timer);
  }, [view, onReady]);
  return null;
}

/**
 * The open chat, or the composer of a new one. The next view loads unseen behind the one on
 * screen and replaces it once its own composer is drawn, so there is always a composer in the
 * same place: sending the first question and switching chats leave no gap. The one on screen
 * takes no input meanwhile, since that would go to the chat being left.
 */
function SideChatView({
  threadId,
  controller,
}: {
  threadId: string;
  controller: SideChatsController;
}) {
  const { state, defaults } = controller;
  const shown = shownView(state.view);
  const live = liveView(state.view);
  const drawable = (view: ViewId | null): view is ViewId =>
    view === NEW_CHAT ? defaults !== null : state.sideChats.some((chat) => chat.id === view);
  const views = [...new Set([shown, wantedView(state.view)])].filter(drawable);

  return (
    <section className="relative flex min-h-0 min-w-0 flex-1 flex-col">
      {shown === null ? (
        <>
          <div className="min-h-0 flex-1" />
          <ComposerPlaceholder
            still={controller.defaultsError !== null && wantedView(state.view) === NEW_CHAT}
          />
        </>
      ) : null}
      {views.map((view) => {
        const focusRequest =
          view === live && state.focus?.view === view ? state.focus.request : undefined;
        const chat = state.sideChats.find((item) => item.id === view);
        return (
          <div
            key={view}
            inert={view !== live}
            className={cn(
              "flex min-h-0 min-w-0 flex-1 flex-col",
              view !== shown && "pointer-events-none absolute inset-0 opacity-0",
            )}
          >
            {view === shown ? null : (
              <ViewReady view={view} parentThreadId={threadId} onReady={controller.viewReady} />
            )}
            {view === NEW_CHAT ? (
              <NewSideChatView
                threadId={threadId}
                controller={controller}
                focusRequest={focusRequest}
              />
            ) : null}
            {chat ? (
              <ActiveSideChatView
                chat={chat}
                promoting={state.promotingId === chat.id}
                promoted={state.promotedId === chat.id}
                deleting={state.deletingId === chat.id}
                focusRequest={focusRequest}
                onPromote={(item) => void controller.promoteToParent(item)}
                onDelete={(chatId) => void controller.deleteChat(chatId)}
              />
            ) : null}
          </div>
        );
      })}
    </section>
  );
}

function NewSideChatView({
  threadId,
  controller,
  focusRequest,
}: {
  threadId: string;
  controller: SideChatsController;
  focusRequest: number | undefined;
}) {
  const { state, defaults } = controller;
  if (!defaults) return null;
  return (
    <>
      <NewSideChatIntro
        creating={isStarting(state.view)}
        showIntro={state.list === "read" && state.sideChats.length === 0 && !state.quotedText}
      />
      {state.quotedText ? (
        <QuotePreview text={state.quotedText} onRemove={controller.clearQuote} />
      ) : null}
      <NewSideChatComposer
        key={state.composerKey}
        parentThreadId={threadId}
        defaults={defaults}
        focusRequest={focusRequest}
        insertText={state.insertText}
        onInserted={controller.textInserted}
        onSubmit={controller.submitNewSideChat}
      />
    </>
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
  const controller = useSideChatsController(threadId);
  const { state } = controller;
  const wanted = wantedView(state.view);
  const openChatId = wanted === NEW_CHAT ? null : wanted;
  const showingNewComposer = openChatId === null;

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
          onClick={controller.openNewComposer}
        >
          <PlusIcon />
          <span className="truncate">New</span>
        </Button>
      </header>

      {state.error ? (
        <SideChatsErrorBanner
          message={state.error}
          action="Dismiss"
          onAction={controller.clearError}
        />
      ) : null}
      {showingNewComposer && controller.defaultsError ? (
        <SideChatsErrorBanner
          message={controller.defaultsError}
          action="Try again"
          onAction={() => void controller.refreshDefaults()}
        />
      ) : null}

      <div className="flex min-h-0 min-w-0 flex-1 flex-col @2xl/side-chats:flex-row">
        <SideChatListRail
          sideChats={state.sideChats}
          list={state.list}
          selectedId={openChatId}
          onSelect={controller.selectChat}
          onRetry={() => void controller.loadSideChats()}
        />
        <SideChatView threadId={threadId} controller={controller} />
      </div>
    </div>
  );
}
