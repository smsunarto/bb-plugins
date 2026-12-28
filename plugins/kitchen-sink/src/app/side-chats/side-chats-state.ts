import type { SideChatSummary, SideChatTabTarget } from "../../shared/side-chats-core.ts";

/** The new side chat's composer, as opposed to an existing chat, which goes by its thread id. */
export const NEW_CHAT = "new";
/** Something the tab can draw: {@link NEW_CHAT} or a side chat's thread id. */
export type ViewId = string;

/**
 * What the tab is doing. `shown` is the view drawn on screen, null for a placeholder. It is not
 * always the one asked for: the next view loads unseen behind it and takes its place once its own
 * composer is drawn. Only `composing` with the composer shown, and `open`, take input.
 */
export type View =
  /** Which chats there are is not known yet. */
  | { phase: "loading" }
  /** A new side chat is being written. */
  | { phase: "composing"; shown: ViewId | null }
  /** The same, while a question is still on its way: {@link SideChatsState.creates}. */
  | { phase: "creating"; shown: ViewId | null }
  /** A chat was picked or just `created`, and its composer is not drawn yet. */
  | { phase: "opening"; chatId: string; shown: ViewId | null; created: boolean }
  | { phase: "open"; chatId: string };

/** The view asked for. */
export function wantedView(view: View): ViewId | null {
  if (view.phase === "loading") return null;
  return view.phase === "composing" || view.phase === "creating" ? NEW_CHAT : view.chatId;
}

/** The view on screen, null while there is none to draw. */
export function shownView(view: View): ViewId | null {
  if (view.phase === "loading") return null;
  return view.phase === "open" ? view.chatId : view.shown;
}

/** Whether a first question is still being sent, as far as its composer should tell. */
export function isStarting(view: View): boolean {
  return view.phase === "creating" || (view.phase === "opening" && view.created);
}

/** The view that takes input. While another one is on its way there is none. */
export function liveView(view: View): ViewId | null {
  if (view.phase === "open") return view.chatId;
  return view.phase === "composing" && view.shown === NEW_CHAT ? NEW_CHAT : null;
}

export interface SideChatsState {
  sideChats: SideChatSummary[];
  /**
   * Whether `sideChats` is the whole list: `read`, now or before. Until it is, the first read is
   * on its way, or `failed`, or being tried again. A failed refresh leaves it `read`.
   */
  list: "loading" | "failed" | "retrying" | "read";
  error: string | null;
  view: View;
  /** Questions on their way, from the composer or `/side`, whichever view is open meanwhile. */
  creates: number;
  /**
   * Moves focus into a view once it takes input. Set only by something the user did: bb treats
   * every change of a composer's focus request as one, so a view gets none otherwise.
   */
  focus: { view: ViewId; request: number } | null;
  focusCount: number;
  /** Changes when a composer that has sent its question must not be used again. */
  composerKey: number;
  /** Text waiting to go into the new side chat's composer, once that is on screen. */
  insertText: string | null;
  quotedText: string | null;
  promotingId: string | null;
  promotedId: string | null;
  deletingId: string | null;
  /** The last target acted on. bb numbers targets from 1 again once one is cleared, so two can share
   * a sequence. */
  handledTarget: SideChatTabTarget | null;
  pendingCreateTarget: Extract<SideChatTabTarget, { kind: "create" }> | null;
}

export type SideChatsAction =
  | { type: "list_loaded"; sideChats: SideChatSummary[] }
  | { type: "list_requested" }
  | { type: "list_failed"; message: string }
  | { type: "error_cleared" }
  /** `canCompose`: the composer has what it starts from. Without that a placeholder is shown. */
  | { type: "open_compose"; canCompose: boolean }
  | { type: "select_chat"; chatId: string }
  | { type: "view_ready"; view: ViewId }
  | { type: "text_inserted" }
  | { type: "quote_cleared" }
  | { type: "create_started"; canCompose: boolean }
  | {
      type: "create_succeeded";
      sideChat: SideChatSummary;
      quotedText: string | null;
      takeFocus: boolean;
    }
  | {
      type: "create_failed";
      message: string;
      /** A question that no composer holds. */
      question: string | null;
      canCompose: boolean;
      takeFocus: boolean;
    }
  | { type: "delete_started"; chatId: string }
  | { type: "delete_succeeded"; chatId: string }
  | { type: "delete_failed"; message: string }
  | { type: "promote_started"; chatId: string }
  | { type: "promote_succeeded"; chatId: string }
  | { type: "promote_badge_cleared" }
  | { type: "promote_failed"; message: string }
  | { type: "target_received"; target: SideChatTabTarget; canCompose: boolean }
  | { type: "pending_create_consumed" };

export function initialSideChatsState(cached: SideChatSummary[] | undefined): SideChatsState {
  return {
    sideChats: cached ?? [],
    list: cached ? "read" : "loading",
    error: null,
    view: cached ? firstView(cached) : { phase: "loading" },
    creates: 0,
    focus: null,
    focusCount: 0,
    composerKey: 0,
    insertText: null,
    quotedText: null,
    promotingId: null,
    promotedId: null,
    deletingId: null,
    handledTarget: null,
    pendingCreateTarget: null,
  };
}

function firstView(sideChats: readonly SideChatSummary[]): View {
  const first = sideChats[0];
  return first
    ? { phase: "opening", chatId: first.id, shown: null, created: false }
    : { phase: "composing", shown: null };
}

/** `state` with `sideChats` listed, moved on from any view whose chat is not among them. */
function withSideChats(state: SideChatsState, sideChats: SideChatSummary[]): SideChatsState {
  const { view } = state;
  const next = { ...state, sideChats };
  const gone = (id: ViewId | null) =>
    id !== null && id !== NEW_CHAT && !sideChats.some((chat) => chat.id === id);
  if (view.phase === "loading") return next;
  if (gone(wantedView(view))) {
    return sideChats.length > 0
      ? { ...next, view: firstView(sideChats) }
      : openComposer(next, shownView(view) === NEW_CHAT);
  }
  return view.phase !== "open" && gone(view.shown)
    ? { ...next, view: { ...view, shown: null } }
    : next;
}

function withFocus(state: SideChatsState, view: ViewId): SideChatsState {
  const request = state.focusCount + 1;
  return { ...state, focus: { view, request }, focusCount: request };
}

function openChat(state: SideChatsState, chatId: string, created = false): SideChatsState {
  const shown = shownView(state.view);
  return {
    ...state,
    view:
      shown === chatId ? { phase: "open", chatId } : { phase: "opening", chatId, shown, created },
  };
}

/** Takes no input while a question is on its way, so that no other can be sent over it. */
function openComposer(state: SideChatsState, canCompose: boolean): SideChatsState {
  const creating = state.creates > 0 || state.pendingCreateTarget !== null;
  const shown = canCompose ? shownView(state.view) : null;
  return {
    ...state,
    view: { phase: creating ? "creating" : "composing", shown },
    // On its way out, the composer may have sent its question already.
    composerKey: state.composerKey + (state.view.phase === "opening" && shown === NEW_CHAT ? 1 : 0),
  };
}

function joinText(first: string | null, second: string | null): string | null {
  return first && second ? `${first}\n\n${second}` : (second ?? first);
}

function applyTarget(
  state: SideChatsState,
  target: SideChatTabTarget,
  canCompose: boolean,
): SideChatsState {
  const base = { ...state, handledTarget: target, error: null };
  if (target.kind === "select") {
    return withFocus(openChat(base, target.sideChatThreadId), target.sideChatThreadId);
  }
  const quotedText = target.quotedText?.trim() || null;
  if (target.kind === "create") {
    return {
      ...openComposer({ ...base, pendingCreateTarget: target }, canCompose),
      quotedText,
    };
  }
  return {
    ...withFocus(openComposer(base, canCompose), NEW_CHAT),
    quotedText,
    insertText: joinText(state.insertText, target.question?.trim() || null),
  };
}

type ActionHandler<T extends SideChatsAction["type"]> = (
  state: SideChatsState,
  action: Extract<SideChatsAction, { type: T }>,
) => SideChatsState;

const ACTION_HANDLERS: { [T in SideChatsAction["type"]]: ActionHandler<T> } = {
  list_requested: (state) => (state.list === "failed" ? { ...state, list: "retrying" } : state),
  list_loaded: (state, { sideChats }) => {
    const next = { ...withSideChats(state, sideChats), list: "read" as const, error: null };
    return next.view.phase === "loading" ? { ...next, view: firstView(sideChats) } : next;
  },
  list_failed: (state, { message }) => ({
    ...state,
    // The list says itself that it was never read, with a way to try again.
    ...(state.list === "read" ? { error: message } : { list: "failed" }),
    view: state.view.phase === "loading" ? firstView([]) : state.view,
  }),
  error_cleared: (state) => ({ ...state, error: null }),
  open_compose: (state, { canCompose }) =>
    state.view.phase === "creating"
      ? state
      : withFocus({ ...openComposer(state, canCompose), error: null }, NEW_CHAT),
  select_chat: (state, { chatId }) =>
    withFocus({ ...openChat(state, chatId), error: null }, chatId),
  view_ready: (state, { view }) => {
    if (view !== wantedView(state.view) || view === shownView(state.view)) return state;
    if (state.view.phase === "opening") return { ...state, view: { phase: "open", chatId: view } };
    if (state.view.phase === "composing" || state.view.phase === "creating") {
      return { ...state, view: { ...state.view, shown: view } };
    }
    return state;
  },
  text_inserted: (state) => ({ ...state, insertText: null }),
  quote_cleared: (state) => ({ ...state, quotedText: null }),
  create_started: (state, { canCompose }) => ({
    ...openComposer({ ...state, creates: state.creates + 1 }, canCompose),
    error: null,
  }),
  create_succeeded: (state, { sideChat, quotedText, takeFocus }) => {
    const next: SideChatsState = {
      ...state,
      creates: state.creates - 1,
      sideChats: [sideChat, ...state.sideChats.filter((item) => item.id !== sideChat.id)],
      quotedText: state.quotedText === quotedText ? null : state.quotedText,
    };
    // The user went to another chat meanwhile, and stays there.
    if (state.view.phase !== "creating") return next;
    // Another question is waiting its turn, so this chat is listed but not opened.
    if (next.creates > 0) return { ...next, composerKey: state.composerKey + 1 };
    const opened = openChat(next, sideChat.id, true);
    return takeFocus ? withFocus(opened, sideChat.id) : { ...opened, focus: null };
  },
  create_failed: (state, { message, question, canCompose, takeFocus }) => {
    const next: SideChatsState = {
      ...state,
      creates: state.creates - 1,
      error: message,
      insertText: joinText(state.insertText, question),
    };
    if (state.view.phase !== "creating" || next.creates > 0) return next;
    const composing = openComposer(next, canCompose);
    return takeFocus ? withFocus(composing, NEW_CHAT) : { ...composing, focus: null };
  },
  delete_started: (state, { chatId }) => ({ ...state, deletingId: chatId, error: null }),
  delete_succeeded: (state, { chatId }) => ({
    ...withSideChats(
      state,
      state.sideChats.filter((item) => item.id !== chatId),
    ),
    deletingId: null,
  }),
  delete_failed: (state, { message }) => ({ ...state, deletingId: null, error: message }),
  promote_started: (state, { chatId }) => ({ ...state, promotingId: chatId, error: null }),
  promote_succeeded: (state, { chatId }) => ({ ...state, promotingId: null, promotedId: chatId }),
  promote_badge_cleared: (state) => ({ ...state, promotedId: null }),
  promote_failed: (state, { message }) => ({ ...state, promotingId: null, error: message }),
  target_received: (state, { target, canCompose }) => applyTarget(state, target, canCompose),
  pending_create_consumed: (state) => ({ ...state, pendingCreateTarget: null }),
};

export function sideChatsReducer(state: SideChatsState, action: SideChatsAction): SideChatsState {
  const handler = ACTION_HANDLERS[action.type] as (
    current: SideChatsState,
    next: SideChatsAction,
  ) => SideChatsState;
  return handler(state, action);
}
