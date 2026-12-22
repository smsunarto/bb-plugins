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
import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react";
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
  type SideChatTabTarget,
} from "../../shared/side-chats-core.ts";
import { clearKeptPicks } from "./new-side-chat-composer.tsx";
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
  clearKeptPicks();
}

interface State {
  sideChats: SideChatSummary[];
  loading: boolean;
  error: string | null;
  selectedId: string | null;
  composingNew: boolean;
  explicitCompose: boolean;
  /** Text waiting to go into the new side chat's composer, once that is on screen. */
  insertText: string | null;
  quotedText: string | null;
  creating: boolean;
  promotingId: string | null;
  promotedId: string | null;
  deletingId: string | null;
  focusRequest: number;
  /** Focuses the new side chat's composer. Undefined until the user asks for one. */
  composeFocusRequest: number | undefined;
  /** The last target acted on. bb numbers targets from 1 again once one is cleared, so two can share
   * a sequence. */
  handledTarget: SideChatTabTarget | null;
  pendingCreateTarget: Extract<SideChatTabTarget, { kind: "create" }> | null;
}

type Action =
  | { type: "list_loaded"; sideChats: SideChatSummary[] }
  | { type: "list_failed"; message: string }
  | { type: "error_cleared" }
  | { type: "open_compose" }
  | { type: "select_chat"; chatId: string }
  | { type: "text_inserted" }
  | { type: "quote_cleared" }
  | { type: "create_started" }
  | { type: "create_succeeded"; sideChat: SideChatSummary }
  | { type: "create_failed"; message: string; question: string | null }
  | { type: "delete_started"; chatId: string }
  | { type: "delete_succeeded"; chatId: string }
  | { type: "delete_failed"; message: string }
  | { type: "promote_started"; chatId: string }
  | { type: "promote_succeeded"; chatId: string }
  | { type: "promote_badge_cleared" }
  | { type: "promote_failed"; message: string }
  | { type: "target_received"; target: SideChatTabTarget }
  | { type: "pending_create_consumed" };

function initialState(parentThreadId: string): State {
  const cached = readCachedSideChats(parentThreadId);
  return {
    sideChats: cached ?? [],
    loading: cached === undefined,
    error: null,
    selectedId: cached?.[0]?.id ?? null,
    composingNew: (cached?.length ?? 0) === 0,
    explicitCompose: false,
    insertText: null,
    quotedText: null,
    creating: false,
    promotingId: null,
    promotedId: null,
    deletingId: null,
    focusRequest: 0,
    composeFocusRequest: undefined,
    handledTarget: null,
    pendingCreateTarget: null,
  };
}

function applyTarget(state: State, target: SideChatTabTarget): State {
  const base = { ...state, handledTarget: target, error: null };
  if (target.kind === "create") {
    return {
      ...base,
      composingNew: true,
      explicitCompose: true,
      quotedText: target.quotedText?.trim() || null,
      pendingCreateTarget: target,
    };
  }
  if (target.kind === "compose") {
    return {
      ...base,
      composingNew: true,
      explicitCompose: true,
      quotedText: target.quotedText?.trim() || null,
      insertText: target.question?.trim() || state.insertText,
      composeFocusRequest: (state.composeFocusRequest ?? 0) + 1,
    };
  }
  return {
    ...base,
    selectedId: target.sideChatThreadId,
    composingNew: false,
    explicitCompose: false,
    focusRequest: state.focusRequest + 1,
    composeFocusRequest: undefined,
  };
}

function reduceListLoaded(state: State, sideChats: SideChatSummary[]): State {
  const keepSelected =
    state.selectedId && sideChats.some((chat) => chat.id === state.selectedId)
      ? state.selectedId
      : (sideChats[0]?.id ?? null);
  const composingNew =
    sideChats.length === 0 ? true : state.explicitCompose ? state.composingNew : false;
  return {
    ...state,
    sideChats,
    loading: false,
    error: null,
    selectedId: keepSelected,
    composingNew,
  };
}

function reduceDeleteSucceeded(state: State, chatId: string): State {
  const next = state.sideChats.filter((item) => item.id !== chatId);
  const selectedId = state.selectedId === chatId ? (next[0]?.id ?? null) : state.selectedId;
  return {
    ...state,
    sideChats: next,
    selectedId,
    composingNew: next.length === 0 ? true : state.composingNew,
    deletingId: null,
  };
}

type ActionHandler<T extends Action["type"]> = (
  state: State,
  action: Extract<Action, { type: T }>,
) => State;

const ACTION_HANDLERS: { [T in Action["type"]]: ActionHandler<T> } = {
  list_loaded: (state, action) => reduceListLoaded(state, action.sideChats),
  list_failed: (state, action) => ({ ...state, loading: false, error: action.message }),
  error_cleared: (state) => ({ ...state, error: null }),
  open_compose: (state) => ({
    ...state,
    composingNew: true,
    explicitCompose: true,
    error: null,
    composeFocusRequest: (state.composeFocusRequest ?? 0) + 1,
  }),
  select_chat: (state, action) => ({
    ...state,
    selectedId: action.chatId,
    composingNew: false,
    explicitCompose: false,
    error: null,
    focusRequest: state.focusRequest + 1,
    composeFocusRequest: undefined,
  }),
  text_inserted: (state) => ({ ...state, insertText: null }),
  quote_cleared: (state) => ({ ...state, quotedText: null }),
  create_started: (state) => ({ ...state, creating: true, error: null }),
  create_succeeded: (state, action) => {
    const next = [
      action.sideChat,
      ...state.sideChats.filter((item) => item.id !== action.sideChat.id),
    ];
    return {
      ...state,
      sideChats: next,
      selectedId: action.sideChat.id,
      composingNew: false,
      explicitCompose: false,
      quotedText: null,
      creating: false,
      focusRequest: state.focusRequest + 1,
      composeFocusRequest: undefined,
    };
  },
  create_failed: (state, action) => ({
    ...state,
    creating: false,
    error: action.message,
    insertText: action.question ?? state.insertText,
  }),
  delete_started: (state, action) => ({ ...state, deletingId: action.chatId, error: null }),
  delete_succeeded: (state, action) => reduceDeleteSucceeded(state, action.chatId),
  delete_failed: (state, action) => ({ ...state, deletingId: null, error: action.message }),
  promote_started: (state, action) => ({ ...state, promotingId: action.chatId, error: null }),
  promote_succeeded: (state, action) => ({
    ...state,
    promotingId: null,
    promotedId: action.chatId,
  }),
  promote_badge_cleared: (state) => ({ ...state, promotedId: null }),
  promote_failed: (state, action) => ({ ...state, promotingId: null, error: action.message }),
  target_received: (state, action) => applyTarget(state, action.target),
  pending_create_consumed: (state) => ({ ...state, pendingCreateTarget: null }),
};

function reducer(state: State, action: Action): State {
  const handler = ACTION_HANDLERS[action.type] as (s: State, a: Action) => State;
  return handler(state, action);
}

function errorMessage(reason: unknown, fallback: string): string {
  return reason instanceof Error ? reason.message : fallback;
}

/** What a new side chat starts from, shown from cache at once and read again on `refresh`. */
function useSideChatDefaults(threadId: string, rpcRef: { current: SideChatRpc }) {
  const [defaults, setDefaults] = useState(() => defaultsCache.get(threadId) ?? null);
  const [error, setError] = useState<string | null>(null);
  const requestRef = useRef(0);

  const refresh = useCallback(async () => {
    const request = ++requestRef.current;
    try {
      const next = await rpcRef.current.call("sideChatDefaults", { parentThreadId: threadId });
      if (requestRef.current !== request) return;
      writeCache(defaultsCache, threadId, next);
      setError(null);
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
  const [state, dispatch] = useReducer(reducer, threadId, initialState);
  const mountedRef = useRef(true);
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
    dispatch({ type: "target_received", target: tabTarget.target });
  }

  useEffect(() => {
    if (!tabTarget || tabTarget.target !== state.handledTarget) return;
    tabTarget.clear();
  }, [tabTarget, state.handledTarget]);

  const loadSideChats = useCallback(async () => {
    const seq = ++loadSeqRef.current;
    try {
      const result = await rpcRef.current.call("sideChatList", { parentThreadId: threadId });
      if (!mountedRef.current || loadSeqRef.current !== seq) return;
      writeCachedSideChats(threadId, result.sideChats);
      dispatch({ type: "list_loaded", sideChats: result.sideChats });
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

  /** Starts a side chat and opens it. Rejects when it could not, once the tab says so. */
  const createSideChat = useCallback(
    async (ask: { question: string } | { request: SideChatRequest }, quote: string | null) => {
      dispatch({ type: "create_started" });
      try {
        const { sideChat } = await rpcRef.current.call("sideChatCreate", {
          parentThreadId: threadId,
          ...ask,
          ...(quote?.trim() ? { quotedText: quote.trim() } : {}),
        });
        const current = readCachedSideChats(threadId) ?? [];
        writeCachedSideChats(threadId, [
          sideChat,
          ...current.filter((item) => item.id !== sideChat.id),
        ]);
        if (mountedRef.current) dispatch({ type: "create_succeeded", sideChat });
      } catch (reason) {
        if (mountedRef.current) {
          dispatch({
            type: "create_failed",
            message: errorMessage(reason, "Could not start side chat."),
            question: "question" in ask ? ask.question : null,
          });
        }
        throw reason;
      }
    },
    [threadId],
  );

  /** Starts a side chat from what its composer submitted; the draft is kept if this rejects. */
  const submitNewSideChat = useCallback(
    ({ projectId: _project, environment: _environment, ...request }: NewThreadRequest) =>
      createSideChat({ request }, state.quotedText),
    [createSideChat, state.quotedText],
  );

  useEffect(() => {
    if (!state.pendingCreateTarget) return;
    const { question, quotedText } = state.pendingCreateTarget;
    queueMicrotask(() => {
      if (!mountedRef.current) return;
      dispatch({ type: "pending_create_consumed" });
      createSideChat({ question: question.trim() }, quotedText ?? null).catch(() => {});
    });
  }, [state.pendingCreateTarget, createSideChat]);

  const deleteChat = useCallback(
    async (chatId: string) => {
      dispatch({ type: "delete_started", chatId });
      try {
        await rpcRef.current.call("sideChatDelete", { sideChatThreadId: chatId });
        if (!mountedRef.current) return;
        const current = readCachedSideChats(threadId) ?? [];
        writeCachedSideChats(
          threadId,
          current.filter((item) => item.id !== chatId),
        );
        dispatch({ type: "delete_succeeded", chatId });
      } catch (reason) {
        if (!mountedRef.current) return;
        dispatch({
          type: "delete_failed",
          message: errorMessage(reason, "Could not delete side chat."),
        });
      }
    },
    [threadId],
  );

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
    dispatch({ type: "open_compose" });
    void refreshDefaults();
  }, [refreshDefaults]);

  const selectChat = useCallback((chatId: string) => {
    dispatch({ type: "select_chat", chatId });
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

  const activeChat = useMemo(
    () =>
      state.selectedId
        ? (state.sideChats.find((item) => item.id === state.selectedId) ?? null)
        : null,
    [state.selectedId, state.sideChats],
  );

  return {
    state,
    activeChat,
    defaults,
    defaultsError,
    refreshDefaults,
    openNewComposer,
    selectChat,
    textInserted,
    clearQuote,
    clearError,
    submitNewSideChat,
    deleteChat,
    promoteToParent,
  };
}

export type SideChatsController = ReturnType<typeof useSideChatsController>;
