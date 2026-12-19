import {
  experimental_appendQuoteToDraft as appendQuoteToDraft,
  experimental_copyToClipboard as copyToClipboard,
  experimental_useFixedTabTarget as useFixedTabTarget,
  experimental_useTabVisible as useTabVisible,
  useComposer,
  useRealtime,
  useRealtimeConnectionState,
  useRpc,
} from "@get-bb/plugin-sdk/app";
import { useCallback, useEffect, useMemo, useReducer, useRef } from "react";
import { toast } from "sonner";
import type { sideChatContract } from "../../shared/side-chats.ts";
import {
  SIDE_CHATS_CHANNEL,
  isSideChatSignal,
  type SideChatSummary,
  type SideChatTabTarget,
} from "../../shared/side-chats-core.ts";
import { SIDE_CHATS_TAB } from "./target.ts";

const MAX_CACHED_PARENTS = 64;
const sideChatsCache = new Map<string, SideChatSummary[]>();

function readCachedSideChats(parentThreadId: string): SideChatSummary[] | undefined {
  return sideChatsCache.get(parentThreadId);
}

function writeCachedSideChats(parentThreadId: string, list: SideChatSummary[]): void {
  sideChatsCache.delete(parentThreadId);
  sideChatsCache.set(parentThreadId, list);
  if (sideChatsCache.size > MAX_CACHED_PARENTS) {
    const oldest = sideChatsCache.keys().next().value;
    if (oldest) sideChatsCache.delete(oldest);
  }
}

/** Clear client-side side-chat cache (used by tests). */
export function clearSideChatsCache(): void {
  sideChatsCache.clear();
}

interface State {
  sideChats: SideChatSummary[];
  loading: boolean;
  error: string | null;
  selectedId: string | null;
  composingNew: boolean;
  explicitCompose: boolean;
  draft: string;
  quotedText: string | null;
  creating: boolean;
  promotingId: string | null;
  promotedId: string | null;
  deletingId: string | null;
  focusRequest: number;
  handledTargetSeq: number | null;
  pendingCreateTarget: Extract<SideChatTabTarget, { kind: "create" }> | null;
}

type Action =
  | { type: "list_loaded"; sideChats: SideChatSummary[] }
  | { type: "list_failed"; message: string }
  | { type: "error_cleared" }
  | { type: "open_compose" }
  | { type: "select_chat"; chatId: string }
  | { type: "draft_changed"; value: string }
  | { type: "quote_cleared" }
  | { type: "create_started" }
  | { type: "create_succeeded"; sideChat: SideChatSummary }
  | { type: "create_failed"; message: string }
  | { type: "delete_started"; chatId: string }
  | { type: "delete_succeeded"; chatId: string }
  | { type: "delete_failed"; message: string }
  | { type: "promote_started"; chatId: string }
  | { type: "promote_succeeded"; chatId: string }
  | { type: "promote_badge_cleared" }
  | { type: "promote_failed"; message: string }
  | { type: "target_received"; sequence: number; target: SideChatTabTarget }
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
    draft: "",
    quotedText: null,
    creating: false,
    promotingId: null,
    promotedId: null,
    deletingId: null,
    focusRequest: 0,
    handledTargetSeq: null,
    pendingCreateTarget: null,
  };
}

function applyTarget(state: State, sequence: number, target: SideChatTabTarget): State {
  const base = { ...state, handledTargetSeq: sequence, error: null };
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
      draft: target.question !== undefined ? target.question : state.draft,
    };
  }
  return {
    ...base,
    selectedId: target.sideChatThreadId,
    composingNew: false,
    explicitCompose: false,
    focusRequest: state.focusRequest + 1,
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
  open_compose: (state) => ({ ...state, composingNew: true, explicitCompose: true, error: null }),
  select_chat: (state, action) => ({
    ...state,
    selectedId: action.chatId,
    composingNew: false,
    explicitCompose: false,
    error: null,
    focusRequest: state.focusRequest + 1,
  }),
  draft_changed: (state, action) => ({ ...state, draft: action.value }),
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
      draft: "",
      quotedText: null,
      creating: false,
      focusRequest: state.focusRequest + 1,
    };
  },
  create_failed: (state, action) => ({ ...state, creating: false, error: action.message }),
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
  target_received: (state, action) => applyTarget(state, action.sequence, action.target),
  pending_create_consumed: (state) => ({ ...state, pendingCreateTarget: null }),
};

function reducer(state: State, action: Action): State {
  const handler = ACTION_HANDLERS[action.type] as (s: State, a: Action) => State;
  return handler(state, action);
}

function errorMessage(reason: unknown, fallback: string): string {
  return reason instanceof Error ? reason.message : fallback;
}

export function useSideChatsController(
  threadId: string,
  textareaRef: { current: HTMLTextAreaElement | null },
) {
  const rpc = useRpc<typeof sideChatContract>();
  const rpcRef = useRef(rpc);
  useEffect(() => {
    rpcRef.current = rpc;
  }, [rpc]);

  const composer = useComposer();
  const visible = useTabVisible();
  const connection = useRealtimeConnectionState();
  const tabTarget = useFixedTabTarget(SIDE_CHATS_TAB);

  const [state, dispatch] = useReducer(reducer, threadId, initialState);
  const mountedRef = useRef(true);
  const loadSeqRef = useRef(0);
  const prevConnectionRef = useRef(connection);
  const promotedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (promotedTimerRef.current !== null) clearTimeout(promotedTimerRef.current);
    };
  }, []);

  if (tabTarget && tabTarget.sequence !== state.handledTargetSeq) {
    dispatch({ type: "target_received", sequence: tabTarget.sequence, target: tabTarget.target });
  }

  useEffect(() => {
    if (!tabTarget || tabTarget.sequence !== state.handledTargetSeq) return;
    const { kind } = tabTarget.target;
    tabTarget.clear();
    if (kind === "compose") textareaRef.current?.focus();
  }, [tabTarget, state.handledTargetSeq, textareaRef]);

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

  useEffect(() => {
    if (visible) void loadSideChats();
  }, [visible, loadSideChats]);

  useEffect(() => {
    const previous = prevConnectionRef.current;
    prevConnectionRef.current = connection;
    if (visible && connection === "connected" && previous !== "connected") {
      void loadSideChats();
    }
  }, [connection, visible, loadSideChats]);

  useRealtime(SIDE_CHATS_CHANNEL, (payload) => {
    if (!visible || !isSideChatSignal(payload) || payload.parentThreadId !== threadId) return;
    void loadSideChats();
  });

  const startSideChat = useCallback(
    async (questionText: string, quote?: string | null) => {
      const trimmed = questionText.trim();
      if (!trimmed) return;
      dispatch({ type: "create_started" });
      try {
        const result = await rpcRef.current.call("sideChatCreate", {
          parentThreadId: threadId,
          question: trimmed,
          ...(quote && quote.trim().length > 0 ? { quotedText: quote.trim() } : {}),
        });
        if (!mountedRef.current) return;
        const current = readCachedSideChats(threadId) ?? [];
        writeCachedSideChats(threadId, [
          result.sideChat,
          ...current.filter((item) => item.id !== result.sideChat.id),
        ]);
        dispatch({ type: "create_succeeded", sideChat: result.sideChat });
      } catch (reason) {
        if (!mountedRef.current) return;
        dispatch({
          type: "create_failed",
          message: errorMessage(reason, "Could not start side chat."),
        });
      }
    },
    [threadId],
  );

  useEffect(() => {
    if (!state.pendingCreateTarget) return;
    const target = state.pendingCreateTarget;
    queueMicrotask(() => {
      if (!mountedRef.current) return;
      dispatch({ type: "pending_create_consumed" });
      void startSideChat(target.question, target.quotedText);
    });
  }, [state.pendingCreateTarget, startSideChat]);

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
    queueMicrotask(() => textareaRef.current?.focus());
  }, [textareaRef]);

  const selectChat = useCallback((chatId: string) => {
    dispatch({ type: "select_chat", chatId });
  }, []);

  const setDraft = useCallback((value: string) => {
    dispatch({ type: "draft_changed", value });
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
    openNewComposer,
    selectChat,
    setDraft,
    clearQuote,
    clearError,
    startSideChat,
    deleteChat,
    promoteToParent,
  };
}
