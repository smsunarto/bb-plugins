/**
 * The Overview tab beside a Captain thread: what needs you, its tasks, its
 * routines and the Drive, as stacked sections that collapse. Asks come from the banner's own
 * read, so an answer in either place updates both. Reads run only while the
 * tab shows; bb keeps a hidden tab mounted.
 */
import {
  goesToStep,
  GuidedSteps,
  isStepsAsk,
  StepRequestsProvider,
  useStepRequests,
} from "./banner-steps.tsx";
import {
  experimental_Icon as Icon,
  useRealtimeConnectionState,
  experimental_useAppPanel as useAppPanel,
  experimental_useCanOpenFileExternally as useCanOpenFileExternally,
  experimental_usePanelTabs as usePanelTabs,
  experimental_useTabVisible as useTabVisible,
  experimental_usePluginId as usePluginId,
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
  prepareQueue,
  deliveryLabel,
  snoozedItems,
  type AskItem,
  type QueueItem,
} from "../contract/queue.ts";
import type { CaptainTaskItem, DriveFileItem } from "../contract/rpc.ts";
import {
  ErrorAlert,
  StillSkeleton,
  TapButton,
  useDismiss,
  DismissRefusalBar,
} from "./banner-dismiss.tsx";
import { useFocusReturn } from "./banner-list.tsx";
import { isShipAsk, ShipAskBody, shipAskTitle, ShipTrouble } from "./ship-ask.tsx";
import { NoteFooter } from "./banner-notes.tsx";
import {
  ActionButton,
  ActionList,
  answerKey,
  BANNER_KIND_LABEL,
  ItemAnswerEditor,
  bannerIcon,
  bannerKind,
  isPlanAsk,
  itemActions,
  RelatedNotes,
  shipTone,
  useOpenShip,
  useShipAskReview,
  type ShipLive,
  sendingText,
  useItemCommands,
  useNow,
} from "./item-controls.tsx";
import { FOCUS_OUTLINE, TAP } from "./banner-tokens.ts";
import {
  createKeyedStore,
  NO_INPUT,
  readStoredJson,
  useStoredThreadState,
  writeStoredJson,
} from "./collapsed-storage.ts";
import { useCaptainQuery } from "./rpc-hooks.ts";
import { useOneClickShip, type SendShip } from "./ship-check.ts";
import { EmptyState } from "@bb-plugins/ui/empty-state";
import { Item } from "@bb-plugins/ui/item";
import { cn } from "@bb-plugins/ui/utils";
import { Preview } from "./preview.tsx";
import { NewRoutineButton, RoutinesBody } from "./routines.tsx";
import { useOtherDraft } from "./other-drafts.ts";
import { itemTitle, SnoozedList, useOnRevealSnoozed } from "./snooze.tsx";
import { TASK_GROUPS, taskGroup, TaskRow, type TaskGroup } from "./task-status.tsx";
import { SurfaceLive } from "./elapsed.tsx";
import { useIsCaptain } from "./header-hints.ts";
import { ItemText, LoadingShimmer } from "./item-text.tsx";
import {
  LoadingStatus,
  useDropEarly,
  useDropSecondPress,
  useLastLoaded,
  useMeant,
  useSettled,
  useSteadyRead,
} from "./loading.tsx";

/**
 * Shown only on a live Captain's thread: one shared, cached read of the Captain ids. bb closes a
 * panel whose tab is hidden, and takes the first answer for the last, so until the ids are read
 * this answers from what the browser last knew of the thread.
 */
export function useOverviewVisible({ threadId }: ExperimentalThreadTabProps): boolean {
  return useIsCaptain(threadId, useCaptainQuery("captains", NO_INPUT).data?.ids);
}

type SectionId = "needs" | "tasks" | "routines" | "drive";
type Collapsed = Record<SectionId | TaskGroup, boolean>;
/** Everything open but the parked follow-ups, which are filed to be out of the way. */
const OPEN: Collapsed = {
  needs: false,
  tasks: false,
  routines: false,
  drive: false,
  working: false,
  captain: false,
  ready: false,
  stopped: false,
  todo: false,
  parked: true,
};

const formatCount = (listing: { total: number; truncated: boolean } | undefined) =>
  listing === undefined ? undefined : `${listing.total}${listing.truncated ? "+" : ""}`;

function overflowLabel(
  shown: number,
  total: number,
  truncated: boolean,
  where: string,
): string | null {
  const more = total - shown;
  if (more > 0) return `${more}${truncated ? "+" : ""} more in ${where}`;
  return truncated ? `More in ${where}` : null;
}

export function OverviewTab({ threadId }: ExperimentalThreadTabProps) {
  const visible = useTabVisible();
  // What is under the steps of an open question moves with them, down to the last heading.
  const dropSecondPress = useDropSecondPress(goesToStep);
  const input = useMemo(() => ({ captainId: threadId }), [threadId]);
  const { grouped, snoozed, dismissal, now, stepRequests, needs } = useNeedsYou(
    threadId,
    input,
    visible,
  );
  const tasks = useCaptainQuery("tasks", input, visible);
  const routines = useCaptainQuery("routines", input, visible);
  const drive = useCaptainQuery("drive", input, visible);
  const [collapsed, toggle] = useCollapsed(threadId);
  const scheduled = routines.data;
  const { reads, listed, pending, more, offline } = useSectionReads(
    { needs, tasks, routines, drive },
    grouped.length,
    { threadId, visible },
  );
  // A task in Needs you is the user's to act on, and is listed there alone.
  const asked = (listed?.tasks ?? []).filter((task) =>
    grouped.some((item) => item.task === task.key),
  );
  const { data: drived } = drive;
  const openDrive = useOpenDrive(drived?.folder ?? null);
  const last = useLastHeights(threadId);
  const place = (id: SectionId) => ({
    read: reads[id],
    offline,
    height: last.heights[id],
    content: pending[id] ? undefined : last.watch[id],
  });
  const section = (
    id: SectionId,
    title: string,
    count: number | string | undefined,
    children: ReactNode,
    action?: ReactNode,
  ) => (
    <Section
      id={id}
      title={title}
      count={pending[id] ? null : count}
      collapsed={collapsed[id]}
      onToggle={toggle}
      action={action}
    >
      {children}
    </Section>
  );

  return (
    // bb's tab container clips; the tab scrolls itself.
    <div
      data-bb-plugin="captain"
      data-bb-plugin-scope-captain=""
      data-testid="captain-overview"
      onClickCapture={dropSecondPress}
      className="relative h-full min-h-0 overflow-y-auto overscroll-contain"
    >
      <LoadingStatus
        busy={visible && Object.values(pending).includes(true)}
        label="Loading the Overview…"
      />
      <SurfaceLive value={visible}>
        <LoadingShimmer value>
          {/* On a phone the tab runs to the screen's bottom edge: the last row clears the home indicator. */}
          <div className="flex min-w-0 flex-col gap-3 p-2 pb-[max(0.5rem,var(--bb-safe-area-bottom,env(safe-area-inset-bottom)))] text-sm leading-5">
            {section(
              "needs",
              "Needs you",
              reads.needs.data === undefined ? undefined : grouped.length,
              <>
                <ReadState {...place("needs")} rows={2}>
                  <StepRequestsProvider value={stepRequests}>
                    <NeedsYouRows
                      captainId={threadId}
                      items={grouped}
                      now={now}
                      dismiss={dismissal.dismiss}
                    />
                  </StepRequestsProvider>
                  {more.needs ? <Placeholder rows={1} /> : null}
                </ReadState>
                <DismissRefusalBar refused={dismissal.refused} />
                <SnoozedList captainId={threadId} items={snoozed} now={now} />
              </>,
            )}
            {section(
              "tasks",
              "Tasks",
              // Not known while a repo's tasks are missing.
              listed?.loading
                ? undefined
                : formatCount(listed && { ...listed, total: listed.total - asked.length }),
              <ReadState
                {...place("tasks")}
                rows={2}
                lines={1}
                heading
                partialProblem={listed?.crewError ? `Crew unavailable · ${listed.crewError}` : null}
              >
                {listed === undefined ? null : (
                  <TasksBody listing={listed} asked={asked} collapsed={collapsed} toggle={toggle} />
                )}
                {more.tasks ? <Placeholder rows={1} lines={1} /> : null}
              </ReadState>,
            )}
            {section(
              "routines",
              "Routines",
              scheduled?.routines.length,
              <ReadState {...place("routines")} rows={4} lines={3}>
                {scheduled === undefined ? null : (
                  <RoutinesBody
                    captainId={threadId}
                    listing={scheduled}
                    visible={visible}
                    onRetry={() => void routines.refetch()}
                  />
                )}
              </ReadState>,
              <NewRoutineButton
                captainId={threadId}
                onOpen={() => collapsed.routines && toggle("routines")}
              />,
            )}
            {section(
              "drive",
              "Drive",
              formatCount(drived),
              <ReadState {...place("drive")} rows={0} cards>
                {drived === undefined ? null : (
                  <DriveBody threadId={threadId} listing={drived} openDrive={openDrive} />
                )}
              </ReadState>,
              <OpenDriveButton open={openDrive} />,
            )}
          </div>
        </LoadingShimmer>
      </SurfaceLive>
    </div>
  );
}

/** The items in Needs you, from the three reads they come from, less those the user dismissed here. */
function useNeedsYou(threadId: string, input: { captainId: string }, visible: boolean) {
  const asks = useCaptainQuery("asks", input, visible);
  const notes = useCaptainQuery("notes", input, visible);
  // Independent so a crew timeout cannot stall decisions or notes.
  const crew = useCaptainQuery("crew", input, visible);
  const now = useNow([asks.data?.items, notes.data?.items, crew.data?.items], visible);
  const prepared = useMemo(
    () => prepareQueue(asks.data, crew.data, notes.data, now),
    [asks.data, crew.data, notes.data, now],
  );
  const dismissal = useDismiss(threadId, prepared.items, {
    labelOf: (item) => (item.kind === "note" || item.kind === "ask" ? item.text : item.title),
    refetch: (read) => void { asks, notes, crew }[read].refetch(),
  });
  const grouped = prepared.group(dismissal.shown).filter(needsUser);
  const snoozed = useMemo(
    () => snoozedItems([...(asks.data?.items ?? []), ...(crew.data?.items ?? [])], now),
    [asks.data, crew.data, now],
  );
  // Steady, as a step whose first read failed tries it again by itself, and waits longer each time.
  const stepRequests = useStepRequests(useSteadyRead(crew, threadId), asks);
  return { grouped, snoozed, dismissal, now, stepRequests, needs: [asks, crew, notes] };
}

/** ↗ in the Drive header; its space stays reserved while the Drive loads. */
const OpenDriveButton = ({ open }: { open: ReturnType<typeof useOpenDrive> }) =>
  open ? (
    <TapButton
      size="icon"
      aria-label={open.label}
      className="size-6 text-muted-foreground"
      onClick={open.run}
    >
      <Icon name="ArrowUpRight" aria-hidden className="size-4" />
    </TapButton>
  ) : (
    <span aria-hidden className="size-6 shrink-0" />
  );

/**
 * The tasks by who acts next, a line for each part that could not be read alongside them, and what
 * they leave out.
 */
function TasksBody({
  listing,
  asked,
  collapsed,
  toggle,
}: {
  listing: Listing;
  /** Its tasks that Needs you lists. */
  asked: readonly CaptainTaskItem[];
  collapsed: Collapsed;
  toggle: (id: TaskGroup) => void;
}) {
  const rest = listing.tasks.filter((task) => !asked.includes(task));
  const more = overflowLabel(listing.tasks.length, listing.total, listing.truncated, "Tasks");
  const notice =
    listing.unavailable.length === 0
      ? null
      : `Couldn't load ${listing.unavailable.join(", ")}${listing.tasks.length ? " · the other repos are listed" : ""}`;
  return (
    <>
      {notice === null ? null : (
        // A one-line note on part of a read, whole on hover.
        <output
          className="block truncate px-2 py-1 text-xs leading-4 text-muted-foreground"
          title={notice}
        >
          {notice}
        </output>
      )}
      {listing.tasks.length === 0 ? (
        notice === null && !listing.loading ? (
          <EmptyState
            message="No open tasks for this Captain. Tasks it creates or hands to crew show here; ask it to take over one made elsewhere."
            className="m-2"
          />
        ) : null
      ) : (
        TASK_GROUPS.map(([id, title]) => (
          <TaskGroupRows
            key={id}
            title={title}
            tasks={rest.filter((task) => taskGroup(task) === id)}
            collapsed={collapsed[id]}
            onToggle={() => toggle(id)}
          />
        ))
      )}
      {rest.length === 0 &&
      listing.tasks.length > 0 &&
      more === null &&
      notice === null &&
      !listing.loading ? (
        <EmptyState message="Every open task is in Needs you." className="m-2" />
      ) : null}
      {more === null ? null : (
        <p className="m-0 px-2 py-1 text-xs leading-4 text-muted-foreground">{more}</p>
      )}
    </>
  );
}

/** One group under its quiet heading; nothing when it is empty. */
function TaskGroupRows(p: {
  title: string;
  tasks: readonly CaptainTaskItem[];
  collapsed: boolean;
  onToggle: () => void;
}) {
  const body = useId();
  if (p.tasks.length === 0) return null;
  return (
    <section aria-label={p.title} className="flex min-w-0 flex-col">
      <Item asChild size="xs" className={cn(TAP, "min-w-0 flex-nowrap")}>
        <button
          type="button"
          aria-expanded={!p.collapsed}
          aria-controls={body}
          className="text-xs text-muted-foreground"
          onClick={p.onToggle}
        >
          <Icon
            name={p.collapsed ? "ChevronRight" : "ChevronDown"}
            aria-hidden
            className="size-4 shrink-0"
          />
          <span className="min-w-0 truncate" title={p.title}>
            {p.title}
          </span>
          <span className="shrink-0 tabular-nums">{p.tasks.length}</span>
        </button>
      </Item>
      <ul id={body} hidden={p.collapsed} className="m-0 flex list-none flex-col p-0">
        {p.collapsed ? null : p.tasks.map((task) => <TaskRow key={task.key} task={task} />)}
      </ul>
    </section>
  );
}

/** The Drive's cards and the link to what they leave out. */
function DriveBody(props: {
  threadId: string;
  listing: { total: number; truncated: boolean; files: DriveFileItem[] };
  openDrive: { label: string; run: () => void } | null;
}) {
  const { threadId, listing, openDrive } = props;
  // A walk that stopped before finding a file is not an empty Drive.
  if (listing.files.length === 0 && !listing.truncated) {
    return <EmptyState message="The Drive is empty." className="m-2" />;
  }
  // A walk that stopped before finding any file knows only that there is more.
  const label = overflowLabel(listing.files.length, listing.total, listing.truncated, "the Drive");
  return (
    <>
      {listing.files.length === 0 ? null : (
        <ul className={cn("m-0 list-none px-2 py-1", CARD_GRID)}>
          {listing.files.map((file) => (
            <DriveCard key={file.path} threadId={threadId} file={file} />
          ))}
        </ul>
      )}
      {label === null ? null : openDrive === null ? (
        <p className="m-0 px-2 py-1 text-xs leading-4 text-muted-foreground">{label}</p>
      ) : (
        <TapButton
          variant="link"
          className="h-auto self-start px-2 py-1 text-xs leading-4 text-muted-foreground"
          aria-label={`${label}: ${openDrive.label.toLowerCase()}`}
          onClick={openDrive.run}
        >
          {label}
        </TapButton>
      )}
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

type Listing = {
  tasks: CaptainTaskItem[];
  total: number;
  truncated: boolean;
  crewError: string | null;
  unavailable: string[];
  loading?: true | undefined;
};

type Read = {
  data: unknown;
  error: { message: string } | null;
  isFetching: boolean;
  refetch: () => Promise<void>;
};

/**
 * What each section shows of its reads: `pending` while its count is not known, `more` while rows
 * may still join those already there.
 */
function useSectionReads(
  raw: { needs: Read[]; tasks: Read & { data?: Listing }; routines: Read; drive: Read },
  needsCount: number,
  { threadId, visible }: { threadId: string; visible: boolean },
) {
  const settle = useSettled(visible);
  const offline = useOffline();
  const needs = needsRead(raw.needs.map(settle), needsCount);
  const listed = useLastLoaded(raw.tasks.data, threadId);
  const loadingTasks = listed?.loading === true;
  // Which tasks wait in Needs you is unknown until its reads are in, or will not come. Rows of the
  // repos already loaded, or a repo that failed, show while the others load. Once shown, they stay.
  const [shown, setShown] = useState<string | null>(null);
  const held =
    shown !== threadId &&
    ((needs.waiting && !offline) ||
      (loadingTasks && listed.tasks.length === 0 && listed.unavailable.length === 0));
  if (listed !== undefined && !held && shown !== threadId) setShown(threadId);
  const reads = {
    needs,
    // An answer that says tasks still load is data to bb, which then keeps the error while it
    // retries. With no row shown yet, that is loading again.
    tasks: settle({
      ...raw.tasks,
      data: held ? undefined : listed,
      error: held && raw.tasks.isFetching ? null : raw.tasks.error,
    }),
    routines: settle(raw.routines),
    drive: settle(raw.drive),
  };
  const first = (read: Read) => read.data === undefined && read.error === null && !offline;
  const more = {
    needs: needs.data !== undefined && needs.waiting && !offline,
    tasks: reads.tasks.data !== undefined && reads.tasks.error === null && loadingTasks && !offline,
  };
  const pending: Record<SectionId, boolean> = {
    needs: first(needs) || more.needs,
    tasks: first(reads.tasks) || more.tasks,
    routines: first(reads.routines),
    drive: first(reads.drive),
  };
  return { reads, listed, pending, more, offline };
}

function needsRead(reads: Read[], count: number) {
  const failed = reads.filter((r) => r.error !== null);
  const waiting = reads.some((r) => r.data === undefined && r.error === null);
  const retry = failed.length ? failed : reads;
  return {
    data: count || (!waiting && !failed.length) ? count : undefined,
    /** One of the reads has not answered yet: more items may come. */
    waiting,
    error: failed.length ? { message: failed.map((r) => r.error?.message).join(" · ") } : null,
    isFetching: retry.some((r) => r.isFetching),
    refetch: async () => {
      await Promise.all(retry.map((r) => r.refetch()));
    },
  };
}

/** What stands in the way of a section's rows, if anything. A partial problem is about rows shown. */
function problemOf(read: Read, offline: boolean, partial: string | null): string | null {
  const loaded = read.data !== undefined;
  if (offline)
    return loaded ? "Offline · showing the last loaded" : "Offline · waiting for bb to reconnect";
  if (read.error !== null)
    return `${loaded ? "Couldn't refresh" : "Couldn't load"} · ${read.error.message}`;
  return loaded ? partial : null;
}

/**
 * A section's read state around its content: a placeholder the loaded
 * content's size while it first loads, and a labelled line with Retry when
 * the read failed or the connection was lost. Loaded rows stay visible under
 * a failed refresh or while offline, labelled as possibly out of date.
 */
function ReadState(props: {
  /** How tall the content was when this browser last loaded it, for the placeholder to keep. */
  height: number | undefined;
  /** Watches the content for that height, once it shows whole. */
  content: ((node: HTMLElement | null) => (() => void) | undefined) | undefined;
  read: Read;
  offline: boolean;
  rows: number;
  lines?: 1 | 2 | 3;
  heading?: boolean;
  cards?: boolean;
  partialProblem?: string | null;
  children: ReactNode;
}) {
  const { read, offline, rows, lines, heading, cards } = props;
  const { partialProblem = null, height, content, children } = props;
  const loaded = read.data !== undefined;
  const problem = problemOf(read, offline, partialProblem);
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
          <TapButton
            className="h-6 shrink-0 px-2"
            disabled={read.isFetching}
            onClick={() => void read.refetch()}
          >
            {read.isFetching ? "Retrying…" : "Retry"}
          </TapButton>
        </output>
      )}
      {loaded ? (
        <div ref={content} className="flow-root">
          {children}
        </div>
      ) : problem === null ? (
        <Placeholder rows={rows} lines={lines} heading={heading} cards={cards} height={height} />
      ) : null}
    </>
  );
}

type Heights = Partial<Record<SectionId, number>>;
const NO_HEIGHTS: Heights = {};
/** A taller section is cut to this, so a long list does not leave a page of blank space. */
const HEIGHT_MAX = 640;
const heightsFrom = (raw: unknown): Heights =>
  Object.fromEntries(
    Object.entries(raw ?? {}).flatMap(([id, height]) =>
      typeof height === "number" && height > 0 ? [[id, Math.min(height, HEIGHT_MAX)]] : [],
    ),
  );

/**
 * How tall each section was when it last loaded in this browser, read once. Its placeholder takes
 * that height, so the sections under it stay put when the rows arrive.
 */
function useLastHeights(threadId: string) {
  const key = `${usePluginId()}:overview-heights:${threadId}`;
  return useMemo(() => {
    const heights = readStoredJson(key, heightsFrom, NO_HEIGHTS);
    const now = { ...heights };
    /** Keeps a section's first height, before the user opens a row in it. Reads no layout itself. */
    const watch = (id: SectionId) => (node: HTMLElement | null) => {
      if (node === null || typeof ResizeObserver === "undefined") return;
      const observer = new ResizeObserver(([entry]) => {
        const height = Math.min(Math.round(entry?.contentRect.height ?? 0), HEIGHT_MAX);
        // Zero while its tab is hidden.
        if (height === 0) return;
        observer.disconnect();
        if (now[id] === height) return;
        now[id] = height;
        writeStoredJson(key, now);
      });
      observer.observe(node);
      return () => observer.disconnect();
    };
    return {
      heights,
      watch: {
        needs: watch("needs"),
        tasks: watch("tasks"),
        routines: watch("routines"),
        drive: watch("drive"),
      },
    };
  }, [key]);
}

/**
 * The browser's own online state. bb's socket can take seconds to notice a lost
 * network, and reads pause while the browser is offline, so either one counts.
 */
const subscribeOnline = (onChange: () => void) => {
  window.addEventListener("online", onChange);
  window.addEventListener("offline", onChange);
  return () => {
    window.removeEventListener("online", onChange);
    window.removeEventListener("offline", onChange);
  };
};
const useBrowserOnline = () => useSyncExternalStore(subscribeOnline, () => navigator.onLine);

/** A page still making its first connection is loading, not offline. */
const useOffline = () => {
  const lost = useRealtimeConnectionState() === "reconnecting";
  return !useBrowserOnline() || lost;
};

/** Which sections are collapsed, kept per thread in this browser. */
function useCollapsed(threadId: string): [Collapsed, (id: keyof Collapsed) => void] {
  const [collapsed, setCollapsed] = useStoredThreadState(
    "overview",
    threadId,
    parseCollapsed,
    OPEN,
  );
  const toggle = useCallback(
    (id: keyof Collapsed) => setCollapsed((cur) => ({ ...cur, [id]: !cur[id] })),
    [setCollapsed],
  );
  // The banner's Later chip shows the snoozed list, which sits under Needs you.
  const expandNeeds = useCallback(
    () => setCollapsed((cur) => (cur.needs ? { ...cur, needs: false } : cur)),
    [setCollapsed],
  );
  useOnRevealSnoozed(threadId, expandNeeds);
  return [collapsed, toggle];
}

function parseCollapsed(raw: unknown): Collapsed {
  if (raw === null || typeof raw !== "object") return OPEN;
  const s = raw as Partial<Collapsed> & { threads?: unknown };
  // Tasks took the place of Threads: a collapsed Threads stays collapsed.
  const own = Object.entries(OPEN).map(([id, closed]) => {
    const stored = s[id as keyof Collapsed];
    return [id, typeof stored === "boolean" ? stored : closed];
  });
  const kept = Object.fromEntries(own) as Collapsed;
  return { ...kept, tasks: kept.tasks || s.threads === true };
}

function Section(p: {
  id: SectionId;
  title: string;
  /** Null while it loads, undefined when it is not known: both keep the space two digits take. */
  count: number | string | null | undefined;
  collapsed: boolean;
  onToggle: (id: SectionId) => void;
  action?: ReactNode;
  children: ReactNode;
}) {
  const body = useId();
  return (
    <section aria-label={p.title} data-section={p.id} className="flex min-w-0 flex-col gap-1">
      <div className="flex min-h-8 min-w-0 items-center rounded-lg bg-muted/60 pe-1 pointer-coarse:min-h-11">
        <Item asChild size="row" className={cn(TAP, "min-h-8 min-w-0 flex-1")}>
          <button
            type="button"
            aria-expanded={!p.collapsed}
            aria-controls={body}
            data-overview-toggle=""
            onClick={() => p.onToggle(p.id)}
          >
            <span className="truncate leading-5 font-medium text-foreground">{p.title}</span>
            <span className="min-w-[2ch] shrink-0 leading-5 text-muted-foreground tabular-nums">
              {p.count === null ? (
                <StillSkeleton aria-hidden className="h-4 w-[2ch] rounded" />
              ) : (
                (p.count ?? "\u00a0")
              )}
            </span>
            <Icon
              name={p.collapsed ? "ChevronRight" : "ChevronDown"}
              aria-hidden
              className="size-4 shrink-0 text-muted-foreground"
            />
          </button>
        </Item>
        {p.action}
      </div>
      <div id={body} hidden={p.collapsed}>
        {p.collapsed ? null : p.children}
      </div>
    </section>
  );
}

/**
 * Which ask is open, per Captain. Kept outside the component: bb remounts a
 * panel tab when its layout changes, such as when its width crosses a
 * breakpoint, and an answer half-typed must not close under the user.
 */
const openAskStore = createKeyedStore<string | null>(null);

/**
 * The banner's answer controls on the Overview's 4px grid: an 8px inset around
 * a 16px line and an 8px gap. Draw the outline inside the button so it
 * keeps the same padding and height as the primary action.
 */
const OVERVIEW_ACTION = "py-2 leading-4";
const OVERVIEW_OUTLINE_ACTION = "border-0 py-2 leading-4 inset-ring inset-ring-input";

/**
 * The Needs you rows, past `NEEDS_YOU_CAP` folded behind `Show N more`; ship,
 * health and blocker rows and the open ask never fold.
 */
function NeedsYouRows({
  dismiss,
  captainId,
  items,
  now,
}: {
  captainId: string;
  items: readonly QueueItem[];
  dismiss: (item: QueueItem) => void;
  now: number;
}) {
  const [expanded, setExpanded] = useState(false);
  const { shown, hidden, folds } = foldNeedsYou(items, {
    expanded,
    keep: openAskStore.use(captainId),
  });
  // What an answer that shipped left to say: its row is gone, and may have been the last.
  const [warning, warn] = useState<string | null>(null);
  const { send, said } = useOneClickShip(captainId, warn);
  return (
    <>
      {items.length === 0 ? <EmptyState message="Nothing needs you." className="m-2" /> : null}
      <ul className="m-0 flex list-none flex-col p-0 empty:hidden">
        {shown.map((item) => (
          <AskRow key={item.key} {...{ dismiss, captainId, item, now }} onShip={send} />
        ))}
      </ul>
      {warning ? <ErrorAlert role="alert">{warning}</ErrorAlert> : null}
      <output className="sr-only">{said}</output>
      {folds ? (
        <TapButton
          tone="muted"
          data-testid="captain-needs-more"
          aria-expanded={expanded}
          className="self-start px-2 tabular-nums"
          onClick={() => setExpanded(!expanded)}
        >
          {expanded ? "Show fewer" : `Show ${hidden} more`}
        </TapButton>
      ) : null}
    </>
  );
}

/** The line under a row's title; how it `stands` comes last. */
function Says(props: { item: QueueItem; sending?: boolean; stands: string | null }) {
  const { item, sending = isSending(item), stands } = props;
  const text = [
    isShipAsk(item) ? null : deliveryLabel(item),
    item.task,
    sending ? "Sending…" : stands,
  ]
    .filter(Boolean)
    .join(" · ");
  return (
    <span className="truncate text-xs leading-4 text-muted-foreground" title={text}>
      {text}
    </span>
  );
}

/** A change says what its row in the banner does. */
function ShipSays(p: { item: AskItem; stands: ReturnType<typeof useShipAskReview> }) {
  const { hold, failed, preview, sending } = p.stands;
  const size = preview && `+${preview.totalAdditions} −${preview.totalDeletions}`;
  return <Says item={p.item} sending={sending} stands={failed ?? hold?.reason ?? size} />;
}

/** One ask; opening it shows the banner's answer controls in place, one ask at a time. */
function AskRow({
  captainId,
  item,
  now,
  dismiss,
  onShip,
}: {
  dismiss: (item: QueueItem) => void;
  captainId: string;
  item: QueueItem;
  now: number;
  onShip: SendShip;
}) {
  const panel = useId();
  const open = openAskStore.use(captainId) === item.key;
  const [error, setError] = useState<string | null>(null);
  const ship = item.kind === "ask" && isShipAsk(item) ? item : null;
  const title = ship ? shipAskTitle(ship.text, ship.task, ship.ship?.taskTitle) : itemTitle(item);
  // The banner's glyph and tone for the item, so one ask reads the same in both places.
  const icon = bannerIcon(item);
  const stands = useShipAskReview(captainId, item);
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
          aria-controls={open ? panel : undefined}
          onClick={() => {
            // One that came while this was closed is still to be read.
            if (open) setError(null);
            openAskStore.set(captainId, open ? null : item.key);
          }}
        >
          <span className="mt-0.5 flex size-4 shrink-0 items-center justify-center">
            <Icon
              name={icon.name}
              aria-hidden
              className={cn("size-4", shipTone(stands) ?? icon.tone)}
            />
          </span>
          <span className="flex min-w-0 flex-1 flex-col">
            <span
              className="truncate leading-5 font-medium text-foreground [unicode-bidi:plaintext]"
              title={title}
            >
              {title}
            </span>
            {ship ? (
              <ShipSays item={ship} stands={stands} />
            ) : (
              <Says
                item={item}
                stands={BANNER_KIND_LABEL[bannerKind(item) as keyof typeof BANNER_KIND_LABEL]}
              />
            )}
          </span>
          {item.since === null ? null : (
            <span className="shrink-0 text-xs leading-5 text-muted-foreground tabular-nums">
              {age(now, item.since)}
            </span>
          )}
        </button>
      </Item>
      <RelatedNotes captainId={captainId} item={item} dismiss={dismiss} />
      {open ? (
        <Answer
          dismiss={() => dismiss(item)}
          id={panel}
          {...{ captainId, item, error, setError, onShip }}
        />
      ) : null}
    </li>
  );
}

/** Whether an item takes a typed answer: asks, but not a ship or plan ask's fixed ones. */
const offersOther = (item: QueueItem) =>
  item.kind === "ask" && item.askKind !== "ship" && !isPlanAsk(item);

const OverviewOtherButton = ({ hasDraft, onClick }: { hasDraft: boolean; onClick: () => void }) => (
  <TapButton
    className="text-muted-foreground"
    aria-description={hasDraft ? "Your draft answer is kept" : undefined}
    onClick={onClick}
  >
    Other…
    {hasDraft ? (
      <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-warning-text" />
    ) : null}
  </TapButton>
);

/** Whether a kept draft opens the box. A ship question's waits in it until the user opens it. */
const opensWith = (item: QueueItem, draft: string | null) => draft !== null && !isShipAsk(item);

function StandardAnswer(p: {
  dismiss: () => void;
  ship: ShipLive;
  captainId: string;
  item: QueueItem;
  root: HTMLDivElement | null;
  sending: boolean;
  onLater: () => void;
  /** The answer box closed, so the answers moved up to where its buttons were. */
  onClosed: () => void;
  commands: Pick<ReturnType<typeof useItemCommands>, "answer" | "fail" | "pending" | "retryWake">;
}) {
  const { captainId, item, root, sending, commands } = p;
  const navigate = useBbNavigate();
  const sdk = useSdk();
  const [draft, setDraft] = useOtherDraft(captainId, item.key);
  const [editing, setEditing] = useState(opensWith(item, draft));
  const other = editing ? (draft ?? "") : null;
  const setOther = (value: string | null) => {
    setDraft(value);
    setEditing(value !== null);
  };
  const dismiss = p.dismiss;
  const openOther = (text?: string) => setOther(text ?? draft ?? "");
  const actions = sending
    ? []
    : itemActions(item, {
        ship: p.ship,
        answer: commands.answer,
        retryWake: commands.retryWake,
        navigate,
        sdk,
        fail: commands.fail,
        requestChanges: openOther,
      });
  // Its answers go as one is sent, and the answer with them.
  const focusReturnRef = useFocusReturn(root);
  const sendingLabel = sending && item.kind === "ask" ? sendingText(item.answer) : null;
  return (
    <>
      {other !== null && item.kind === "ask" && !sending ? (
        <ItemAnswerEditor
          item={item}
          compact={false}
          className="gap-2"
          value={other}
          pending={commands.pending}
          onChange={setOther}
          onCancel={() => {
            if (isShipAsk(item)) setEditing(false);
            else setOther(null);
            p.onClosed();
            root?.focus();
          }}
          onSend={(text, feedback) => {
            root?.focus();
            setEditing(false);
            p.onClosed();
            void commands.answer(item.id, text, feedback).then((ok) => {
              if (ok) setDraft(null);
              return ok;
            });
          }}
        />
      ) : null}
      {item.kind === "note" ? (
        <NoteFooter captainId={captainId} item={item} onDismiss={dismiss} />
      ) : null}
      <div className="@container flex min-w-0 flex-wrap items-center gap-2 empty:hidden">
        {sendingLabel ? (
          <output
            className="block max-w-full min-w-0 truncate text-muted-foreground"
            title={sendingLabel}
          >
            {sendingLabel}
          </output>
        ) : null}
        <ActionList
          actions={actions}
          render={(action) => (
            <ActionButton
              key={answerKey(action)}
              controlRef={focusReturnRef}
              action={action}
              className={action.primary ? OVERVIEW_ACTION : OVERVIEW_OUTLINE_ACTION}
              onPrefill={openOther}
            />
          )}
        />
        {offersOther(item) && !sending && other === null ? (
          <OverviewOtherButton hasDraft={draft !== null} onClick={() => openOther()} />
        ) : null}
        {item.kind !== "note" && !sending ? (
          <TapButton className="gap-1.5 text-muted-foreground" onClick={() => p.onLater()}>
            <Icon name="Clock" aria-hidden className="size-3.5" />
            Remind me later
          </TapButton>
        ) : null}
      </div>
    </>
  );
}

function Answer({
  id,
  captainId,
  item,
  dismiss,
  error,
  setError,
  onShip,
}: {
  dismiss: () => void;
  id: string;
  captainId: string;
  item: QueueItem;
  /** Kept by the row, as an answer can fail after this was closed. */
  error: string | null;
  setError: (value: string | null) => void;
  onShip: SendShip;
}) {
  const [root, setRoot] = useState<HTMLDivElement | null>(null);
  const commands = useItemCommands(captainId, item.key, root, setError);
  const ship = useOpenShip(captainId, item, onShip);
  const { ask, review, hold, failed, sending } = ship;
  // Dismiss is under the lines that come and go with these.
  const meant = useMeant([hold?.reason, failed, review.error?.message, !review.data].join());
  const [closed, setClosed] = useState(0);
  // The second tap on a box's Cancel was not meant for the answer that came up under it.
  const dropEarly = useDropEarly(String(closed));
  const detail = item.kind === "blocked" ? (item.plan ?? null) : item.detail;
  const closeLater = (until?: number) => {
    openAskStore.set(captainId, null);
    commands.later(until);
  };
  return (
    <div
      id={id}
      ref={setRoot}
      tabIndex={-1}
      className="flex min-w-0 flex-col gap-2 ps-8 pe-2 pb-2 text-xs outline-none"
      data-testid="captain-overview-answer"
      onClickCapture={dropEarly}
    >
      {ask ? <ShipAskBody item={ask} captainId={captainId} review={review} /> : null}
      {detail ? (
        <div data-captain-prose="" className="contents">
          <ItemText
            captainId={captainId}
            content={detail}
            className="min-w-0 text-xs leading-4 text-muted-foreground [--foreground:var(--muted-foreground)]"
          />
        </div>
      ) : null}
      {isStepsAsk(item) && !sending ? (
        <GuidedSteps
          item={item}
          captainId={captainId}
          later={closeLater}
          home={root}
          onError={setError}
        />
      ) : (
        <StandardAnswer
          dismiss={dismiss}
          ship={ship}
          captainId={captainId}
          item={item}
          root={root}
          sending={sending}
          onLater={closeLater}
          onClosed={() => setClosed((times) => times + 1)}
          commands={commands}
        />
      )}
      {ask ? <ShipTrouble {...ship} item={ask} /> : null}
      {item.kind !== "note" && !sending ? (
        <TapButton className="self-start" onClick={(press) => meant(press) && dismiss()}>
          Dismiss
        </TapButton>
      ) : null}
      {error ? <ErrorAlert>{error}</ErrorAlert> : null}
    </div>
  );
}

/** One Drive file as a clipped text preview; it opens the file. */
function DriveCard({ threadId, file }: { threadId: string; file: DriveFileItem }) {
  const navigate = useBbNavigate();
  return (
    <li className="min-w-0">
      <button
        type="button"
        onClick={() =>
          navigate.experimental_openFilePreview({
            target: { kind: "thread-storage", threadId, path: file.path },
            location: null,
          })
        }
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
          {file.excerpt !== null && file.excerpt.trim() !== "" ? (
            <Preview markdown={file.excerpt} />
          ) : (
            <span className="flex h-full items-center justify-center text-xs leading-4 text-muted-foreground">
              {file.excerpt === null ? <Icon name="File" className="size-6" /> : "Empty"}
            </span>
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
  if (useCanOpenFileExternally(target) && folder !== null) {
    return {
      label: "Open the Drive folder",
      run: () => void navigate.experimental_openFileExternally({ target, location: null }),
    };
  }
  const info = tabs.tabs.find((tab) => tab.detail.kind === "info");
  return info
    ? { label: "Show the Drive in Info", run: () => void panel.selectTab(info.key) }
    : null;
}

/** A loaded row's height by its lines of text, as on a phone: one line is 38px with a mouse. */
const ROW_PX = { 1: 44, 2: 54, 3: 70 };
/** A Drive card with the gap under it. */
const CARD_PX = 160;
/** How many of `most` fit in the space, one at least, so that the placeholder is never taller. */
const fitting = (most: number, px: number, space = Infinity) =>
  Math.min(most, Math.max(1, Math.floor((space + 1) / px)));

/**
 * Space for rows or cards while they first load, each the loaded one's height: two-line rows by
 * default. With a known height it takes that height, and draws only what fits in it.
 */
function Placeholder({
  rows,
  lines = 2,
  heading = false,
  cards = false,
  height,
}: {
  rows: number;
  /** Lines of text in each loaded row. */
  lines?: 1 | 2 | 3;
  /** A group's title above the rows, as over tasks. */
  heading?: boolean;
  cards?: boolean;
  /** How tall the content was last time. */
  height?: number | undefined;
}) {
  // Last time it held only a few words, such as "Nothing needs you."
  if (height !== undefined && height < (cards ? CARD_PX : ROW_PX[lines]))
    return (
      <div aria-busy className="flex flex-col" style={{ minHeight: height }}>
        <StillSkeleton className="m-2 h-5 w-1/2 rounded" />
      </div>
    );
  const titled = heading && (height ?? Infinity) >= 2 * ROW_PX[1];
  const space = height === undefined || !titled ? height : height - ROW_PX[1];
  const cardRows = fitting(3, CARD_PX, space);
  // Loaded row: 8 + 20px (+ 16px for each further line) + 8 inside its edge, 44px on coarse pointer
  // for one-line.
  return (
    <div aria-busy className="flex flex-col" style={{ minHeight: height }}>
      {titled ? (
        <Item size="xs" className={cn(TAP, "flex-nowrap items-center")}>
          <StillSkeleton className="size-4 shrink-0 rounded" />
          <StillSkeleton className="h-3 w-20 rounded" />
        </Item>
      ) : null}
      {Array.from({ length: fitting(rows, ROW_PX[lines], space) }, (_, index) => (
        <Item
          key={index}
          size="xs"
          className={cn("flex-nowrap", lines === 1 ? [TAP, "items-center"] : "items-start")}
        >
          <StillSkeleton className={cn("size-4 shrink-0 rounded", lines > 1 && "mt-0.5")} />
          <span className="flex min-w-0 flex-1 flex-col">
            <span className="flex h-5 items-center">
              <StillSkeleton className="h-4 w-3/4 rounded" />
            </span>
            {["w-1/4", "w-1/2"].slice(3 - lines).map((width) => (
              <span key={width} className="flex h-4 items-center">
                <StillSkeleton className={cn("h-3 rounded", width)} />
              </span>
            ))}
          </span>
        </Item>
      ))}
      {cards ? (
        <div className="@container">
          <div className={cn("px-2 py-1", CARD_GRID)}>
            {Array.from({ length: 2 * cardRows }, (_, index) => (
              <span
                key={index}
                // Two side by side, or half as many where the panel has room for one.
                className={cn(
                  "flex-col gap-1",
                  index < cardRows ? "flex" : "hidden @min-[19.5rem]:flex",
                )}
              >
                <StillSkeleton className="h-32 rounded-lg" />
                <StillSkeleton className="h-5 w-1/2 rounded" />
              </span>
            ))}
          </div>
        </div>
      ) : null}
    </div>
  );
}
