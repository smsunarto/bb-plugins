/**
 * What an opened row shows under its title: the facts worth knowing before an answer, the
 * item's own text, and every way to answer it.
 */
import { useBbNavigate, useSdk } from "@get-bb/plugin-sdk/app";
import { Alert, AlertDescription } from "@bb-plugins/ui/alert";
import { useMediaQuery } from "@bb-plugins/ui/hooks/use-media-query";
import { Icon } from "@bb-plugins/ui/icon";
import { cn } from "@bb-plugins/ui/utils";
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefCallback,
} from "react";
import { beforeImages, hasImages } from "../contract/item-images.ts";
import {
  age,
  isNote,
  type AskItem,
  type BlockedItem,
  type NoteItem,
  type QueueItem,
} from "../contract/queue.ts";
import { buildReviewLink } from "../contract/ship.ts";
import type { SendShip } from "./ship-check.ts";
import { openTitle, taskLink } from "../contract/task-url.ts";
import {
  BrowserPreview,
  itemBrowser,
  useReopen,
  useSessionState,
  useSplitLayoutReader,
} from "./banner-actions.tsx";
import { BannerButton, DismissButton, type Press } from "./banner-dismiss.tsx";
import { GuidedSteps, isStepsAsk } from "./banner-steps.tsx";
import {
  FOCUS_OUTLINE,
  IN_VIEW,
  LINK_REACH,
  LINK_ROOM,
  PROSE,
  useDisclosureToggle,
} from "./banner-tokens.ts";
import {
  ActionButton,
  bannerKind,
  bannerTitle,
  isPlanAsk,
  itemActions,
  ItemAnswerEditor,
  RelatedNotes,
  useItemCommands,
  answerKey,
  useOpenShip,
  useShipAskReview,
  type Action,
} from "./item-controls.tsx";
import { ItemText } from "./item-text.tsx";
import { useOtherDraft } from "./other-drafts.ts";
import { useDropEarly } from "./loading.tsx";
import { usePlanTab } from "./plan-tab-id.ts";
import { plural } from "./rpc-hooks.ts";
import { isShipAsk, ShipFacts, ShipLinks, ShipTrouble } from "./ship-ask.tsx";
import { ReviewLinkItem } from "./ship-links-card.tsx";
import { SnoozeMenu } from "./snooze.tsx";
import { TaskUrlLink } from "./task-url-link.tsx";

/** What an opened row keeps while its answer is on the way: a refused one opens again with it. */
type ItemUi = {
  /** The answer box is open; its text is the item's shared draft (see other-drafts.ts). */
  editing: boolean;
  error: string | null;
  /** What came of a direct action, such as a sent reopen request. */
  note: string | null;
};
const CLOSED_UI: ItemUi = { editing: false, error: null, note: null };

/**
 * The open row's state, keyed to its item so a late reply never lands on another. An error that
 * comes once another row is open, or while its list is not `onShow`, goes to `onLate` too.
 */
export function useItemUi(key: string | null, onLate?: (error: string) => void, onShow = true) {
  const [state, setState] = useState(() => ({ key, ui: CLOSED_UI }));
  if (state.key !== key) setState({ key, ui: CLOSED_UI });
  const shown = useRef<string | null>(null);
  useEffect(() => {
    shown.current = onShow ? key : null;
  });
  const patch = useCallback(
    (change: Partial<ItemUi>) => {
      setState((cur) => (cur.key === key ? { key, ui: { ...cur.ui, ...change } } : cur));
      if (change.error && shown.current !== key) onLate?.(change.error);
    },
    [key, onLate],
  );
  return { ui: state.key === key ? state.ui : CLOSED_UI, patch };
}

export type OpenItemProps = {
  captainId: string;
  item: QueueItem;
  now: number;
  root: HTMLElement | null;
  state: ReturnType<typeof useItemUi>;
  /** The task's page, for an item that carries no link of its own. */
  taskUrlOf: (key: string) => string | null | undefined;
  onSeen: (item: QueueItem) => void;
  onDismiss: (item: QueueItem, press?: Press) => void;
  /** Tells of what the item itself no longer shows. */
  onNotice?: (message: string) => void;
  /** The server holds this answer; the refreshed list may still be on its way. */
  onAnswered: (askId: string, answer: string) => void;
  focusReturnRef: RefCallback<HTMLElement>;
  /** What a press on Ship does; a plan has none. */
  onShip?: SendShip;
};

/** Everything an opened item can do, and what came of it. */
function useOpenItem(props: Omit<OpenItemProps, "onDismiss">) {
  const { captainId, item, root, state, onAnswered, onNotice } = props;
  const { patch } = state;
  const navigate = useBbNavigate();
  const sdk = useSdk();
  const [draft, setDraft] = useOtherDraft(captainId, item.key);
  const setError = (error: string | null) => patch({ error });
  const commands = useItemCommands(captainId, item.key, root, setError, onNotice);
  const send = async (askId: string, text: string, feedback?: string) => {
    if (!(await commands.answer(askId, text, feedback))) return;
    onAnswered(askId, text);
    setDraft(null);
    patch({ editing: false });
  };
  const ship = useOpenShip(captainId, item, props.onShip);
  const { review } = ship;
  const browser = itemBrowser(item);
  const session = useSessionState(browser);
  const tell = (note: string) => patch({ note, error: null });
  const reopen = useReopen(captainId, browser, tell, (error) => patch({ error, note: null }));
  const layout = useSplitLayoutReader();
  /** Cancel gives focus back to the button that opened the box. */
  const returnFocus = useRef(false);
  const opener = useCallback((node: HTMLButtonElement | null) => {
    if (node === null || !returnFocus.current) return;
    returnFocus.current = false;
    node.focus();
  }, []);
  const write = (text?: string) => {
    setDraft(text ?? draft ?? "");
    patch({ editing: true });
  };
  return {
    commands,
    draft,
    setDraft,
    setError,
    review,
    session,
    opener,
    write,
    cancelWriting: () => {
      returnFocus.current = true;
      // What to change before a ship stays as typed; every other box starts afresh.
      if (!isShipAsk(item)) setDraft(null);
      patch({ editing: false });
    },
    ship,
    send,
    actions: itemActions(item, {
      ...commands,
      navigate,
      sdk,
      ship,
      requestChanges: () => write(),
      captainId,
      root,
      layout,
      session,
      tell,
      reopen,
    }),
  };
}
type OpenModel = ReturnType<typeof useOpenItem>;

/** The few words that tell an item's own buttons from its neighbours'. */
export const nameOf = (item: QueueItem) => item.task ?? bannerTitle(item);

/** Under the title, the row's own indent: everything else lines up with the title. */
const INDENT = "ps-9.5 pe-3.5 @max-lg:ps-3.5";

type ModelProps = Omit<OpenItemProps, "onDismiss"> & { model: OpenModel };
type BodyProps = OpenItemProps & { model: OpenModel };

export function OpenItem(props: OpenItemProps) {
  const { item } = props;
  const model = useOpenItem(props);
  return isPlanAsk(item) && item.detail ? (
    <OpenPlan {...props} item={item} model={model} />
  ) : (
    <OpenAny {...props} model={model} />
  );
}

function OpenAny(props: BodyProps) {
  const { captainId, item, model, onSeen, onDismiss, onNotice, onAnswered } = props;
  const { review, commands, setError, session } = model;
  const plan = item.kind === "blocked" ? (item.plan ?? null) : null;
  const text = item.kind === "blocked" ? plan : item.detail;
  const ship = item.kind === "ask" && isShipAsk(item) ? item : null;
  const browser = itemBrowser(item);
  return (
    <Layout
      {...props}
      answers={isStepsAsk(item) ? null : <Answers {...props} model={model} ship={ship} />}
      links={ship ? <ShipLinks captainId={captainId} item={ship} review={review} /> : null}
    >
      {ship ? <ShipTrouble lines {...model.ship} item={ship} /> : null}
      {item.kind === "blocked" && (item.secret || item.sudo) ? <FormRequest item={item} /> : null}
      {text ? (
        <LongText
          captainId={captainId}
          content={text}
          root={props.root}
          onOpen={() => onSeen(item)}
        />
      ) : null}
      {plan ? (
        <p data-captain-prose="" className="m-0 text-xs text-muted-foreground">
          Approve or revise it in the thread’s own plan form; Captain never answers it.
        </p>
      ) : null}
      {browser ? (
        <BrowserSession
          browser={browser}
          ended={session.state === "ended"}
          unchecked={session.unchecked}
          own={browser.threadId === captainId}
        />
      ) : null}
      <RelatedNotes captainId={captainId} item={item} dismiss={onDismiss} />
      {isStepsAsk(item) ? (
        <GuidedSteps
          item={item}
          later={commands.later}
          captainId={captainId}
          home={props.root}
          onError={setError}
          onWarning={onNotice}
          onAnswered={onAnswered}
          banner={{
            dismiss: <Away {...props} quiet className="-ms-1.5" />,
            feedback: <Feedback ui={props.state.ui} />,
          }}
        />
      ) : null}
    </Layout>
  );
}

/** The browser an item waits in: its live view where it has one, and word of its end. */
function BrowserSession(props: {
  browser: NonNullable<ReturnType<typeof itemBrowser>>;
  ended: boolean;
  /** Not known to be open, because bb reconnects. */
  unchecked: boolean;
  /** The Captain's own, rather than its crew's. */
  own: boolean;
}) {
  const { browser, ended, unchecked, own } = props;
  // A phone starts with the live view folded, so the answers stay in view.
  const compact = useMediaQuery("(max-width: 639px), (pointer: coarse)");
  return (
    <>
      {/* Above the view, as the answers can stay in front of what is under it. */}
      {unchecked ? (
        <output data-captain-prose="" className="block text-xs text-muted-foreground">
          bb is reconnecting, so it is not known if the browser session is still open.
        </output>
      ) : null}
      {browser.backend === "local" ? (
        <BrowserPreview key={browser.sessionId} session={browser} ended={ended} compact={compact} />
      ) : null}
      {ended ? (
        <output data-captain-prose="" className="block text-xs text-muted-foreground">
          The browser session ended{own ? "." : "; ask the crew to reopen it."}
        </output>
      ) : null}
    </>
  );
}

/** A plan, whole in the side panel where there is one; the answers stay here either way. */
function OpenPlan(props: BodyProps & { item: AskItem }) {
  const { captainId, item, root, model, onSeen, onDismiss } = props;
  const tab = usePlanTab(item.id);
  const [whole, setWhole] = useState(false);
  const { start, images } = useMemo(
    () => beforeImages(item.detail, captainId),
    [item.detail, captainId],
  );
  const read = (
    <BannerButton
      action
      size="sm"
      tone="muted"
      className={cn(ANSWER, "max-sm:w-full")}
      // No side panel here: the banner itself shows it whole.
      onClick={() => (tab.showing ? tab.close() : tab.open() || setWhole(true))}
    >
      <Icon name="FileText" aria-hidden data-icon="inline-start" className="size-3.5!" />
      {tab.showing ? "Close plan" : "Read plan"}
    </BannerButton>
  );
  return (
    <Layout
      {...props}
      answers={
        <PlanButtons {...props} model={model} dismiss={<Away {...props} fits={WIDE} />}>
          {read}
        </PlanButtons>
      }
      links={read}
    >
      {tab.showing || (start === "" && !whole) ? null : (
        <LongText
          captainId={captainId}
          content={whole ? item.detail : start}
          root={root}
          onOpen={() => onSeen(item)}
          open={whole}
          setOpen={setWhole}
        />
      )}
      {tab.showing || whole || images === 0 ? null : (
        <p className="m-0 truncate text-xs text-muted-foreground">
          The plan goes on with {plural(images, "image")}
        </p>
      )}
      <RelatedNotes captainId={captainId} item={item} dismiss={onDismiss} />
    </Layout>
  );
}

/** What there is to read, then the answers, which stay in reach however long the text is. */
function Layout(props: FooterProps & { children: ReactNode }) {
  return (
    <div className="flex min-w-0 flex-col gap-3 pb-3.5 text-sm">
      <div className={cn(INDENT, "flex min-w-0 flex-col gap-3 empty:hidden")}>{props.children}</div>
      <Footer
        {...props}
        className={cn(
          INDENT,
          IN_VIEW,
          // The narrowest phones need more of their width for the answers' words.
          "@max-[21.5rem]:px-1.5",
        )}
      />
    </div>
  );
}

type FooterProps = ModelProps & {
  answers: ReactNode;
  /** What the answer is about, kept under the box it is typed in. The answers hold it otherwise. */
  links?: ReactNode;
  className?: string;
};

/** The answers, or the box an answer is typed in, and what came of the last one. */
function Footer(props: FooterProps) {
  const { item, model, state, focusReturnRef, answers, links = null, className } = props;
  const { ui } = state;
  const { commands, draft, setDraft, cancelWriting, send } = model;
  const editing = ui.editing && item.kind === "ask";
  // Guided steps have their own buttons, with what came of these under them.
  if (answers === null && !editing) return null;
  return (
    <div data-captain-answers="" className={cn("flex min-w-0 flex-col gap-2", className)}>
      {editing ? (
        <div ref={focusReturnRef} className="min-w-0">
          <ItemAnswerEditor
            item={item}
            value={draft ?? ""}
            pending={commands.pending}
            onChange={setDraft}
            onCancel={cancelWriting}
            onSend={(answer, feedback) => send(item.id, answer, feedback)}
          />
          {links === null ? null : (
            <div className="-mx-3 flex min-w-0 items-center @max-lg:justify-between @max-[21.5rem]:-mx-1.5">
              {links}
            </div>
          )}
        </div>
      ) : (
        answers
      )}
      <Feedback ui={ui} />
    </div>
  );
}

/** What came of the last answer or action. */
function Feedback({ ui }: { ui: ItemUi }) {
  const said = ui.error ?? ui.note;
  return said === null ? null : (
    <Alert variant={ui.error ? "destructive" : undefined} role="none" className="min-w-0">
      <AlertDescription className="break-words">{said}</AlertDescription>
    </Alert>
  );
}

/** A plan's answers alone, for the Plan tab where it covers the banner. */
export function PlanAnswers(
  props: Omit<OpenItemProps, "onDismiss"> & { item: AskItem; className?: string },
) {
  const model = useOpenItem(props);
  // The banner looks at where its buttons stand; here the box moves them as it opens or closes.
  const dropEarly = useDropEarly(String(props.state.ui.editing));
  return (
    <div className="contents" onClickCapture={dropEarly}>
      <Footer {...props} model={model} answers={<PlanButtons {...props} model={model} />} />
    </div>
  );
}

/** The line under the title: the task, then what there is to know at a glance. */
export function OpenMeta({
  captainId,
  item,
  now,
  taskUrlOf,
}: Pick<OpenItemProps, "captainId" | "item" | "now" | "taskUrlOf">) {
  const { review } = useShipAskReview(captainId, item);
  const own = "taskUrl" in item ? item.taskUrl : undefined;
  const href = item.task
    ? taskLink(item.task, own === undefined ? taskUrlOf(item.task) : own)
    : null;
  const keyClass = "min-w-0 max-w-2/5 truncate font-mono text-2xs";
  return (
    <div
      data-testid="captain-meta"
      className={cn(
        // Where the closed row has its task, so nothing on these two lines moves as it opens.
        "flex min-h-5 min-w-0 items-center gap-3 ps-9.5 pe-3.5 text-xs text-muted-foreground",
        href !== null && LINK_ROOM,
      )}
    >
      {item.task === null ? null : href === null ? (
        <span data-testid="captain-task-key" title={item.task} className={keyClass}>
          {item.task}
        </span>
      ) : (
        <TaskUrlLink
          href={href}
          title={openTitle(item.task, href)}
          className={cn(LINK_REACH, "inline-flex min-w-0 max-w-2/5 items-center hover:underline")}
        >
          <span data-testid="captain-task-key" className="truncate font-mono text-2xs">
            {item.task}
          </span>
        </TaskUrlLink>
      )}
      {item.kind === "ask" && isShipAsk(item) ? (
        <ShipFacts item={item} review={review} />
      ) : item.since === null ? null : (
        <span className="shrink-0 tabular-nums">{age(now, item.since)} ago</span>
      )}
    </div>
  );
}

/** A pending secret or sudo request's purpose, and where its value goes: never to Captain. */
function FormRequest({ item }: { item: BlockedItem }) {
  const purpose = item.secret?.purpose ?? item.sudo?.purpose ?? null;
  return (
    <div data-captain-prose="" className="flex min-w-0 flex-col gap-2 leading-relaxed">
      {item.sudo ? (
        <p className="m-0 wrap-anywhere">
          Runs <code dir="ltr">{item.sudo.command}</code>
          {item.sudo.host ? ` on ${item.sudo.host}` : ""}.
        </p>
      ) : null}
      {purpose ? (
        <p dir="auto" className="m-0 wrap-anywhere">
          {purpose}
        </p>
      ) : null}
      <p className="m-0 text-muted-foreground">
        {item.sudo
          ? "Approve it in the secure form; Captain never sees the password."
          : `Enter ${item.secret?.names.length === 1 ? "it" : "them"} in the secure form; Captain never sees the value.`}
      </p>
    </div>
  );
}

const PROSE_CODE =
  "[&_:not(pre)>code]:rounded-sm! [&_:not(pre)>code]:bg-muted/60! [&_:not(pre)>code]:px-1! [&_:not(pre)>code]:py-0! [&_:not(pre)>code]:text-[0.85em]! [&_:not(pre)>code]:leading-[inherit]! [&_:not(pre)>code]:whitespace-normal! [&_:not(pre)>code]:wrap-anywhere!";

/**
 * An item's own words. A long text shows its start, fades out, and opens whole on the chevron
 * under it, where it scrolls with the banner.
 */
function LongText(props: {
  captainId: string;
  content: string;
  root: HTMLElement | null;
  onOpen?: () => void;
  /** Open or shut from outside, as Read plan does when the side panel is not there. */
  open?: boolean;
  setOpen?: (open: boolean) => void;
}) {
  const { captainId, content, root, onOpen } = props;
  const [own, setOwn] = useState(false);
  const open = props.open ?? own;
  const setOpen = props.setOpen ?? setOwn;
  const id = useId();
  const box = useRef<HTMLDivElement>(null);
  const toGone = useCallback(() => root?.focus({ preventScroll: true }), [root]);
  const toggle = useDisclosureToggle(
    box,
    open,
    content,
    toGone,
    (node) => node.scrollHeight > node.clientHeight + 1,
  );
  const show = (next: boolean) => {
    if (next) onOpen?.();
    else if (box.current) box.current.scrollTop = 0;
    setOpen(next);
  };
  return (
    <div className="relative flex min-w-0 flex-col">
      <div
        ref={box}
        id={id}
        data-captain-text=""
        data-captain-prose=""
        className={cn(
          PROSE,
          PROSE_CODE,
          // An image is what the question is about: it never starts behind the chevron.
          !open && !hasImages(content, captainId) && "max-h-60 overflow-hidden max-sm:max-h-52",
        )}
        // Focus on a cut link, or a find in the page, scrolls the box: show it whole instead.
        onScroll={() => !open && (box.current?.scrollTop ?? 0) > 0 && show(true)}
      >
        {/* bb's Markdown fills in after mount: `min-h-lh` keeps a line until then. */}
        <ItemText
          captainId={captainId}
          content={content}
          className={cn(PROSE, content.trim() !== "" && "min-h-lh")}
        />
      </div>
      <button
        ref={toggle}
        type="button"
        hidden
        data-captain-more=""
        aria-expanded={open}
        aria-controls={id}
        aria-label={open ? "Show less" : "Show more"}
        title={open ? "Show less" : "Show more"}
        className={cn(
          FOCUS_OUTLINE,
          "flex h-11 w-full items-end justify-center text-muted-foreground hover:text-foreground [&[hidden]]:hidden",
          open
            ? "items-center rounded-sm"
            : "absolute inset-x-0 bottom-0 bg-linear-to-b from-popover/0 to-popover to-80%",
        )}
        onClick={() => show(!open)}
      >
        <Icon name={open ? "ChevronUp" : "ChevronDown"} aria-hidden className="size-4" />
      </button>
    </div>
  );
}

const ROW = "flex min-w-0 flex-wrap items-center gap-1.5 max-sm:gap-2";
const TRAILING = "ms-auto -me-3 flex min-w-0 items-center";
const ANSWER = "h-8 px-3";
/** The buttons of a row that never leave each other's line. A pane's narrowest are 8px apart too. */
const TOGETHER = "flex min-w-0 items-center gap-1.5 max-sm:gap-2 @max-[21.5rem]:gap-2";
/** Two answers, the clock and Dismiss on a phone's one line: the answers' words come first. */
const TIGHT = "@max-sm:px-1.5 @max-xs:px-1";
const TIGHT_GAPS = "@max-xs:gap-1 @max-xs:[&>[data-captain-dismiss]]:ms-1";
/** A button with an icon alone. On the narrowest phones half of the gap beside it is of its 44px. */
const ICON_ONLY = "w-8 px-0 max-md:@max-[21.5rem]:min-w-9! pointer-coarse:@max-[21.5rem]:min-w-9!";

/** The widths that have no room for the word Dismiss: a phone's narrowest, or all but a wide pane. */
type Fits = { word: string; cross: string; box: string };
const PHONE: Fits = {
  word: "@max-[21.5rem]:hidden",
  cross: "@[21.5rem]:hidden",
  box: "@max-[21.5rem]:w-8 @max-[21.5rem]:px-0 max-md:@max-[21.5rem]:min-w-9! pointer-coarse:@max-[21.5rem]:min-w-9!",
};
const WIDE: Fits = {
  word: "@max-2xl:hidden",
  cross: "@2xl:hidden",
  box: "@max-2xl:w-8 @max-2xl:px-0 max-md:@max-[21.5rem]:min-w-9! pointer-coarse:@max-[21.5rem]:min-w-9!",
};

/** Dismiss, the last of an opened item's buttons: outlined as they are, or `quiet` beside quiet ones. */
function Away(
  props: Pick<OpenItemProps, "item" | "onDismiss"> & {
    fits?: Fits;
    quiet?: boolean;
    className?: string;
  },
) {
  const { item, onDismiss, fits, quiet = false, className } = props;
  return (
    <DismissButton
      of={nameOf(item)}
      size="sm"
      variant={quiet ? "ghost" : "outline"}
      fits={fits}
      className={cn(ANSWER, className, fits?.box)}
      onDismiss={(press) => onDismiss(item, press)}
    />
  );
}

/** Remind me later. A ship or plan row shows the clock alone. */
function Later(props: { onLater: (until: number) => void; label?: boolean }) {
  const { onLater, label = false } = props;
  return (
    <SnoozeMenu
      onSnooze={onLater}
      trigger={
        <BannerButton
          action
          size="sm"
          variant={label ? "ghost" : "outline"}
          tone={label ? "muted" : undefined}
          className={cn(ANSWER, !label && ICON_ONLY)}
          aria-label="Remind me later"
          title="Remind me later"
          data-captain-snooze=""
        >
          <Icon name="Clock" aria-hidden data-icon="inline-start" className="size-3.5!" />
          {label ? "Later" : null}
        </BannerButton>
      }
    />
  );
}

const answerButton = (
  { item }: ModelProps,
  { write, opener }: OpenModel,
  action: Action,
  className?: string,
) => (
  <ActionButton
    key={`${action.direct ? "direct" : "answer"}:${answerKey(action)}`}
    action={action}
    bannerKind={bannerKind(item)}
    onPrefill={write}
    controlRef={action.restoresFocus ? opener : undefined}
    className={cn(ANSWER, className)}
  />
);

/** A plan's fixed answers: Approve leads, and Request changes takes what a phone has left. */
function PlanButtons(props: ModelProps & { children?: ReactNode; dismiss?: ReactNode }) {
  const { model, children, dismiss } = props;
  // Approve, and before it a link to read first.
  const leading = model.actions.findIndex((action) => !action.direct) + 1;
  return (
    <div className={ROW}>
      {model.actions
        .slice(0, leading)
        .map((action) => answerButton(props, model, action, "max-sm:w-full"))}
      <div className={cn(TOGETHER, TIGHT_GAPS, "max-sm:w-full")}>
        {model.actions
          .slice(leading)
          .map((action, index) =>
            answerButton(props, model, action, cn(TIGHT, index === 0 && "max-sm:flex-1")),
          )}
        <Later onLater={model.commands.later} />
        {dismiss}
      </div>
      {children ? (
        <div className={cn(TRAILING, "max-sm:mx-0 max-sm:w-full sm:@max-[21.5rem]:-me-1.5")}>
          {children}
        </div>
      ) : null}
    </div>
  );
}

/** A note's: what it leads to, and Dismiss, which may stand there alone. */
function NoteButtons(props: BodyProps & { item: NoteItem }) {
  const { captainId, item, model, onSeen, onDismiss } = props;
  const { actions } = model;
  const link = buildReviewLink({
    captainId,
    captainProjectId: item.captainProjectId,
    messageSeq: item.messageSeq,
    taskKey: item.task,
    taskUrl: item.taskUrl,
  });
  const alone = link === null && actions.length === 0;
  // The last of them keeps Dismiss on its line, at any width. On a phone any before it has its own.
  const last = link === null ? actions.at(-1) : undefined;
  return (
    <div className={cn(ROW, alone && "-ms-3 @max-[21.5rem]:-ms-1.5")}>
      {actions
        .filter((action) => action !== last)
        .map((action) => answerButton(props, model, action, "max-sm:w-full"))}
      <div className={cn(TOGETHER, "max-w-full max-sm:w-full")}>
        {last ? answerButton(props, model, last, "min-w-0 shrink max-sm:flex-1") : null}
        {link === null ? null : (
          <span className="flex min-w-0 max-sm:flex-1">
            <ReviewLinkItem
              review={link}
              label="Open message"
              testId={link.kind === "message" ? "note-jump-to-message" : "note-open-task"}
              title="Jump to the Captain’s message"
              onClick={() => onSeen(item)}
            />
          </span>
        )}
        <Away
          {...{ item, onDismiss }}
          quiet={alone}
          className="text-muted-foreground hover:text-foreground"
        />
      </div>
    </div>
  );
}

/** Every other kind's buttons. */
function Answers(props: BodyProps & { ship: AskItem | null }) {
  const { captainId, item, model, ship, onDismiss } = props;
  const { actions, commands, review } = model;
  const later = (label = false) => <Later label={label} onLater={commands.later} />;
  if (isNote(item)) return <NoteButtons {...props} item={item} />;
  if (ship) {
    const [answers, direct] = [
      actions.filter((action) => action.shipAnswer),
      actions.filter((action) => !action.shipAnswer),
    ];
    return (
      <div className={ROW}>
        {direct.map((action) => answerButton(props, model, action, "@max-lg:w-full"))}
        <div data-captain-ship-answers="" className={cn(TOGETHER, TIGHT_GAPS, "@max-lg:w-full")}>
          {answers.map((action, index) =>
            answerButton(
              props,
              model,
              action,
              // Equal halves, until Request changes, the last, needs more for its words than Ship.
              cn(
                TIGHT,
                "min-w-0 @max-lg:flex-1 @max-lg:justify-center",
                // Beside a third choice it has that room from 26rem.
                index === 1 &&
                  (answers.length === 2 ? "@max-lg:min-w-fit!" : "@[26rem]:min-w-fit!"),
                // A choice of the ask's own gives way before the clock and Dismiss do.
                index > 1 && "shrink",
              ),
            ),
          )}
          {later()}
          <Away {...{ item, onDismiss }} fits={WIDE} />
        </div>
        <div
          className={cn(
            TRAILING,
            "@max-lg:-ms-3 @max-lg:grow @max-lg:basis-full @max-lg:justify-between @max-[21.5rem]:-mx-1.5",
          )}
        >
          <ShipLinks captainId={captainId} item={ship} review={review} />
        </div>
      </div>
    );
  }
  if (item.kind !== "ask") {
    const last = actions.at(-1);
    return (
      <div className={ROW}>
        {actions.slice(0, -1).map((action) => answerButton(props, model, action, "max-sm:w-full"))}
        <div className={cn(TOGETHER, "max-sm:w-full")}>
          {last ? answerButton(props, model, last, "min-w-0 shrink max-sm:flex-1") : null}
          {later()}
          <Away {...{ item, onDismiss }} fits={last ? PHONE : undefined} />
        </div>
      </div>
    );
  }
  return (
    <>
      <Choices {...props} />
      <div className="-ms-3 flex min-w-0 items-center @max-[21.5rem]:-ms-1.5">
        <OtherButton draft={model.draft} opener={model.opener} write={model.write} />
        {later(true)}
        <Away {...{ item, onDismiss }} quiet />
      </div>
    </>
  );
}

/** A decision's options, each with what it means beside it. */
function Choices(props: ModelProps) {
  const { model } = props;
  const direct = model.actions.filter((action) => action.direct);
  const options = model.actions.filter((action) => !action.direct);
  const explained = options.some((action) => action.detail !== undefined);
  return (
    <>
      {direct.length > 0 ? (
        <div className={ROW}>
          {direct.map((action) => answerButton(props, model, action, "max-sm:w-full"))}
        </div>
      ) : null}
      {explained ? (
        <div className="grid min-w-0 grid-cols-[fit-content(45%)_minmax(0,1fr)] items-center gap-x-3 gap-y-1.5 max-sm:gap-y-2">
          {options.map((action) => (
            <div key={action.label} className="col-span-2 grid grid-cols-subgrid items-center">
              {answerButton(props, model, action, "w-full min-w-29 justify-start")}
              <span
                data-captain-prose=""
                aria-hidden
                className="min-w-0 text-sm leading-snug wrap-anywhere text-muted-foreground"
              >
                {action.detail}
              </span>
            </div>
          ))}
        </div>
      ) : (
        <div className={ROW}>
          {options.map((action) => answerButton(props, model, action, "max-w-full max-sm:grow"))}
        </div>
      )}
    </>
  );
}

/** An answer in the user's own words. A dot says a draft is kept. */
function OtherButton({ draft, opener, write }: Pick<OpenModel, "draft" | "opener" | "write">) {
  const kept = draft !== null;
  return (
    <BannerButton
      ref={opener}
      action
      size="sm"
      tone="muted"
      className={ANSWER}
      aria-description={kept ? "Your draft answer is kept" : undefined}
      data-captain-other-draft={kept ? "" : undefined}
      onClick={() => write()}
    >
      <Icon name="Edit" aria-hidden data-icon="inline-start" className="size-3.5!" />
      Other…
      {kept ? (
        <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-warning-text" />
      ) : null}
    </BannerButton>
  );
}
