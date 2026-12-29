import {
  experimental_appendQuoteToDraft as appendQuoteToDraft,
  experimental_copyToClipboard as copyToClipboard,
  experimental_useFixedTabTarget as useFixedTabTarget,
  experimental_useTabVisible as useTabVisible,
  useComposer,
  useRealtime,
  useRealtimeConnectionState,
  useRpc,
  type NewThreadRequest,
} from "@get-bb/plugin-sdk/app";
import { useCallback, useEffect, useReducer, useRef, useState } from "react";
import { toast } from "sonner";
import type {
  SideChatDefaults,
  SideChatRequest,
  sideChatContract,
} from "../../shared/side-chats.ts";
import {
  SIDE_CHATS_CHANNEL,
  isSideChatSignal,
  type SideChatSummary,
} from "../../shared/side-chats-core.ts";
import { clearHeldDeletes, holdDelete, subscribeHeldDeletes, withoutHeld } from "./held-deletes.ts";
import { clearKeptPicks } from "./new-side-chat-composer.tsx";
import {
  initialSideChatsState,
  sideChatsReducer,
  type SideChatsAction,
  type ViewId,
} from "./side-chats-state.ts";
import { SIDE_CHATS_TAB } from "./target.ts";

const MAX_CACHED_PARENTS = 64;
const sideChatsCache = new Map<string, SideChatSummary[]>();
const defaultsCache = new Map<string, SideChatDefaults>();

function writeCache<Value>(cache: Map<string, Value>, parentThreadId: string, value: Value): void {
  cache.delete(parentThreadId);
  cache.set(parentThreadId, value);
  if (cache.size > MAX_CACHED_PARENTS) {
    const oldest = cache.keys().next().value;
    if (oldest) cache.delete(oldest);
  }
}

/** Every side chat the server has, those with a held delete included. */
function readCachedSideChats(parentThreadId: string): SideChatSummary[] | undefined {
  return sideChatsCache.get(parentThreadId);
}

function writeCachedSideChats(parentThreadId: string, list: SideChatSummary[]): void {
  writeCache(sideChatsCache, parentThreadId, list);
}

/** Clear client-side side-chat caches (used by tests). */
export function clearSideChatsCache(): void {
  sideChatsCache.clear();
  defaultsCache.clear();
  clearHeldDeletes();
  clearKeptPicks();
}

function errorMessage(reason: unknown, fallback: string): string {
  return reason instanceof Error ? reason.message : fallback;
}

/** Whether focus is free to move: nowhere, or still where it was when the wait began. */
function focusIsFree(before: Element | null): boolean {
  const active = document.activeElement;
  return active === null || active === document.body || active === before;
}

/** What a new side chat starts from, shown from cache at once and read again on `refresh`. */
function useSideChatDefaults(threadId: string, rpcRef: { current: SideChatRpc }) {
  const [defaults, setDefaults] = useState(() => defaultsCache.get(threadId) ?? null);
  const [error, setError] = useState<string | null>(null);
  const requestRef = useRef(0);

  const refresh = useCallback(async () => {
    const request = ++requestRef.current;
    setError(null);
    try {
      const next = await rpcRef.current.call("sideChatDefaults", { parentThreadId: threadId });
      if (requestRef.current !== request) return;
      writeCache(defaultsCache, threadId, next);
      setDefaults((current) => (JSON.stringify(current) === JSON.stringify(next) ? current : next));
    } catch (reason) {
      if (requestRef.current !== request) return;
      setError(errorMessage(reason, "Could not read this thread's model and workspace."));
    }
  }, [threadId, rpcRef]);

  useEffect(
    () => () => {
      requestRef.current += 1;
    },
    [],
  );

  // Known defaults still work when a refresh fails: the server reads the parent again on create.
  return { defaults, defaultsError: defaults ? null : error, refreshDefaults: refresh };
}

/** Reads when the tab comes into view, and again when the connection returns while it is. */
function useRefreshWhileVisible(visible: boolean, refresh: () => void) {
  const connection = useRealtimeConnectionState();
  const previousRef = useRef(connection);
  useEffect(() => {
    if (visible) refresh();
  }, [visible, refresh]);
  useEffect(() => {
    const previous = previousRef.current;
    previousRef.current = connection;
    if (visible && connection === "connected" && previous !== "connected") refresh();
  }, [connection, visible, refresh]);
}

type SideChatRpc = ReturnType<typeof useRpc<typeof sideChatContract>>;

/**
 * Starts side chats one at a time, in the order they were asked for, and opens each. Rejects when
 * one could not start, once the tab says so. `unsentQuestion` is what to put in the draft then,
 * when no composer holds it.
 */
function useCreateSideChat(
  threadId: string,
  {
    rpcRef,
    mountedRef,
    canComposeRef,
    focusedBeforeRef,
    dispatch,
    onCreated,
  }: {
    rpcRef: { current: SideChatRpc };
    mountedRef: { current: boolean };
    canComposeRef: { current: boolean };
    /** What had focus when the user last asked for the new chat, by sending it or by "+ New". */
    focusedBeforeRef: { current: Element | null };
    dispatch: (action: SideChatsAction) => void;
    /** Reads the list again, which also drops one asked for before the new chat was in it. */
    onCreated: () => Promise<void>;
  },
) {
  const lastRef = useRef<Promise<unknown>>(Promise.resolve());
  return useCallback(
    async (
      request: SideChatRequest,
      quote: string | null,
      unsentQuestion: string | null = null,
    ) => {
      const quotedText = quote?.trim() || null;
      focusedBeforeRef.current = document.activeElement;
      dispatch({ type: "create_started", canCompose: canComposeRef.current });
      const created = lastRef.current.then(() =>
        rpcRef.current.call("sideChatCreate", {
          parentThreadId: threadId,
          request,
          ...(quotedText ? { quotedText } : {}),
        }),
      );
      lastRef.current = created.catch(() => {});
      try {
        const { sideChat } = await created;
        const current = readCachedSideChats(threadId) ?? [];
        writeCachedSideChats(threadId, [
          sideChat,
          ...current.filter((item) => item.id !== sideChat.id),
        ]);
        if (!mountedRef.current) return;
        const takeFocus = focusIsFree(focusedBeforeRef.current);
        dispatch({ type: "create_succeeded", sideChat, quotedText, takeFocus });
        void onCreated();
      } catch (reason) {
        if (mountedRef.current) {
          dispatch({
            type: "create_failed",
            message: errorMessage(reason, "Could not start side chat."),
            question: unsentQuestion,
            canCompose: canComposeRef.current,
            takeFocus: focusIsFree(focusedBeforeRef.current),
          });
        }
        throw reason;
      }
    },
    [canComposeRef, dispatch, focusedBeforeRef, mountedRef, onCreated, rpcRef, threadId],
  );
}

/** Deletes a side chat once its Undo runs out, and shows what became of it. */
function useDeleteSideChat(
  threadId: string,
  {
    rpcRef,
    dispatch,
    loadSideChats,
  }: {
    rpcRef: { current: SideChatRpc };
    dispatch: (action: SideChatsAction) => void;
    loadSideChats: () => Promise<void>;
  },
) {
  useEffect(
    () =>
      subscribeHeldDeletes((parentThreadId, chatId, change) => {
        if (parentThreadId !== threadId) return;
        const cached = readCachedSideChats(threadId);
        if (cached) dispatch({ type: "list_edited", sideChats: withoutHeld(cached) });
        if (change === "undone") dispatch({ type: "select_chat", chatId });
        // A read already on its way may still list the deleted chat; this one replaces it.
        if (!cached || change === "deleted" || change === "failed") void loadSideChats();
      }),
    [threadId, dispatch, loadSideChats],
  );

  return useCallback(
    (chat: SideChatSummary) =>
      holdDelete(chat, async () => {
        await rpcRef.current.call("sideChatDelete", { sideChatThreadId: chat.id });
        const cached = readCachedSideChats(threadId);
        if (!cached) return;
        writeCachedSideChats(
          threadId,
          cached.filter((item) => item.id !== chat.id),
        );
      }),
    [threadId, rpcRef],
  );
}

export function useSideChatsController(threadId: string) {
  const rpc = useRpc<typeof sideChatContract>();
  const rpcRef = useRef(rpc);
  useEffect(() => {
    rpcRef.current = rpc;
  }, [rpc]);

  const composer = useComposer();
  const visible = useTabVisible();
  const tabTarget = useFixedTabTarget(SIDE_CHATS_TAB);

  const { defaults, defaultsError, refreshDefaults } = useSideChatDefaults(threadId, rpcRef);
  const [state, dispatch] = useReducer(sideChatsReducer, threadId, (id) => {
    const cached = readCachedSideChats(id);
    return initialSideChatsState(cached && withoutHeld(cached));
  });
  const canCompose = defaults !== null;
  const canComposeRef = useRef(canCompose);
  useEffect(() => {
    canComposeRef.current = canCompose;
  }, [canCompose]);
  const mountedRef = useRef(true);
  const focusedBeforeRef = useRef<Element | null>(null);
  const loadSeqRef = useRef(0);
  const promotedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (promotedTimerRef.current !== null) clearTimeout(promotedTimerRef.current);
    };
  }, []);

  if (tabTarget && tabTarget.target !== state.handledTarget) {
    dispatch({ type: "target_received", target: tabTarget.target, canCompose });
  }

  useEffect(() => {
    if (!tabTarget || tabTarget.target !== state.handledTarget) return;
    tabTarget.clear();
  }, [tabTarget, state.handledTarget]);

  const loadSideChats = useCallback(async () => {
    const seq = ++loadSeqRef.current;
    dispatch({ type: "list_requested" });
    try {
      const result = await rpcRef.current.call("sideChatList", { parentThreadId: threadId });
      if (!mountedRef.current || loadSeqRef.current !== seq) return;
      writeCachedSideChats(threadId, result.sideChats);
      dispatch({ type: "list_loaded", sideChats: withoutHeld(result.sideChats) });
    } catch (reason) {
      if (!mountedRef.current || loadSeqRef.current !== seq) return;
      dispatch({
        type: "list_failed",
        message: errorMessage(reason, "Could not load side chats."),
      });
    }
  }, [threadId]);

  const refreshAll = useCallback(() => {
    void loadSideChats();
    void refreshDefaults();
  }, [loadSideChats, refreshDefaults]);

  useRefreshWhileVisible(visible, refreshAll);

  useRealtime(SIDE_CHATS_CHANNEL, (payload) => {
    if (!visible || !isSideChatSignal(payload) || payload.parentThreadId !== threadId) return;
    void loadSideChats();
  });

  const createSideChat = useCreateSideChat(threadId, {
    rpcRef,
    mountedRef,
    canComposeRef,
    focusedBeforeRef,
    dispatch,
    onCreated: loadSideChats,
  });

  /** Starts a side chat from what its composer submitted; the draft is kept if this rejects. */
  const submitNewSideChat = useCallback(
    ({ projectId: _project, environment: _environment, ...request }: NewThreadRequest) =>
      createSideChat(request, state.quotedText),
    [createSideChat, state.quotedText],
  );

  useEffect(() => {
    if (!state.pendingCreateTarget) return;
    const { question, quotedText } = state.pendingCreateTarget;
    queueMicrotask(() => {
      if (!mountedRef.current) return;
      dispatch({ type: "pending_create_consumed" });
      const text = question.trim();
      createSideChat(
        { input: [{ type: "text", text, mentions: [] }] },
        quotedText ?? null,
        text,
      ).catch(() => {});
    });
  }, [state.pendingCreateTarget, createSideChat]);

  const deleteChat = useDeleteSideChat(threadId, { rpcRef, dispatch, loadSideChats });

  const promoteToParent = useCallback(
    async (chat: SideChatSummary) => {
      dispatch({ type: "promote_started", chatId: chat.id });
      try {
        const result = await rpcRef.current.call("sideChatPromoteSummary", {
          parentThreadId: threadId,
          sideChatThreadId: chat.id,
        });
        if (!mountedRef.current) return;
        const canInsert = composer.scope.kind === "thread" && composer.scope.threadId === threadId;
        if (canInsert) {
          composer.replace((current) => appendQuoteToDraft(current, result.snippet));
          composer.focus();
          toast.success("Added side chat takeaway to parent composer");
        } else {
          await copyToClipboard({ text: result.snippet });
          toast.success("Copied side chat takeaway to clipboard");
        }
        dispatch({ type: "promote_succeeded", chatId: chat.id });
        if (promotedTimerRef.current !== null) clearTimeout(promotedTimerRef.current);
        promotedTimerRef.current = setTimeout(() => {
          if (mountedRef.current) dispatch({ type: "promote_badge_cleared" });
        }, 2000);
      } catch (reason) {
        if (!mountedRef.current) return;
        dispatch({
          type: "promote_failed",
          message: errorMessage(reason, "Could not add side chat to parent."),
        });
      }
    },
    [composer, threadId],
  );

  const openNewComposer = useCallback(() => {
    focusedBeforeRef.current = document.activeElement;
    dispatch({ type: "open_compose", canCompose: canComposeRef.current });
    void refreshDefaults();
  }, [refreshDefaults]);

  const selectChat = useCallback((chatId: string) => {
    dispatch({ type: "select_chat", chatId });
  }, []);

  const viewReady = useCallback((view: ViewId) => {
    dispatch({ type: "view_ready", view });
  }, []);

  const textInserted = useCallback(() => {
    dispatch({ type: "text_inserted" });
  }, []);

  const clearQuote = useCallback(() => {
    dispatch({ type: "quote_cleared" });
  }, []);

  const clearError = useCallback(() => {
    dispatch({ type: "error_cleared" });
  }, []);

  return {
    state,
    defaults,
    defaultsError,
    refreshDefaults,
    loadSideChats,
    openNewComposer,
    selectChat,
    viewReady,
    textInserted,
    clearQuote,
    clearError,
    submitNewSideChat,
    deleteChat,
    promoteToParent,
  };
}

export type SideChatsController = ReturnType<typeof useSideChatsController>;
