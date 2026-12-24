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
import { age, isNote, type AskItem, type BlockedItem, type QueueItem } from "../contract/queue.ts";
import { buildReviewLink } from "../contract/ship.ts";
import { openTitle, taskLink } from "../contract/task-url.ts";
import {
  BrowserPreview,
  itemBrowser,
  useReopen,
  useSessionState,
  useSplitLayoutReader,
} from "./banner-actions.tsx";
import { BannerButton } from "./banner-dismiss.tsx";
import { GuidedSteps, isStepsAsk } from "./banner-steps.tsx";
import { FOCUS_OUTLINE, LINK_REACH, PROSE, useDisclosureToggle } from "./banner-tokens.ts";
import {
  ActionButton,
  bannerKind,
  isPlanAsk,
  itemActions,
  ItemAnswerEditor,
  RelatedNotes,
  useItemCommands,
  useShipAskReview,
  type Action,
} from "./item-controls.tsx";
import { ItemText } from "./item-text.tsx";
import { useOtherDraft } from "./other-drafts.ts";
import { usePlanTab } from "./plan-tab-id.ts";
import { plural } from "./rpc-hooks.ts";
import { isShipAsk, ShipFacts, ShipLinks, ShipProblems } from "./ship-ask.tsx";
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
 * comes once another row is open goes to `onLate` instead.
 */
export function useItemUi(key: string | null, onLate?: (error: string) => void) {
  const [state, setState] = useState(() => ({ key, ui: CLOSED_UI }));
  if (state.key !== key) setState({ key, ui: CLOSED_UI });
  const shown = useRef(key);
  useEffect(() => {
    shown.current = key;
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
  onDismiss: (item: QueueItem) => void;
  /** The server holds this answer; the refreshed list may still be on its way. */
  onAnswered: (askId: string, answer: string) => void;
  focusReturnRef: RefCallback<HTMLElement>;
};

/** Everything an opened item can do, and what came of it. */
function useOpenItem(props: OpenItemProps) {
  const { captainId, item, root, state, onAnswered } = props;
  const { patch } = state;
  const navigate = useBbNavigate();
  const sdk = useSdk();
  const [draft, setDraft] = useOtherDraft(captainId, item.key);
  const setError = (error: string | null) => patch({ error });
  const commands = useItemCommands(captainId, item.key, root, setError);
  const { review, caution } = useShipAskReview(captainId, item);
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
      setDraft(null);
      patch({ editing: false });
    },
    send: (askId: string, text: string, feedback?: string) =>
      void (async () => {
        if (!(await commands.answer(askId, text, feedback))) return;
        onAnswered(askId, text);
        setDraft(null);
        patch({ editing: false });
      })(),
    actions: itemActions(item, {
      ...commands,
      navigate,
      sdk,
      shipCaution: caution,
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

/** Under the title, the row's own indent: everything else lines up with the title. */
const INDENT = "ps-9.5 pe-3.5 @max-lg:ps-3.5";

type ModelProps = OpenItemProps & { model: OpenModel };

export function OpenItem(props: OpenItemProps) {
  const { item } = props;
  const model = useOpenItem(props);
  return isPlanAsk(item) && item.detail ? (
    <OpenPlan {...props} item={item} model={model} />
  ) : (
    <OpenAny {...props} model={model} />
  );
}

function OpenAny(props: ModelProps) {
  const { captainId, item, model, onSeen, onDismiss } = props;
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
      {ship ? <ShipProblems item={ship} review={review} /> : null}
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
          own={browser.threadId === captainId}
        />
      ) : null}
      <RelatedNotes captainId={captainId} item={item} dismiss={onDismiss} />
      {isStepsAsk(item) ? (
        <GuidedSteps
          item={item}
          later={commands.later}
          onDismiss={() => onDismiss(item)}
          onError={setError}
        />
      ) : null}
    </Layout>
  );
}

/** The browser an item waits in: its live view where it has one, and word of its end. */
function BrowserSession(props: {
  browser: NonNullable<ReturnType<typeof itemBrowser>>;
  ended: boolean;
  /** The Captain's own, rather than its crew's. */
  own: boolean;
}) {
  const { browser, ended, own } = props;
  // A phone starts with the live view folded, so the answers stay in view.
  const compact = useMediaQuery("(max-width: 639px), (pointer: coarse)");
  return (
    <>
      {browser.backend === "local" ? (
        <BrowserPreview key={browser.sessionId} session={browser} ended={ended} compact={compact} />
      ) : null}
      {ended ? (
        <output className="block text-xs text-muted-foreground">
          The browser session ended{own ? "." : "; ask the crew to reopen it."}
        </output>
      ) : null}
    </>
  );
}

/** A plan, whole in the side panel where there is one; the answers stay here either way. */
function OpenPlan(props: ModelProps & { item: AskItem }) {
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
        <PlanButtons {...props} model={model}>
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
          "sticky bottom-0 -mb-3.5 bg-popover pb-3.5 [@media(max-height:34rem)]:static",
          // Text that scrolls under the answers fades into them, in the gap above.
          "before:pointer-events-none before:absolute before:inset-x-0 before:-top-3 before:h-3 before:bg-linear-to-b before:from-popover/0 before:to-popover",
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
  const { commands, draft, setDraft, cancelWriting, setError, send } = model;
  const editing = ui.editing && item.kind === "ask";
  const feedback = ui.error ?? ui.note;
  if (answers === null && !editing && feedback === null) return null;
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
            onRefused={setError}
            onSend={(answer, feedback) => send(item.id, answer, feedback)}
          />
          {links === null ? null : (
            <div className="-mx-3 flex min-w-0 items-center @max-lg:justify-between">{links}</div>
          )}
        </div>
      ) : (
        answers
      )}
      {feedback === null ? null : (
        <Alert variant={ui.error ? "destructive" : undefined} role="none" className="min-w-0">
          <AlertDescription className="break-words">{feedback}</AlertDescription>
        </Alert>
      )}
    </div>
  );
}

/** A plan's answers alone, for the Plan tab where it covers the banner. */
export function PlanAnswers(props: OpenItemProps & { item: AskItem; className?: string }) {
  const model = useOpenItem(props);
  return <Footer {...props} model={model} answers={<PlanButtons {...props} model={model} />} />;
}

/** The line under the title: the task, then what there is to know at a glance. */
export function OpenMeta({
  captainId,
  item,
  now,
  taskUrlOf,
  icon,
}: Pick<OpenItemProps, "captainId" | "item" | "now" | "taskUrlOf"> & { icon: ReactNode }) {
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
        INDENT,
        "flex min-h-5 min-w-0 items-center gap-3 text-xs text-muted-foreground",
      )}
    >
      <span className="flex @lg:hidden">{icon}</span>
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

/** The most of a text the loading reserve reads: more than its box can show at any width. */
const RESERVE_CHARS = 4000;
const RESERVE_LINES = 12;

/** One line of a text's loading reserve: where it starts, its words, and whether it is a heading. */
type ReserveLine = { at: number; text: string; heading: boolean };

/**
 * The lines that hold a text's height while bb's Markdown loads (it renders an empty
 * `aria-busy` box first), so the banner does not shrink and grow back as the text arrives: its
 * first `lines` non-empty source lines, one block each as bb's Markdown sets them, wrapped by
 * the browser at the real width. It reads at most `RESERVE_CHARS`, however long the text is.
 */
export function planReserve(content: string, lines: number): ReserveLine[] {
  const shown: ReserveLine[] = [];
  for (
    let start = 0, budget = RESERVE_CHARS;
    shown.length < lines && start < content.length && budget > 0;
  ) {
    const nl = content.indexOf("\n", start);
    const end = nl === -1 || nl - start > budget ? Math.min(content.length, start + budget) : nl;
    const text = content.slice(start, end).trim();
    const at = start;
    budget -= end - start + 1;
    start = end + 1;
    if (!text) continue;
    const marker = /^#{1,6}\s+/u.exec(text);
    shown.push({
      at,
      text: marker ? text.slice(marker[0].length) : text,
      heading: marker !== null,
    });
  }
  return shown;
}

const reserve = (text: string) => (
  <div aria-hidden data-plan-reserve="" className="invisible hidden [[aria-busy=true]+&]:block">
    <div className={cn(PROSE, "break-words whitespace-pre-wrap")}>
      {planReserve(text, RESERVE_LINES).map((line) => (
        <div
          key={line.at}
          // bb's Markdown gives a heading these margins; other blocks have none collapsed.
          className={line.heading ? "mt-4 mb-2 font-semibold first:mt-0" : undefined}
        >
          {line.text}
        </div>
      ))}
    </div>
  </div>
);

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
          reserve={reserve}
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
const TRAILING = "ms-auto -me-3 flex min-w-0 items-center @max-lg:-ms-3";
const ANSWER = "h-8 px-3";

/** Remind me later, and the way out that is no answer. A ship or plan row shows the clock alone. */
function Later(props: {
  onLater: (until: number) => void;
  onDismiss: () => void;
  label?: boolean;
}) {
  const { onLater, onDismiss, label = false } = props;
  return (
    <SnoozeMenu
      onSnooze={onLater}
      onDismiss={onDismiss}
      trigger={
        <BannerButton
          action
          size="sm"
          variant={label ? "ghost" : "outline"}
          tone={label ? "muted" : undefined}
          className={cn(ANSWER, !label && "w-8 px-0")}
          aria-label="Remind me later"
          title="Remind me later, or dismiss"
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
    key={`${action.direct ? "direct" : "answer"}:${action.label}`}
    action={action}
    bannerKind={bannerKind(item)}
    onPrefill={write}
    controlRef={action.restoresFocus ? opener : undefined}
    className={cn(ANSWER, className)}
  />
);

/** A plan's fixed answers: Approve leads, and Request changes takes what a phone has left. */
function PlanButtons(props: ModelProps & { children?: ReactNode }) {
  const { item, model, onDismiss, children } = props;
  return (
    <div className={ROW}>
      {model.actions.map((action, index) =>
        answerButton(
          props,
          model,
          action,
          index === 0 ? "max-sm:w-full" : index === 1 ? "max-sm:flex-1" : undefined,
        ),
      )}
      <Later onLater={model.commands.later} onDismiss={() => onDismiss(item)} />
      {children ? (
        <div className={cn(TRAILING, "max-sm:mx-0 max-sm:w-full")}>{children}</div>
      ) : null}
    </div>
  );
}

/** Every other kind's buttons. */
function Answers(props: ModelProps & { ship: AskItem | null }) {
  const { captainId, item, model, ship, onSeen, onDismiss } = props;
  const { actions, commands, review } = model;
  const later = (label = false) => (
    <Later label={label} onLater={commands.later} onDismiss={() => onDismiss(item)} />
  );
  if (isNote(item)) {
    const link = buildReviewLink({
      captainId,
      captainProjectId: item.captainProjectId,
      messageSeq: item.messageSeq,
      taskKey: item.task,
      taskUrl: item.taskUrl,
    });
    return (
      <div className={cn(ROW, "empty:hidden")}>
        {actions.map((action) => answerButton(props, model, action))}
        {item.noteKind === "blocker" ? (
          <BannerButton
            action
            size="sm"
            variant="outline"
            className={ANSWER}
            title="Got it — take this off the banner"
            onClick={() => onDismiss(item)}
          >
            <Icon name="Check" aria-hidden data-icon="inline-start" className="size-3.5!" />
            Got it
          </BannerButton>
        ) : null}
        {link === null ? null : (
          <ReviewLinkItem
            review={link}
            label="Open message"
            testId={link.kind === "message" ? "note-jump-to-message" : "note-open-task"}
            title="Jump to the Captain’s message"
            onClick={() => onSeen(item)}
          />
        )}
      </div>
    );
  }
  if (ship) {
    const [answers, direct] = [
      actions.filter((action) => action.shipAnswer),
      actions.filter((action) => !action.shipAnswer),
    ];
    return (
      <div className={ROW}>
        {direct.map((action) => answerButton(props, model, action, "@max-lg:w-full"))}
        <div
          data-captain-ship-answers=""
          className="flex min-w-0 items-center gap-1.5 max-sm:gap-2 @max-lg:w-full"
        >
          {answers.map((action) =>
            answerButton(props, model, action, "min-w-0 @max-lg:flex-1 @max-lg:justify-center"),
          )}
          {later()}
        </div>
        <div className={cn(TRAILING, "@max-lg:grow @max-lg:basis-full @max-lg:justify-between")}>
          <ShipLinks captainId={captainId} item={ship} review={review} />
        </div>
      </div>
    );
  }
  if (item.kind !== "ask") {
    return (
      <div className={ROW}>
        {actions.map((action) => answerButton(props, model, action, "max-sm:flex-1"))}
        {later()}
      </div>
    );
  }
  return (
    <>
      <Choices {...props} />
      <div className="-ms-3 flex min-w-0 items-center">
        <OtherButton draft={model.draft} opener={model.opener} write={model.write} />
        {later(true)}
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
