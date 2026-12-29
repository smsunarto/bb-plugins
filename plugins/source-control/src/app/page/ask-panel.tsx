/**
 * Ask agent (board A2): a floating bb conversation about the open Change,
 * in the review page itself. Nothing mounts until the first open; after it
 * the panel and its ThreadChat stay mounted, hidden while closed, so the
 * conversation, scroll and composer text survive close and reopen. It is not
 * modal: the page stays usable behind it.
 */
import {
  experimental_VoiceInputTextarea as VoiceInputTextarea,
  experimental_useRpcKeyedQuery as useRpcKeyedQuery,
  experimental_useRpcMutation as useRpcMutation,
  ThreadChat,
  useBbNavigate,
} from "@get-bb/plugin-sdk/app";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  type RefObject,
} from "react";
import { sourceControlContract } from "../../contract/rpc.ts";
import type { ChangeKey } from "../../core/ids.ts";
import type { ChangeDetail } from "../../core/review.ts";
import { Button, CompactButton } from "@bb-plugins/ui/button";
import { useEscapeLayer } from "../escape.ts";
import { cx } from "../format.ts";
import { Hint, RETRY_ROW_CLASS, RetryButton } from "../ui.tsx";
import { Alert, AlertDescription } from "@bb-plugins/ui/alert";
import { Skeleton } from "@bb-plugins/ui/skeleton";
import { useIsPage, useKeyedFailure, useSettled } from "./hooks.ts";
import { BotIcon } from "./icons.tsx";

export { BotIcon };

/** Where the panel is opened from: the details' way back into it, or a diff line with its text. */
export type AskRequest = {
  trigger: HTMLElement | null;
  /** A question typed under a diff line: sent at once, naming the line. */
  line?: { path: string; line: number | null; old: boolean; text: string };
};

const AskContext = createContext<((request: AskRequest) => void) | null>(null);

/** Opens the Ask panel; null outside the review page. */
export function useAskAgent(): ((request: AskRequest) => void) | null {
  return useContext(AskContext);
}

/** The review page's openers, by Change: its tab in bb's sidebar is mounted outside `AskHost`. */
const pageOpeners = new Map<ChangeKey, (request: AskRequest) => void>();

/** Offers the page's opener to its sidebar tab while the page shows the Change. */
function usePageOpener(key: ChangeKey | null, open: (request: AskRequest) => void): void {
  const page = useIsPage();
  useEffect(() => {
    if (!page || !key) return;
    pageOpeners.set(key, open);
    return () => {
      if (pageOpeners.get(key) === open) pageOpeners.delete(key);
    };
  }, [page, key, open]);
}

/** Opens the Change's panel from beside its review as well as from inside it. */
export function useOpenAsk(key: ChangeKey): (request: AskRequest) => void {
  const inside = useAskAgent();
  return useCallback((request) => (inside ?? pageOpeners.get(key))?.(request), [inside, key]);
}

// ── Icons ──────────────────────────────────────────────────────────────

function OpenIcon() {
  return (
    <svg width="13" height="13" viewBox="0 0 12 12" aria-hidden>
      <path
        d="M3.5 8.5L8.5 3.5M4.5 3.5H8.5V7.5"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.3"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function CloseIcon() {
  return (
    <svg width="13" height="13" viewBox="0 0 14 14" aria-hidden>
      <path
        d="M3.5 3.5L10.5 10.5M10.5 3.5L3.5 10.5"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.3"
        strokeLinecap="round"
      />
    </svg>
  );
}

function SendIcon() {
  return (
    <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden>
      <path
        d="M6 10V2M2.5 5.5L6 2L9.5 5.5"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

// ── Drag ───────────────────────────────────────────────────────────────

/**
 * Drag by the header: the panel's and the page's rects are read once on
 * pointer down; each move only writes a transform. Listeners live on the
 * header for the drag alone, through pointer capture. Resets on phone mode
 * and re-clamps when the offsetParent or dialog resizes so the panel never
 * gets stranded off-screen.
 */
function useDrag(panel: RefObject<HTMLDialogElement | null>, enabled: boolean, open: boolean) {
  const offset = useRef({ x: 0, y: 0 });

  // Leaving desktop drag mode (switching to phone) resets any saved transform immediately.
  useLayoutEffect(() => {
    if (enabled) return;
    offset.current = { x: 0, y: 0 };
    panel.current?.style.removeProperty("transform");
  }, [enabled, panel]);

  // Re-clamp an active drag offset whenever the dialog's container or size shrinks.
  useEffect(() => {
    if (!enabled || !open || typeof ResizeObserver === "undefined") return;
    const node = panel.current;
    const page = node?.offsetParent;
    if (!node || !page) return;
    const clamp = () => {
      const current = offset.current;
      if (current.x === 0 && current.y === 0) return;
      const rect = node.getBoundingClientRect();
      const area = page.getBoundingClientRect();
      if (area.width <= 0 || area.height <= 0 || rect.width <= 0 || rect.height <= 0) return;
      let dx = 0;
      if (rect.left < area.left) dx = area.left - rect.left;
      else if (rect.right > area.right)
        dx = Math.max(area.left - rect.left, area.right - rect.right);
      let dy = 0;
      if (rect.top < area.top) dy = area.top - rect.top;
      else if (rect.bottom > area.bottom)
        dy = Math.max(area.top - rect.top, area.bottom - rect.bottom);
      if (dx === 0 && dy === 0) return;
      const next = { x: Math.round(current.x + dx), y: Math.round(current.y + dy) };
      offset.current = next;
      if (next.x === 0 && next.y === 0) node.style.removeProperty("transform");
      else node.style.transform = `translate(${next.x}px, ${next.y}px)`;
    };
    const observer = new ResizeObserver(clamp);
    observer.observe(page);
    observer.observe(node);
    return () => observer.disconnect();
  }, [enabled, open, panel]);

  return useCallback(
    (event: ReactPointerEvent<HTMLElement>) => {
      const node = event.currentTarget.closest("dialog");
      const page = node?.offsetParent;
      if (!enabled || !node || !page || event.button !== 0) return;
      if ((event.target as HTMLElement).closest("button")) return;
      const handle = event.currentTarget;
      const rect = node.getBoundingClientRect();
      const area = page.getBoundingClientRect();
      const from = { x: event.clientX, y: event.clientY };
      const at = offset.current;
      // How far the pointer may go each way with the panel still inside the page.
      const min = { x: from.x - (rect.left - area.left), y: from.y - (rect.top - area.top) };
      const max = {
        x: from.x + (area.right - rect.right),
        y: from.y + (area.bottom - rect.bottom),
      };
      handle.setPointerCapture(event.pointerId);
      event.preventDefault();
      const move = (next: PointerEvent) => {
        const x = Math.min(max.x, Math.max(min.x, next.clientX));
        const y = Math.min(max.y, Math.max(min.y, next.clientY));
        offset.current = { x: at.x + x - from.x, y: at.y + y - from.y };
        node.style.transform = `translate(${offset.current.x}px, ${offset.current.y}px)`;
      };
      const end = () => {
        handle.removeEventListener("pointermove", move);
        handle.removeEventListener("pointerup", end);
        handle.removeEventListener("pointercancel", end);
      };
      handle.addEventListener("pointermove", move);
      handle.addEventListener("pointerup", end);
      handle.addEventListener("pointercancel", end);
    },
    [enabled],
  );
}

// ── Panel ──────────────────────────────────────────────────────────────

type Ready = Extract<ChangeDetail, { state: "change" }>;

/**
 * Below bb's `md` breakpoint the composer's context row renders no segments,
 * only the inherited permission label and the context meter, as a half-empty
 * strip above the input. bb's own phone thread page drops that row; so does
 * this panel. The Ask thread's permission mode is fixed by the plugin. The
 * row is bb's `div`; naming the tag keeps the rule out of the universal
 * bucket bb's style recalculation matches against every element.
 */
const PHONE_CHAT = "[&_div[data-follow-up-composer-footer]]:hidden";

/** Why questions cannot be sent now, or null. */
function unavailable(detail: Ready | null): string | null {
  const problem = detail?.problem;
  if (problem?.kind !== "host-offline" || detail?.revision?.source.kind !== "host") return null;
  return `${problem.host} is not answering, so questions wait until it is back.`;
}

/** Before the Ask thread exists: a plain composer whose first send forks it. */
function FirstQuestion({
  text,
  onText,
  onSend,
  sending,
  blocked,
  focus,
}: {
  text: string;
  onText(text: string): void;
  onSend(text: string): Promise<boolean>;
  sending: boolean;
  blocked: boolean;
  focus: { readonly current: HTMLTextAreaElement | null };
}) {
  const [voice, setVoice] = useState(false);
  const body = text.trim();
  const canSend = body.length > 0 && !sending && !blocked && !voice;
  const submit = () => {
    if (!canSend) return;
    void onSend(body).then((sent) => {
      if (sent) onText("");
      return sent;
    });
  };
  const onKeyDown = (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      submit();
    }
  };
  return (
    <div className="flex min-h-0 flex-1 flex-col justify-end gap-3 px-3 pb-3">
      <p className="m-0 px-1 text-[13px] leading-5 text-muted-foreground">
        Ask about this change. The agent reads it where it lives and answers here.
      </p>
      <div className="flex flex-col gap-3 rounded-xl bg-surface-raised p-3">
        <VoiceInputTextarea
          ref={focus}
          value={text}
          onValueChange={onText}
          onVoiceInputActiveChange={setVoice}
          onKeyDown={onKeyDown}
          rows={2}
          aria-label="Question"
          placeholder="Ask anything."
          className="w-full min-w-0 resize-none border-0 bg-transparent p-0 font-sans text-[13px] leading-5 text-foreground outline-none placeholder:text-(--tertiary-foreground) max-md:pointer-coarse:text-base"
        />
        <div className="flex items-center justify-end">
          <Button
            size="icon-xs"
            variant="default"
            aria-label="Send question"
            disabled={!canSend}
            onClick={submit}
            className="rounded-full disabled:opacity-40"
          >
            <SendIcon />
          </Button>
        </div>
      </div>
    </div>
  );
}

const IN_PANEL_POPUP = "[role=listbox], [role=menu], [data-radix-popper-content-wrapper]";

/** Whether ThreadChat currently holds an inline popup (slash/mention menu) inside the Ask panel. */
function hasOpenPanelPopup(node: Element | null): boolean {
  if (!node) return false;
  for (const el of node.querySelectorAll(IN_PANEL_POPUP)) {
    if (el.querySelector("[role=tooltip]")) continue;
    return true;
  }
  return false;
}

/** Tracks inline ThreadChat popups inside `panelRef` so Escape dismisses them before closing AskPanel. */
function usePanelPopupOpen(panelRef: RefObject<HTMLDialogElement | null>, open: boolean): boolean {
  const [popupOpen, setPopupOpen] = useState(false);
  useEffect(() => {
    const node = panelRef.current;
    if (!open || !node || typeof MutationObserver === "undefined") {
      setPopupOpen(false);
      return;
    }
    const sync = () => setPopupOpen(hasOpenPanelPopup(node));
    sync();
    const observer = new MutationObserver(sync);
    observer.observe(node, { childList: true, subtree: true });
    return () => observer.disconnect();
  }, [open, panelRef]);
  return popupOpen;
}

function AskHeader({
  title,
  subtitle,
  phone,
  canOpenFull,
  onPointerDown,
  onOpenFull,
  onClose,
}: {
  title: string;
  subtitle: string;
  phone: boolean;
  canOpenFull: boolean;
  onPointerDown: (event: ReactPointerEvent<HTMLElement>) => void;
  onOpenFull: () => void;
  onClose: () => void;
}) {
  return (
    <div
      onPointerDown={onPointerDown}
      className={cx(
        "flex h-10 max-md:pointer-coarse:h-12 shrink-0 touch-none items-center gap-2 border-b border-solid border-border-hairline ps-3 pe-2 select-none",
        !phone && "cursor-grab active:cursor-grabbing",
      )}
    >
      <span className="shrink-0 text-muted-foreground">
        <BotIcon />
      </span>
      <div className="flex min-w-0 flex-1 items-baseline gap-2">
        <span
          className={cx(
            "min-w-0 truncate text-[13px] leading-5 font-semibold text-foreground",
            subtitle ? "max-w-[65%] shrink" : "flex-1",
          )}
          title={title}
        >
          {title}
        </span>
        {subtitle ? (
          <span
            className="min-w-0 flex-1 truncate text-xs leading-4 text-muted-foreground"
            title={subtitle}
          >
            {subtitle}
          </span>
        ) : null}
      </div>
      <div className="flex shrink-0 items-center gap-1">
        <Hint label="Open as full thread">
          <CompactButton
            variant="ghost"
            size="icon-xs"
            tone="muted"
            aria-label="Open as full thread"
            className="max-md:pointer-coarse:size-11"
            disabled={!canOpenFull}
            onClick={onOpenFull}
          >
            <OpenIcon />
          </CompactButton>
        </Hint>
        <Hint label="Close">
          <CompactButton
            variant="ghost"
            size="icon-xs"
            tone="muted"
            aria-label="Close"
            className="max-md:pointer-coarse:size-11"
            onClick={onClose}
          >
            <CloseIcon />
          </CompactButton>
        </Hint>
      </div>
    </div>
  );
}

type Asked = {
  threadId: string | null;
  reading: boolean;
  failed: boolean;
  /** Reads it again, after a read that failed. */
  retry: (() => void) | null;
};

/** The body, once bb knows which one it is; over it, that it could not be read. */
function AskBody({
  asked: { reading, failed, retry },
  children,
}: {
  asked: Asked;
  children: ReactNode;
}) {
  if (reading)
    return (
      <div
        aria-busy="true"
        aria-label="Reading the conversation"
        className="flex min-h-0 flex-1 flex-col justify-end gap-3 px-3 pb-3"
      >
        <Skeleton className="h-3 w-2/3" />
        <Skeleton className="h-3 w-1/2" />
        <Skeleton className="h-22 rounded-xl" />
      </div>
    );
  return (
    <>
      {retry ? (
        <Alert
          variant={failed ? "warning" : "default"}
          className={cx("mx-3 mt-2 w-auto shrink-0", RETRY_ROW_CLASS)}
        >
          <AlertDescription className="flex min-w-0 items-center gap-2">
            <span className="min-w-0 truncate">
              {failed ? "Couldn't read earlier questions." : "Reading earlier questions…"}
            </span>
            <RetryButton pending={!failed} onClick={retry} />
          </AlertDescription>
        </Alert>
      ) : null}
      {children}
    </>
  );
}

function AskPanel({
  changeKey,
  open,
  phone,
  opens,
  asked,
  sending,
  error,
  draft,
  onDraft,
  onSend,
  onClose,
  panelRef,
}: {
  changeKey: ChangeKey;
  open: boolean;
  /** Times the panel was opened: each asks ThreadChat to focus its composer. */
  opens: number;
  phone: boolean;
  asked: Asked;
  sending: boolean;
  error: string | null;
  draft: string;
  onDraft(text: string): void;
  onSend(text: string): Promise<boolean>;
  onClose(): void;
  panelRef: RefObject<HTMLDialogElement | null>;
}) {
  const { threadId, reading } = asked;
  const textarea = useRef<HTMLTextAreaElement>(null);
  const query = useRpcKeyedQuery({
    contract: sourceControlContract,
    method: "changeDetail",
    keys: [changeKey],
  });
  const found = query.data?.[changeKey];
  const detail = found?.state === "change" ? found : null;
  const blocked = unavailable(detail);
  const navigate = useBbNavigate();
  const full = useRpcMutation({ contract: sourceControlContract, method: "openAskAsThread" });
  const [fullErrors, setFullErrors] = useState<Readonly<Record<string, string | null>>>({});
  const activeKey = useRef(changeKey);
  useLayoutEffect(() => {
    activeKey.current = changeKey;
  });
  const onPointerDown = useDrag(panelRef, !phone, open);
  const popupOpen = usePanelPopupOpen(panelRef, open);

  // Opening moves focus to the composer: the thread's through `opens`, or the first question's.
  // Until one is drawn the panel holds it, so Escape closes the panel. Only opening does this:
  // a step to another Change leaves focus where the reader has it.
  const focused = useRef(0);
  useLayoutEffect(() => {
    if (!open || focused.current === opens) return;
    if (reading) return panelRef.current?.focus();
    focused.current = opens;
    if (!threadId) textarea.current?.focus();
  }, [open, opens, threadId, reading, panelRef]);

  const onEscape = useCallback(() => {
    if (hasOpenPanelPopup(panelRef.current)) return;
    onClose();
  }, [onClose, panelRef]);

  // Escape closes the panel before bb's own Escape ("Back to app") sees it,
  // unless ThreadChat currently has an inline popup open inside the panel.
  useEscapeLayer(panelRef, onEscape, { open: open && !popupOpen });

  const openFull = async () => {
    if (!threadId) return;
    const targetKey = changeKey;
    setFullErrors((prev) => (prev[targetKey] ? { ...prev, [targetKey]: null } : prev));
    try {
      const result = await full.mutate({ key: targetKey });
      if (result.ok) {
        if (activeKey.current === targetKey) navigate.toThread(result.threadId);
      } else {
        setFullErrors((prev) => ({ ...prev, [targetKey]: result.message }));
      }
    } catch (reason) {
      const message = reason instanceof Error ? reason.message : "Couldn't open the thread.";
      setFullErrors((prev) => ({ ...prev, [targetKey]: message }));
    }
  };

  const fullPending = full.pendingInputs.some((input) => input.key === changeKey);
  const fullError = fullErrors[changeKey] ?? null;
  const row = detail?.row;
  const targetLabel = row ? (row.number ? `#${row.number}` : row.branch) : null;
  const title = targetLabel ? `Ask about ${targetLabel}` : "Ask agent";
  const subtitle = row?.title ?? "";
  const problem = error ?? fullError;
  return (
    <dialog
      ref={panelRef}
      open={open}
      tabIndex={-1}
      aria-label={title}
      data-testid="sc-ask-panel"
      className={cx(
        "absolute inset-auto z-20 m-0 flex-col overflow-clip rounded-xl border border-solid border-border bg-popover p-0 text-foreground shadow-xl outline-none open:flex",
        phone
          ? "inset-x-3 bottom-[max(1rem,var(--bb-panel-bottom-inset,var(--plugin-page-bottom-inset,env(safe-area-inset-bottom,0px))))] h-[min(560px,calc(100%-2rem))] w-auto max-w-none"
          : "right-6 bottom-6 h-[min(560px,calc(100%-48px))] w-[min(392px,calc(100%-32px))]",
      )}
    >
      <AskHeader
        title={title}
        subtitle={subtitle}
        phone={phone}
        canOpenFull={Boolean(threadId) && !fullPending}
        onPointerDown={onPointerDown}
        onOpenFull={() => void openFull()}
        onClose={onClose}
      />
      {blocked ? (
        <output
          data-testid="sc-ask-offline"
          className="flex shrink-0 items-center gap-2 border-b border-solid border-border-hairline bg-surface-recessed px-3 py-2 text-xs leading-4 text-muted-foreground"
        >
          <span className="size-1.5 shrink-0 rounded-full bg-warning" aria-hidden />
          {blocked}
        </output>
      ) : null}
      {problem ? (
        <Alert variant="warning" className="mx-3 mt-2 w-auto shrink-0">
          <AlertDescription>{problem}</AlertDescription>
        </Alert>
      ) : null}
      <AskBody asked={asked}>
        {threadId ? (
          <ThreadChat
            threadId={threadId}
            variant="compact"
            focusRequest={opens}
            className={cx("min-h-0 flex-1", phone && PHONE_CHAT)}
          />
        ) : (
          <FirstQuestion
            key={changeKey}
            text={draft}
            onText={onDraft}
            onSend={onSend}
            sending={sending}
            blocked={blocked !== null}
            focus={textarea}
          />
        )}
      </AskBody>
    </dialog>
  );
}

/** The Change's conversation, read once the panel has been opened. */
function useAsked(
  key: ChangeKey | null,
  enabled: boolean,
  /** Threads a question made, by Change, before the stored read catches up. */
  made: Readonly<Record<string, string>>,
): Asked {
  const query = useRpcKeyedQuery({
    contract: sourceControlContract,
    method: "askForChange",
    keys: key ? [key] : [],
    enabled,
  });
  const answer = key ? query.data?.[key] : undefined;
  const threadId = answer?.threadId ?? (key && made[key]) ?? null;
  const failed = useKeyedFailure(query, enabled ? key : null) !== null;
  const settled = useSettled(key, answer !== undefined || failed);
  return {
    threadId,
    reading: !settled && !threadId,
    failed,
    // A question still sends after a failure: the server adds it to any conversation there is.
    retry: settled && !answer && !threadId ? () => void query.refetch() : null,
  };
}

// ── Host ───────────────────────────────────────────────────────────────

/**
 * Gives the page `useAskAgent` and draws the panel once it has been opened.
 * It sits outside the per-Change view, so switching Change keeps it mounted.
 */
export function AskHost({
  changeKey,
  phone,
  children,
}: {
  changeKey: ChangeKey | null;
  phone: boolean;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const [opens, setOpens] = useState(0);
  const mounted = opens > 0;
  const [shown, setShown] = useState<ChangeKey | null>(changeKey);
  if (changeKey && changeKey !== shown) setShown(changeKey);
  if (!changeKey && open) setOpen(false);
  const trigger = useRef<HTMLElement | null>(null);
  const panelRef = useRef<HTMLDialogElement>(null);
  // Typed first questions, by Change, for this page's life.
  const [drafts, setDrafts] = useState<Readonly<Record<string, string>>>({});
  // Threads a question made, by Change, before the stored read catches up.
  const [made, setMade] = useState<Record<string, string>>({});
  // In-flight counts and errors scoped by ChangeKey so switching Changes never bleeds state.
  const [sendingCounts, setSendingCounts] = useState<Readonly<Record<string, number>>>({});
  const [errors, setErrors] = useState<Readonly<Record<string, string | null>>>({});
  const mutation = useRpcMutation({ contract: sourceControlContract, method: "ask" });
  const mutate = useRef(mutation.mutate);
  useLayoutEffect(() => {
    mutate.current = mutation.mutate;
  });

  const send = useCallback(
    async (
      key: ChangeKey,
      question: { text: string; path?: string; line?: number; old?: boolean },
    ) => {
      setSendingCounts((prev) => ({ ...prev, [key]: (prev[key] ?? 0) + 1 }));
      setErrors((prev) => (prev[key] ? { ...prev, [key]: null } : prev));
      try {
        const result = await mutate.current({ key, ...question });
        if (!result.ok) {
          setErrors((prev) => ({ ...prev, [key]: result.message }));
          return false;
        }
        setMade((before) =>
          before[key] === result.threadId ? before : { ...before, [key]: result.threadId },
        );
        return true;
      } catch (reason) {
        const message = reason instanceof Error ? reason.message : "Couldn't send the question.";
        setErrors((prev) => ({ ...prev, [key]: message }));
        return false;
      } finally {
        setSendingCounts((prev) => {
          const remaining = (prev[key] ?? 1) - 1;
          if (remaining <= 0) {
            const { [key]: _, ...rest } = prev;
            return rest;
          }
          return { ...prev, [key]: remaining };
        });
      }
    },
    [],
  );

  const openAsk = useCallback(
    (request: AskRequest) => {
      if (!changeKey) return;
      const targetKey = changeKey;
      trigger.current = request.trigger;
      setOpens((count) => count + 1);
      setOpen(true);
      const { line } = request;
      if (line) {
        void send(targetKey, {
          text: line.text,
          path: line.path,
          ...(line.line ? { line: line.line, old: line.old } : {}),
        }).then((sent) => {
          if (!sent) {
            // Seed the failed line question into FirstQuestion so the typed text is never lost.
            setDrafts((prev) => {
              const existing = prev[targetKey]?.trim();
              const next = existing ? `${existing}\n\n${line.text}` : line.text;
              return { ...prev, [targetKey]: next };
            });
          }
          return sent;
        });
      }
    },
    [changeKey, send],
  );

  const close = useCallback(() => {
    setOpen(false);
    const back = trigger.current;
    if (back?.isConnected) {
      back.focus();
      return;
    }
    // Ask-from-line unmounts its composer trigger; focus goes back to the review it was asked in.
    panelRef.current?.closest<HTMLElement>("[data-testid=sc-review-page]")?.focus();
  }, []);

  const asked = useAsked(shown, mounted, made);
  const onDraft = useCallback(
    (text: string) => {
      if (!shown) return;
      setDrafts((prev) => (prev[shown] === text ? prev : { ...prev, [shown]: text }));
    },
    [shown],
  );
  const onSend = useCallback(
    (text: string) => (shown ? send(shown, { text }) : Promise.resolve(false)),
    [shown, send],
  );
  const value = useMemo(() => (changeKey ? openAsk : null), [changeKey, openAsk]);
  usePageOpener(changeKey, openAsk);
  return (
    <AskContext.Provider value={value}>
      {children}
      {mounted && shown ? (
        <AskPanel
          panelRef={panelRef}
          changeKey={shown}
          open={open}
          opens={opens}
          phone={phone}
          asked={asked}
          sending={(sendingCounts[shown] ?? 0) > 0}
          error={errors[shown] ?? null}
          draft={drafts[shown] ?? ""}
          onDraft={onDraft}
          onSend={onSend}
          onClose={close}
        />
      ) : null}
    </AskContext.Provider>
  );
}
