/**
 * The Overview tab beside a Captain thread: what needs you, its tasks, its
 * routines and the Drive, as stacked sections that collapse. Asks come from the banner's own
 * read, so an answer in either place updates both. Reads run only while the
 * tab shows; bb keeps a hidden tab mounted.
 */
import {
  GuidedSteps,
  isStepsAsk,
  StepRequestsProvider,
  type StepRequests,
  type StepsAsk,
} from "./banner-steps.tsx";
import {
  Markdown,
  experimental_Icon as Icon,
  useRealtimeConnectionState,
  experimental_useAppPanel as useAppPanel,
  experimental_useCanOpenFileExternally as useCanOpenFileExternally,
  experimental_usePanelTabs as usePanelTabs,
  experimental_useRpcQuery as useRpcQuery,
  experimental_useTabVisible as useTabVisible,
  type ExperimentalThreadTabProps,
  useBbNavigate,
  useSdk,
} from "@get-bb/plugin-sdk/app";
import {
  useCallback,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import {
  age,
  foldNeedsYou,
  isSending,
  needsUser,
  orderQueue,
  snoozedItems,
  type AskItem,
  type QueueItem,
} from "../contract/queue.ts";
import { answerLine } from "../contract/ask-answer.ts";
import { captainContract, type CaptainTaskItem, type DriveFileItem } from "../contract/rpc.ts";
import { NoteFooter, useDismissNote } from "./banner-notes.tsx";
import {
  ActionButton,
  BANNER_KIND_LABEL,
  OtherAnswer,
  TAP,
  bannerIcon,
  bannerKind,
  isPlanAsk,
  itemActions,
  typedAnswerProblem,
  useItemCommands,
  useNow,
} from "./banner.tsx";
import { FOCUS_OUTLINE } from "./banner-tokens.ts";
import { useStoredThreadState } from "./collapsed-storage.ts";
import { Alert, AlertDescription } from "@bb-plugins/ui/alert";
import { Button } from "@bb-plugins/ui/button";
import { EmptyState } from "@bb-plugins/ui/empty-state";
import { Item } from "@bb-plugins/ui/item";
import { cn } from "@bb-plugins/ui/utils";
import { Preview } from "./preview.tsx";
import { NewRoutineButton, RoutinesBody } from "./routines.tsx";
import { useOtherDraft } from "./other-drafts.ts";
import { PlanFeedback } from "./plan-feedback.tsx";
import { PLAN_CHANGES } from "../contract/plan.ts";
import { SnoozedList, useOnRevealSnoozed } from "./snooze.tsx";
import { TaskRow } from "./task-status.tsx";
import { ClockLive } from "./elapsed.tsx";

const NO_INPUT = {};

/** Shown only on a live Captain's thread: one shared, cached read of the Captain ids. */
export function useOverviewVisible({ threadId }: ExperimentalThreadTabProps): boolean {
  const captains = useRpcQuery({ contract: captainContract, method: "captains", input: NO_INPUT });
  return captains.data?.ids.includes(threadId) ?? false;
}

type SectionId = "needs" | "tasks" | "routines" | "drive";
type Collapsed = Record<SectionId, boolean>;
const OPEN: Collapsed = { needs: false, tasks: false, routines: false, drive: false };

export function OverviewTab({ threadId }: ExperimentalThreadTabProps) {
  const visible = useTabVisible();
  const input = useMemo(() => ({ captainId: threadId }), [threadId]);
  const asks = useRpcQuery({ contract: captainContract, method: "asks", input, enabled: visible });
  const notes = useRpcQuery({
    contract: captainContract,
    method: "notes",
    input,
    enabled: visible,
  });
  // Only for what is snoozed: paused crew and health rows can be snoozed in the banner too.
  const crew = useRpcQuery({ contract: captainContract, method: "crew", input, enabled: visible });
  const tasks = useRpcQuery({
    contract: captainContract,
    method: "tasks",
    input,
    enabled: visible,
  });
  const routines = useRpcQuery({
    contract: captainContract,
    method: "routines",
    input,
    enabled: visible,
  });
  const drive = useRpcQuery({
    contract: captainContract,
    method: "drive",
    input,
    enabled: visible,
  });
  const [collapsed, toggle] = useCollapsed(threadId);
  const scheduled = routines.data;
  const now = useNow([asks.data?.items, notes.data?.items, crew.data?.items], visible);
  // The banner's queue: its order, Later's hidden items left out, and of the
  // notes only blockers, which need the user, so both count alike.
  const asked = useMemo(
    () =>
      asks.data === undefined
        ? undefined
        : orderQueue([...asks.data.items, ...(notes.data?.items ?? [])], now).filter(needsUser),
    [asks.data, notes.data, now],
  );
  const snoozed = useMemo(
    () => snoozedItems([...(asks.data?.items ?? []), ...(crew.data?.items ?? [])], now),
    [asks.data, crew.data, now],
  );
  const listed = tasks.data;
  const drived = drive.data;
  // Steps read their bound secret requests from this visibility-gated crew read.
  const stepRequests = useMemo<StepRequests>(
    () => ({
      // Loaded with none bound is an empty list; not loaded yet is undefined, so a step says checking.
      secretSteps: crew.data === undefined ? undefined : (crew.data.secretSteps ?? []),
      failed: crew.error !== null,
      // A handed-over value settles on the server: read the step's request and its progress again.
      refetch: () => {
        void crew.refetch();
        void asks.refetch();
      },
    }),
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- refetch is stable per query
    [crew.data, crew.error],
  );

  return (
    // bb's tab container clips; the tab scrolls itself.
    <div
      data-bb-plugin="captain"
      data-bb-plugin-scope-captain=""
      data-testid="captain-overview"
      className="h-full min-h-0 overflow-y-auto overscroll-contain"
    >
      <ClockLive value={visible}>
        {/* On a phone the tab runs to the screen's bottom edge: the last row clears the home indicator. */}
        <div className="flex min-w-0 flex-col gap-3 p-2 pb-[max(0.5rem,var(--bb-safe-area-bottom,env(safe-area-inset-bottom)))] text-sm leading-5">
          <Section
            id="needs"
            title="Needs you"
            count={asked?.length}
            collapsed={collapsed.needs}
            onToggle={toggle}
          >
            <ReadState read={asks} rows={2}>
              {asked === undefined ? null : asked.length === 0 ? (
                <Empty>Nothing needs you.</Empty>
              ) : (
                <StepRequestsProvider value={stepRequests}>
                  <NeedsYouRows captainId={threadId} items={asked} now={now} />
                </StepRequestsProvider>
              )}
              <SnoozedList captainId={threadId} items={snoozed} now={now} />
            </ReadState>
          </Section>
          <Section
            id="tasks"
            title="Tasks"
            count={
              listed === undefined ? undefined : `${listed.total}${listed.truncated ? "+" : ""}`
            }
            collapsed={collapsed.tasks}
            onToggle={toggle}
          >
            <ReadState
              read={tasks}
              rows={3}
              line
              partialProblem={listed?.crewError ? `Crew unavailable · ${listed.crewError}` : null}
            >
              {listed === undefined ? null : <TasksBody listing={listed} />}
            </ReadState>
          </Section>
          <Section
            id="routines"
            title="Routines"
            count={scheduled?.routines.length}
            collapsed={collapsed.routines}
            onToggle={toggle}
            action={
              <NewRoutineButton
                captainId={threadId}
                onOpen={() => collapsed.routines && toggle("routines")}
              />
            }
          >
            <ReadState read={routines} rows={1}>
              {scheduled === undefined ? null : (
                <RoutinesBody
                  captainId={threadId}
                  listing={scheduled}
                  visible={visible}
                  onRetry={() => void routines.refetch()}
                />
              )}
            </ReadState>
          </Section>
          <Section
            id="drive"
            title="Drive"
            count={
              drived === undefined ? undefined : `${drived.total}${drived.truncated ? "+" : ""}`
            }
            collapsed={collapsed.drive}
            onToggle={toggle}
            action={<OpenDrive folder={drived?.folder ?? null} />}
          >
            <ReadState read={drive} rows={0} cards>
              {drived === undefined ? null : <DriveBody threadId={threadId} listing={drived} />}
            </ReadState>
          </Section>
        </div>
      </ClockLive>
    </div>
  );
}

type DriveListing = {
  total: number;
  truncated: boolean;
  files: DriveFileItem[];
  folder: { hostId: string; path: string } | null;
};

/** The Drive's cards and the link to what they leave out. */
function DriveBody({ threadId, listing }: { threadId: string; listing: DriveListing }) {
  // A walk that stopped before finding a file is not an empty Drive.
  if (listing.files.length === 0 && !listing.truncated) return <Empty>The Drive is empty.</Empty>;
  return (
    <>
      {listing.files.length === 0 ? null : (
        <ul className={cn("m-0 list-none px-2 py-1", CARD_GRID)}>
          {listing.files.map((file) => (
            <DriveCard key={file.path} threadId={threadId} file={file} />
          ))}
        </ul>
      )}
      <MoreInDrive
        more={listing.total - listing.files.length}
        truncated={listing.truncated}
        folder={listing.folder}
      />
    </>
  );
}

/**
 * Cards share a row evenly: at least 7rem each, two to a ~300px panel. A phone
 * shows the tab full width, so cards there take 9rem: two columns, one on the
 * narrowest phones.
 */
const CARD_GRID =
  "grid grid-cols-[repeat(auto-fill,minmax(7rem,1fr))] max-md:grid-cols-[repeat(auto-fill,minmax(9rem,1fr))] gap-2";

type Read = {
  data: unknown;
  error: { message: string } | null;
  isFetching: boolean;
  refetch: () => Promise<void>;
};

/**
 * A section's read state around its content: a placeholder the loaded
 * content's size while it first loads, and a labelled line with Retry when
 * the read failed or the connection is down. Loaded rows stay visible under
 * a failed refresh or while offline, labelled as possibly out of date.
 */
function ReadState({
  read,
  rows,
  line = false,
  cards = false,
  partialProblem = null,
  children,
}: {
  read: Read;
  rows: number;
  /** Rows of one line, as Tasks has; the others have a subline. */
  line?: boolean;
  cards?: boolean;
  partialProblem?: string | null;
  children: ReactNode;
}) {
  const connection = useRealtimeConnectionState();
  const offline = !useBrowserOnline() || connection !== "connected";
  const loaded = read.data !== undefined;
  const problem = offline
    ? loaded
      ? "Offline · showing the last loaded"
      : "Offline · waiting for bb to reconnect"
    : read.error === null
      ? partialProblem
      : loaded
        ? `Couldn't refresh · ${read.error.message}`
        : `Couldn't load · ${read.error.message}`;
  return (
    <>
      {problem === null ? null : (
        <output
          className={cn(
            "flex min-w-0 items-center gap-2 px-2 py-1 text-xs leading-4",
            read.error !== null && !offline ? "text-destructive" : "text-muted-foreground",
          )}
        >
          <span className="min-w-0 flex-1 truncate" title={problem}>
            {problem}
          </span>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className={cn(TAP, "h-6 shrink-0 px-2")}
            disabled={read.isFetching}
            onClick={() => void read.refetch()}
          >
            {read.isFetching ? "Retrying…" : "Retry"}
          </Button>
        </output>
      )}
      {loaded ? (
        children
      ) : problem === null ? (
        <Placeholder rows={rows} line={line} cards={cards} />
      ) : null}
    </>
  );
}

/**
 * The browser's own online state. bb's socket can take seconds to notice a lost
 * network, and reads pause while the browser is offline, so either one counts.
 */
function useBrowserOnline(): boolean {
  return useSyncExternalStore(subscribeOnline, () => navigator.onLine);
}

function subscribeOnline(onChange: () => void): () => void {
  window.addEventListener("online", onChange);
  window.addEventListener("offline", onChange);
  return () => {
    window.removeEventListener("online", onChange);
    window.removeEventListener("offline", onChange);
  };
}

/** Which sections are collapsed, kept per thread in this browser. */
function useCollapsed(threadId: string): [Collapsed, (id: SectionId) => void] {
  const [collapsed, setCollapsed] = useStoredThreadState(
    "overview",
    threadId,
    parseCollapsed,
    OPEN,
  );
  const toggle = useCallback(
    (id: SectionId) => {
      setCollapsed((current) => ({ ...current, [id]: !current[id] }));
    },
    [setCollapsed],
  );
  // The banner's Later chip shows the snoozed list, which sits under Needs you.
  const expandNeeds = useCallback(() => {
    setCollapsed((current) => (current.needs ? { ...current, needs: false } : current));
  }, [setCollapsed]);
  useOnRevealSnoozed(threadId, expandNeeds);
  return [collapsed, toggle];
}

function parseCollapsed(raw: unknown): Collapsed {
  if (raw === null || typeof raw !== "object") return OPEN;
  const stored = raw as Partial<Collapsed> & { threads?: unknown };
  return {
    needs: stored.needs === true,
    // Tasks took the place of Threads: a collapsed Threads stays collapsed.
    tasks: stored.tasks === true || stored.threads === true,
    routines: stored.routines === true,
    drive: stored.drive === true,
  };
}

function Section({
  id,
  title,
  count,
  collapsed,
  onToggle,
  action,
  children,
}: {
  id: SectionId;
  title: string;
  /** Undefined while loading: the space stays reserved, so nothing shifts. */
  count: number | string | undefined;
  collapsed: boolean;
  onToggle: (id: SectionId) => void;
  action?: ReactNode;
  children: ReactNode;
}) {
  const body = useId();
  return (
    <section aria-label={title} data-section={id} className="flex min-w-0 flex-col gap-1">
      <div className="flex min-h-8 min-w-0 items-center rounded-lg bg-muted/60 pe-1 pointer-coarse:min-h-11">
        <Item asChild size="row" className={cn(TAP, "min-h-8 min-w-0 flex-1")}>
          <button
            type="button"
            aria-expanded={!collapsed}
            aria-controls={body}
            data-overview-toggle=""
            onClick={() => onToggle(id)}
          >
            <span className="truncate leading-5 font-medium text-foreground">{title}</span>
            <span
              className={cn(
                "leading-5 text-muted-foreground tabular-nums",
                count === undefined && "invisible",
              )}
            >
              {count ?? 0}
            </span>
            <Icon
              name={collapsed ? "ChevronRight" : "ChevronDown"}
              aria-hidden
              className="size-4 shrink-0 text-muted-foreground"
            />
          </button>
        </Item>
        {action}
      </div>
      <div id={body} hidden={collapsed}>
        {collapsed ? null : children}
      </div>
    </section>
  );
}

/**
 * Which ask is open, per Captain. Kept outside the component: bb remounts a
 * panel tab when its layout changes, such as when its width crosses a
 * breakpoint, and an answer half-typed must not close under the user.
 */
const openAsks = new Map<string, string>();
const openListeners = new Set<() => void>();
function setOpenAsk(captainId: string, key: string | null): void {
  if (key === null) openAsks.delete(captainId);
  else openAsks.set(captainId, key);
  for (const listener of openListeners) listener();
}
function subscribeOpenAsks(listener: () => void): () => void {
  openListeners.add(listener);
  return () => openListeners.delete(listener);
}

/**
 * The banner's answer controls on the Overview's 4px grid: an 8px inset around
 * a 16px line and an 8px gap. Draw the outline inside the button so it
 * keeps the same padding and height as the primary action.
 */
const OVERVIEW_ACTION = "py-2 leading-4";
const OVERVIEW_OUTLINE_ACTION = "border-0 py-2 leading-4 inset-ring inset-ring-input";
const OVERVIEW_OTHER = "gap-2";
function useOpenAsk(captainId: string): string | null {
  return useSyncExternalStore(subscribeOpenAsks, () => openAsks.get(captainId) ?? null);
}

/**
 * The Needs you rows, past `NEEDS_YOU_CAP` folded behind `Show N more`; ship,
 * health and blocker rows and the open ask never fold.
 */
function NeedsYouRows({
  captainId,
  items,
  now,
}: {
  captainId: string;
  items: readonly QueueItem[];
  now: number;
}) {
  const [expanded, setExpanded] = useState(false);
  const open = useOpenAsk(captainId);
  const { shown, hidden, folds } = foldNeedsYou(items, { expanded, keep: open });
  return (
    <>
      <ul className="m-0 flex list-none flex-col p-0">
        {shown.map((item) => (
          <AskRow key={item.key} captainId={captainId} item={item} now={now} />
        ))}
      </ul>
      {folds ? (
        <Button
          type="button"
          size="sm"
          variant="ghost"
          tone="muted"
          data-testid="captain-needs-more"
          aria-expanded={expanded}
          className={cn(TAP, "self-start px-2 tabular-nums")}
          onClick={() => setExpanded(!expanded)}
        >
          {expanded ? "Show fewer" : `Show ${hidden} more`}
        </Button>
      ) : null}
    </>
  );
}

/** One ask; opening it shows the banner's answer controls in place, one ask at a time. */
function AskRow({ captainId, item, now }: { captainId: string; item: QueueItem; now: number }) {
  const open = useOpenAsk(captainId) === item.key;
  const setOpen = (next: boolean) => setOpenAsk(captainId, next ? item.key : null);
  const panel = useId();
  const sending = isSending(item);
  const title = item.kind === "ask" || item.kind === "note" ? item.text : item.title;
  const kind = BANNER_KIND_LABEL[bannerKind(item)];
  const sub = [item.task, sending ? "Sending…" : kind].filter(Boolean).join(" · ");
  const row = useRef<HTMLLIElement>(null);
  // An answered ask leaves the list: focus inside it moves to the section's
  // own toggle, not the page. Runs before React removes the row.
  useLayoutEffect(() => {
    const node = row.current;
    return () => {
      if (node === null || !node.contains(document.activeElement)) return;
      node.closest("section")?.querySelector<HTMLElement>("[data-overview-toggle]")?.focus();
    };
  }, []);
  return (
    <li ref={row} className="flex min-w-0 flex-col">
      <Item asChild size="xs" className={cn(TAP, "min-w-0 flex-nowrap items-start")}>
        <button
          type="button"
          aria-expanded={open}
          aria-controls={panel}
          onClick={() => setOpen(!open)}
        >
          <AskIcon item={item} />
          <span className="flex min-w-0 flex-1 flex-col">
            <span
              className="truncate leading-5 font-medium text-foreground [unicode-bidi:plaintext]"
              title={title}
            >
              {title}
            </span>
            <span className="truncate text-xs leading-4 text-muted-foreground" title={sub}>
              {sub}
            </span>
          </span>
          {item.since === null ? null : (
            <span className="shrink-0 text-xs leading-5 text-muted-foreground tabular-nums">
              {age(now, item.since)}
            </span>
          )}
        </button>
      </Item>
      {!open ? null : isStepsAsk(item) && !isSending(item) ? (
        <StepsAnswer id={panel} captainId={captainId} item={item} />
      ) : (
        <Answer id={panel} captainId={captainId} item={item} />
      )}
    </li>
  );
}

/**
 * The banner's answer controls for one item: its detail, options, Other… and
 * any error, through the banner's own answer commands. Focus stays in the
 * panel when the button pressed goes away; Other… sends once and clears its
 * draft. Options carry no number shortcuts here: no key handler answers them.
 */
/** Whether an item takes a typed answer: asks, but not a ship or plan ask's fixed ones. */
function offersOther(item: QueueItem): boolean {
  return item.kind === "ask" && item.askKind !== "ship" && !isPlanAsk(item);
}

/** The open answer box: a plan ask's Request changes feedback, else Other…. */
function AnswerEditor({
  item,
  value,
  pending,
  onChange,
  onCancel,
  onRefused,
  onSend,
}: {
  item: AskItem;
  value: string;
  pending: boolean;
  onChange: (value: string) => void;
  onCancel: () => void;
  onRefused: (reason: string) => void;
  /** Send `text` as the answer, with a plan ask's feedback. */
  onSend: (text: string, feedback?: string) => void;
}) {
  if (isPlanAsk(item)) {
    return (
      <PlanFeedback
        className={OVERVIEW_OTHER}
        compact={false}
        value={value}
        pending={pending}
        onChange={onChange}
        onCancel={onCancel}
        onSubmit={(feedback) => onSend(PLAN_CHANGES, feedback)}
      />
    );
  }
  return (
    <OtherAnswer
      className={OVERVIEW_OTHER}
      value={value}
      pending={pending}
      onChange={onChange}
      onCancel={onCancel}
      onSubmit={(text) => {
        const refused = typedAnswerProblem(item, text);
        if (refused === null) onSend(text);
        else onRefused(refused);
      }}
    />
  );
}

/**
 * The open answer box's text. The draft is shared with the banner and kept
 * across reloads; a draft reopens the box here, so a remount keeps a
 * half-typed answer in view. `other` is null while the box is closed.
 */
function useAnswerDraft(captainId: string, key: string) {
  const [draft, setDraft] = useOtherDraft(captainId, key);
  const [editing, setEditing] = useState(() => draft !== null);
  const other = editing ? (draft ?? "") : null;
  /** Open the box on `value`, or cancel it with null, which drops its draft. */
  const setOther = (value: string | null) => {
    setDraft(value);
    setEditing(value !== null);
  };
  return { draft, setDraft, other, setOther, setEditing };
}

function Answer({ id, captainId, item }: { id: string; captainId: string; item: QueueItem }) {
  const navigate = useBbNavigate();
  const sdk = useSdk();
  const [root, setRoot] = useState<HTMLDivElement | null>(null);
  const { draft, setDraft, other, setOther, setEditing } = useAnswerDraft(captainId, item.key);
  const [error, setError] = useState<string | null>(null);
  const { answer, later, fail, pending } = useItemCommands(captainId, item.key, root, setError);
  const dismiss = useDismissNote(captainId, root, setError);
  const sending = isSending(item);
  const actions = sending
    ? []
    : itemActions(item, {
        answer,
        navigate,
        sdk,
        fail,
        requestChanges: () => setOther(draft ?? ""),
      });
  const detail = item.kind === "blocked" ? (item.plan ?? null) : item.detail;
  return (
    <div
      id={id}
      ref={setRoot}
      tabIndex={-1}
      className="flex min-w-0 flex-col gap-2 ps-8 pe-2 pb-2 text-xs outline-none"
      data-testid="captain-overview-answer"
    >
      {detail ? (
        <div data-captain-prose="" className="contents">
          <Markdown
            content={detail}
            className="min-w-0 text-xs leading-4 text-muted-foreground [--foreground:var(--muted-foreground)]"
          />
        </div>
      ) : null}
      {other !== null && item.kind === "ask" && !sending ? (
        <AnswerEditor
          item={item}
          value={other}
          pending={pending}
          onChange={setOther}
          onCancel={() => {
            setOther(null);
            root?.focus();
          }}
          onRefused={setError}
          onSend={(text, feedback) => {
            root?.focus();
            // The form closes; its draft stays until the server takes the
            // answer, so a refused one reopens with what was typed.
            setEditing(false);
            void answer(item.id, text, feedback).then((accepted) => {
              if (accepted) setDraft(null);
              return accepted;
            });
          }}
        />
      ) : null}
      {item.kind === "note" ? (
        <NoteFooter captainId={captainId} item={item} onDismiss={dismiss} />
      ) : null}
      <div className="flex min-w-0 flex-wrap items-center gap-2 empty:hidden">
        {sending ? <SendingNote item={item} /> : null}
        {actions.map((action, index) => (
          <ActionButton
            key={action.label}
            action={action}
            index={index}
            shortcuts={false}
            className={action.primary ? OVERVIEW_ACTION : OVERVIEW_OUTLINE_ACTION}
            onPrefill={(text) => setOther(text)}
          />
        ))}
        {offersOther(item) && !sending && other === null ? (
          <OtherButton hasDraft={draft !== null} onOpen={() => setOther(draft ?? "")} />
        ) : null}
        {item.kind !== "note" && !sending ? (
          <RemindLaterButton
            onLater={() => {
              // The ask leaves the list; it comes back closed.
              setOpenAsk(captainId, null);
              later();
            }}
          />
        ) : null}
      </div>
      {error ? (
        <Alert variant="destructive" role="none">
          <AlertDescription className="break-words">{error}</AlertDescription>
        </Alert>
      ) : null}
    </div>
  );
}

/** The answer an ask sends, while it sends; nothing for other items. */
function SendingNote({ item }: { item: QueueItem }) {
  if (item.kind !== "ask") return null;
  return (
    <output className="max-w-full min-w-0 wrap-anywhere text-muted-foreground">
      {item.answer === null
        ? "Sending…"
        : `Answered ${JSON.stringify(answerLine(item.answer).text)} · Sending…`}
    </output>
  );
}

function RemindLaterButton({ onLater }: { onLater: () => void }) {
  return (
    <Button
      type="button"
      size="sm"
      variant="ghost"
      className={cn(TAP, "gap-1.5 text-muted-foreground")}
      onClick={onLater}
    >
      <Icon name="Clock" aria-hidden className="size-3.5" />
      Remind me later
    </Button>
  );
}

/** Opens Other…; a dot marks a kept draft. */
function OtherButton({ hasDraft, onOpen }: { hasDraft: boolean; onOpen: () => void }) {
  return (
    <Button
      type="button"
      size="sm"
      variant="ghost"
      className={cn(TAP, "text-muted-foreground")}
      aria-description={hasDraft ? "Your draft answer is kept" : undefined}
      onClick={onOpen}
    >
      Other…
      {hasDraft ? (
        <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-warning-text" />
      ) : null}
    </Button>
  );
}

/** A steps ask's row opened: its detail and the same stepper the banner shows. */
function StepsAnswer({ id, captainId, item }: { id: string; captainId: string; item: StepsAsk }) {
  const [root, setRoot] = useState<HTMLDivElement | null>(null);
  const [error, setError] = useState<string | null>(null);
  const { later } = useItemCommands(captainId, item.key, root, setError);
  return (
    <div
      id={id}
      ref={setRoot}
      tabIndex={-1}
      className="flex min-w-0 flex-col gap-2 ps-8 pe-2 pb-2 text-xs outline-none"
      data-testid="captain-overview-answer"
    >
      <div data-captain-prose="" className="contents">
        <Markdown
          content={item.detail}
          className="min-w-0 text-xs leading-4 text-muted-foreground [--foreground:var(--muted-foreground)]"
        />
      </div>
      <GuidedSteps
        item={item}
        later={(until) => {
          // The ask leaves the list; it comes back closed.
          setOpenAsk(captainId, null);
          later(until);
        }}
        onError={setError}
      />
      {error ? (
        <Alert variant="destructive" role="none">
          <AlertDescription className="break-words">{error}</AlertDescription>
        </Alert>
      ) : null}
    </div>
  );
}

/** The banner's glyph and tone for the item, so one ask reads the same in both places. */
function AskIcon({ item }: { item: QueueItem }) {
  const { name, tone } = bannerIcon(item);
  return (
    <span className="mt-0.5 flex size-4 shrink-0 items-center justify-center">
      <Icon name={name} aria-hidden className={cn("size-4", tone)} />
    </span>
  );
}

type TaskListing = {
  tasks: CaptainTaskItem[];
  total: number;
  truncated: boolean;
  unavailable: string[];
  owners: "ready" | "pending" | "failed";
};

/** What the owner backfill's state leaves out of the list, said above it. */
const OWNERS_NOTICE: Record<TaskListing["owners"], string | null> = {
  ready: null,
  pending: "Matching older tasks to this Captain · some may be missing",
  failed: "Couldn't match older tasks to this Captain yet · retrying",
};

/** The task rows, a line for each part that could not be read alongside them, and what they leave out. */
function TasksBody({ listing }: { listing: TaskListing }) {
  const more = listing.total - listing.tasks.length;
  return (
    <>
      {listing.unavailable.length === 0 ? null : (
        <Notice
          text={`Couldn't load ${listing.unavailable.join(", ")} · the other repos are listed`}
        />
      )}
      {OWNERS_NOTICE[listing.owners] === null ? null : (
        <Notice text={OWNERS_NOTICE[listing.owners] ?? ""} />
      )}
      {listing.tasks.length === 0 ? (
        listing.unavailable.length === 0 ? (
          <Empty>
            No open tasks for this Captain. Tasks it creates or hands to crew show here; ask it to
            take over one made elsewhere.
          </Empty>
        ) : null
      ) : (
        <ul className="m-0 flex list-none flex-col p-0">
          {listing.tasks.map((task) => (
            <TaskRow key={task.key} task={task} />
          ))}
        </ul>
      )}
      {more <= 0 && !listing.truncated ? null : (
        <p className="m-0 px-2 py-1 text-xs leading-4 text-muted-foreground">
          {more > 0 ? `${more}${listing.truncated ? "+" : ""} more in Tasks` : "More in Tasks"}
        </p>
      )}
    </>
  );
}

/** A one-line note on part of a read, whole on hover. */
function Notice({ text }: { text: string }) {
  return (
    <output
      className="block truncate px-2 py-1 text-xs leading-4 text-muted-foreground"
      title={text}
    >
      {text}
    </output>
  );
}

/** One Drive file as a clipped text preview; it opens the file. */
function DriveCard({ threadId, file }: { threadId: string; file: DriveFileItem }) {
  const navigate = useBbNavigate();
  const open = () =>
    navigate.experimental_openFilePreview({
      target: { kind: "thread-storage", threadId, path: file.path },
      location: null,
    });
  return (
    <li className="min-w-0">
      <button
        type="button"
        onClick={open}
        aria-label={`Open ${file.path}`}
        className={cn(
          "flex w-full min-w-0 flex-col gap-1 rounded-lg text-start hover:bg-muted/40",
          FOCUS_OUTLINE,
          // Outside the tile's own border; the theme would otherwise inset it.
          "focus-visible:outline-offset-2!",
        )}
      >
        <span
          aria-hidden
          className="flex h-32 min-w-0 flex-col overflow-hidden rounded-lg border border-border bg-background p-2"
        >
          {file.excerpt === null ? (
            <span className="flex h-full items-center justify-center text-muted-foreground">
              <Icon name="File" className="size-6" />
            </span>
          ) : file.excerpt.trim() === "" ? (
            <span className="flex h-full items-center justify-center text-xs leading-4 text-muted-foreground">
              Empty
            </span>
          ) : (
            <Preview markdown={file.excerpt} />
          )}
        </span>
        <span className="flex min-w-0 flex-col">
          <span className="truncate text-sm leading-5 text-foreground" title={file.name}>
            {file.name}
          </span>
          {file.folder === null ? null : (
            <span className="truncate text-xs leading-4 text-muted-foreground" title={file.folder}>
              {file.folder}
            </span>
          )}
        </span>
      </button>
    </li>
  );
}

/**
 * Opening the Drive folder: in this client's external file target when it
 * has one for the server's machine, otherwise bb's Info tab, whose Thread
 * storage row is the Drive. Null when neither is available.
 */
function useOpenDrive(
  folder: { hostId: string; path: string } | null,
): { label: string; run: () => void } | null {
  const navigate = useBbNavigate();
  const panel = useAppPanel();
  const tabs = usePanelTabs();
  const target = useMemo(
    () => ({ kind: "host" as const, hostId: folder?.hostId ?? "", path: folder?.path ?? "/" }),
    [folder?.hostId, folder?.path],
  );
  const external = useCanOpenFileExternally(target) && folder !== null;
  const info = tabs.tabs.find((tab) => tab.detail.kind === "info");
  if (external) {
    return {
      label: "Open the Drive folder",
      run: () => void navigate.experimental_openFileExternally({ target, location: null }),
    };
  }
  if (info === undefined) return null;
  return { label: "Show the Drive in Info", run: () => void panel.selectTab(info.key) };
}

/** ↗ in the Drive header; its space stays reserved while the Drive loads. */
function OpenDrive({ folder }: { folder: { hostId: string; path: string } | null }) {
  const open = useOpenDrive(folder);
  if (open === null) return <span aria-hidden className="size-6 shrink-0" />;
  return (
    <Button
      type="button"
      size="icon"
      variant="ghost"
      aria-label={open.label}
      className={cn(TAP, "size-6 text-muted-foreground")}
      onClick={open.run}
    >
      <Icon name="ArrowUpRight" aria-hidden className="size-4" />
    </Button>
  );
}

/** What the cards leave out, opening the Drive where it can. */
function MoreInDrive({
  more,
  truncated,
  folder,
}: {
  more: number;
  truncated: boolean;
  folder: { hostId: string; path: string } | null;
}) {
  const open = useOpenDrive(folder);
  if (more <= 0 && !truncated) return null;
  // A walk that stopped before finding any file knows only that there is more.
  const label = more > 0 ? `${more}${truncated ? "+" : ""} more in the Drive` : "More in the Drive";
  return open === null ? (
    <p className="m-0 px-2 py-1 text-xs leading-4 text-muted-foreground">{label}</p>
  ) : (
    <Button
      type="button"
      size="sm"
      variant="link"
      className={cn(TAP, "h-auto self-start px-2 py-1 text-xs leading-4 text-muted-foreground")}
      aria-label={`${label}: ${open.label.toLowerCase()}`}
      onClick={open.run}
    >
      {label}
    </Button>
  );
}

function Empty({ children }: { children: string }) {
  return <EmptyState message={children} className="m-2" />;
}

/**
 * Space for rows or cards while they first load, each the loaded one's height:
 * two-line rows by default, one-line rows with `line`.
 */
function Placeholder({
  rows,
  line = false,
  cards = false,
}: {
  rows: number;
  line?: boolean;
  cards?: boolean;
}) {
  return (
    <div aria-busy className="flex flex-col">
      {Array.from({ length: rows }, (_, index) =>
        line ? (
          // A loaded one-line row: 8 + a 20px line + 8 inside its edge, and 44px on a coarse pointer.
          <Item key={index} size="xs" className={cn(TAP, "flex-nowrap items-center")}>
            <span className="size-4 shrink-0 animate-pulse rounded bg-muted motion-reduce:animate-none" />
            <span className="flex h-5 flex-1 items-center">
              <span className="h-4 w-3/4 animate-pulse rounded bg-muted motion-reduce:animate-none" />
            </span>
          </Item>
        ) : (
          // A loaded two-line row: 8 + a 20px title + a 16px subline + 8 inside its edge.
          <Item key={index} size="xs" className="flex-nowrap items-start">
            <span className="mt-0.5 size-4 shrink-0 animate-pulse rounded bg-muted motion-reduce:animate-none" />
            <span className="flex flex-1 flex-col gap-2">
              <span className="h-4 w-3/4 animate-pulse rounded bg-muted motion-reduce:animate-none" />
              <span className="h-3 w-1/2 animate-pulse rounded bg-muted motion-reduce:animate-none" />
            </span>
          </Item>
        ),
      )}
      {cards ? (
        <div className={cn("px-2 py-1", CARD_GRID)}>
          {[0, 1, 2, 3, 4, 5].map((index) => (
            <span key={index} className="flex flex-col gap-1">
              <span className="h-32 animate-pulse rounded-lg bg-muted motion-reduce:animate-none" />
              <span className="h-5 w-1/2 animate-pulse rounded bg-muted motion-reduce:animate-none" />
            </span>
          ))}
        </div>
      ) : null}
    </div>
  );
}
