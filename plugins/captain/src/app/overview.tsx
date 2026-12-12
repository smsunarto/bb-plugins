import { Alert, AlertDescription } from "@bb-plugins/ui/alert";
import { Button } from "@bb-plugins/ui/button";
import { EmptyState } from "@bb-plugins/ui/empty-state";
import { Item } from "@bb-plugins/ui/item";
import { Skeleton } from "@bb-plugins/ui/skeleton";
import { cn } from "@bb-plugins/ui/utils";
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
  type QueueItem,
} from "../contract/queue.ts";
import { captainContract, type CaptainTaskItem, type DriveFileItem } from "../contract/rpc.ts";
import { NoteFooter, useDismissNote } from "./banner-notes.tsx";
import { GuidedSteps, isStepsAsk, StepRequestsProvider, useStepRequests } from "./banner-steps.tsx";
import { FOCUS_OUTLINE } from "./banner-tokens.ts";
import {
  ActionButton,
  BANNER_KIND_LABEL,
  ItemAnswerEditor,
  TAP,
  bannerIcon,
  bannerKind,
  isPlanAsk,
  itemActions,
  sendingText,
  useItemCommands,
  useNow,
} from "./banner.tsx";
import { createKeyedStore, NO_INPUT, useStoredThreadState } from "./collapsed-storage.ts";
import { ClockLive } from "./elapsed.tsx";
import { useOtherDraft } from "./other-drafts.ts";
import { Preview } from "./preview.tsx";
import { NewRoutineButton, RoutinesBody } from "./routines.tsx";
import { SnoozedList, useOnRevealSnoozed } from "./snooze.tsx";
import { TaskRow } from "./task-status.tsx";

export function useOverviewVisible({ threadId }: ExperimentalThreadTabProps): boolean {
  const captains = useRpcQuery({ contract: captainContract, method: "captains", input: NO_INPUT });
  return captains.data?.ids.includes(threadId) ?? false;
}

type SectionId = "needs" | "tasks" | "routines" | "drive";
type Collapsed = Record<SectionId, boolean>;
const OPEN: Collapsed = { needs: false, tasks: false, routines: false, drive: false };

const countBadge = (data: { total: number; truncated: boolean } | undefined) =>
  data === undefined ? undefined : `${data.total}${data.truncated ? "+" : ""}`;

export function OverviewTab({ threadId }: ExperimentalThreadTabProps) {
  const visible = useTabVisible();
  const input = useMemo(() => ({ captainId: threadId }), [threadId]);
  const base = { contract: captainContract, input, enabled: visible } as const;
  const asks = useRpcQuery({ ...base, method: "asks" });
  const notes = useRpcQuery({ ...base, method: "notes" });
  const crew = useRpcQuery({ ...base, method: "crew" });
  const tasks = useRpcQuery({ ...base, method: "tasks" });
  const routines = useRpcQuery({ ...base, method: "routines" });
  const drive = useRpcQuery({ ...base, method: "drive" });
  const [collapsed, toggle] = useCollapsed(threadId);
  const now = useNow([asks.data?.items, notes.data?.items, crew.data?.items], visible);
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
  const stepRequests = useStepRequests(crew, asks);

  return (
    <div
      data-bb-plugin="captain"
      data-bb-plugin-scope-captain=""
      data-testid="captain-overview"
      className="h-full min-h-0 overflow-y-auto overscroll-contain"
    >
      <ClockLive value={visible}>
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
                <EmptyState message="Nothing needs you." className="m-2" />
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
            count={countBadge(tasks.data)}
            collapsed={collapsed.tasks}
            onToggle={toggle}
          >
            <ReadState
              read={tasks}
              rows={3}
              line
              partialProblem={
                tasks.data?.crewError ? `Crew unavailable · ${tasks.data.crewError}` : null
              }
            >
              {tasks.data === undefined ? null : <TasksBody listing={tasks.data} />}
            </ReadState>
          </Section>
          <Section
            id="routines"
            title="Routines"
            count={routines.data?.routines.length}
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
              {routines.data === undefined ? null : (
                <RoutinesBody
                  captainId={threadId}
                  listing={routines.data}
                  visible={visible}
                  onRetry={() => void routines.refetch()}
                />
              )}
            </ReadState>
          </Section>
          <Section
            id="drive"
            title="Drive"
            count={countBadge(drive.data)}
            collapsed={collapsed.drive}
            onToggle={toggle}
            action={<OpenDrive folder={drive.data?.folder ?? null} />}
          >
            <ReadState read={drive} rows={0} cards>
              {drive.data === undefined ? null : (
                <DriveBody threadId={threadId} listing={drive.data} />
              )}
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

const CARD_GRID =
  "grid grid-cols-[repeat(auto-fill,minmax(7rem,1fr))] max-md:grid-cols-[repeat(auto-fill,minmax(9rem,1fr))] gap-2";

function DriveBody({ threadId, listing }: { threadId: string; listing: DriveListing }) {
  if (listing.files.length === 0 && !listing.truncated) {
    return <EmptyState message="The Drive is empty." className="m-2" />;
  }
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

type Read = {
  data: unknown;
  error: { message: string } | null;
  isFetching: boolean;
  refetch: () => Promise<void>;
};

function readProblem(
  offline: boolean,
  loaded: boolean,
  error: { message: string } | null,
  partialProblem: string | null,
): string | null {
  if (offline)
    return loaded ? "Offline · showing the last loaded" : "Offline · waiting for bb to reconnect";
  if (error === null) return partialProblem;
  return `${loaded ? "Couldn't refresh" : "Couldn't load"} · ${error.message}`;
}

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
  line?: boolean;
  cards?: boolean;
  partialProblem?: string | null;
  children: ReactNode;
}) {
  const connection = useRealtimeConnectionState();
  const offline = !useBrowserOnline() || connection !== "connected";
  const loaded = read.data !== undefined;
  const problem = readProblem(offline, loaded, read.error, partialProblem);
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

function subscribeOnline(onChange: () => void): () => void {
  window.addEventListener("online", onChange);
  window.addEventListener("offline", onChange);
  return () => {
    window.removeEventListener("online", onChange);
    window.removeEventListener("offline", onChange);
  };
}

function useBrowserOnline(): boolean {
  return useSyncExternalStore(subscribeOnline, () => navigator.onLine);
}

function parseCollapsed(raw: unknown): Collapsed {
  if (raw === null || typeof raw !== "object") return OPEN;
  const stored = raw as Partial<Collapsed> & { threads?: unknown };
  return {
    needs: stored.needs === true,
    tasks: stored.tasks === true || stored.threads === true,
    routines: stored.routines === true,
    drive: stored.drive === true,
  };
}

function useCollapsed(threadId: string): [Collapsed, (id: SectionId) => void] {
  const [collapsed, setCollapsed] = useStoredThreadState(
    "overview",
    threadId,
    parseCollapsed,
    OPEN,
  );
  const toggle = useCallback(
    (id: SectionId) => setCollapsed((current) => ({ ...current, [id]: !current[id] })),
    [setCollapsed],
  );
  const expandNeeds = useCallback(
    () => setCollapsed((current) => (current.needs ? { ...current, needs: false } : current)),
    [setCollapsed],
  );
  useOnRevealSnoozed(threadId, expandNeeds);
  return [collapsed, toggle];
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

const openAskStore = createKeyedStore<string | null>(null);
const setOpenAsk = (captainId: string, key: string | null) => openAskStore.set(captainId, key);
const useOpenAsk = (captainId: string) => openAskStore.use(captainId);

const OVERVIEW_ACTION = "py-2 leading-4";
const OVERVIEW_OUTLINE_ACTION = "border-0 py-2 leading-4 inset-ring inset-ring-input";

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

function AskRow({ captainId, item, now }: { captainId: string; item: QueueItem; now: number }) {
  const open = useOpenAsk(captainId) === item.key;
  const panel = useId();
  const sending = isSending(item);
  const title = item.kind === "ask" || item.kind === "note" ? item.text : item.title;
  const sub = [item.task, sending ? "Sending…" : BANNER_KIND_LABEL[bannerKind(item)]]
    .filter(Boolean)
    .join(" · ");
  const { name: iconName, tone: iconTone } = bannerIcon(item);
  const row = useRef<HTMLLIElement>(null);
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
          onClick={() => setOpenAsk(captainId, open ? null : item.key)}
        >
          <span className="mt-0.5 flex size-4 shrink-0 items-center justify-center">
            <Icon name={iconName} aria-hidden className={cn("size-4", iconTone)} />
          </span>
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
      {open ? <Answer id={panel} captainId={captainId} item={item} /> : null}
    </li>
  );
}

function offersOther(item: QueueItem): boolean {
  return item.kind === "ask" && item.askKind !== "ship" && !isPlanAsk(item);
}

function AnswerActions({
  item,
  sending,
  actions,
  otherOpen,
  draft,
  onOpenOther,
  onPrefill,
  onLater,
}: {
  item: QueueItem;
  sending: boolean;
  actions: ReturnType<typeof itemActions>;
  otherOpen: boolean;
  draft: string | null;
  onOpenOther: () => void;
  onPrefill: (text: string) => void;
  onLater: () => void;
}) {
  const showOther = offersOther(item) && !sending && !otherOpen;
  const showLater = item.kind !== "note" && !sending;
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-2 empty:hidden">
      {sending && item.kind === "ask" ? (
        <output
          className="block max-w-full min-w-0 truncate text-muted-foreground"
          title={sendingText(item.answer)}
        >
          {sendingText(item.answer)}
        </output>
      ) : null}
      {actions.map((action, index) => (
        <ActionButton
          key={action.label}
          action={action}
          index={index}
          shortcuts={false}
          className={action.primary ? OVERVIEW_ACTION : OVERVIEW_OUTLINE_ACTION}
          onPrefill={onPrefill}
        />
      ))}
      {showOther ? (
        <Button
          type="button"
          size="sm"
          variant="ghost"
          className={cn(TAP, "text-muted-foreground")}
          aria-description={draft === null ? undefined : "Your draft answer is kept"}
          onClick={onOpenOther}
        >
          Other…
          {draft === null ? null : (
            <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-warning-text" />
          )}
        </Button>
      ) : null}
      {showLater ? (
        <Button
          type="button"
          size="sm"
          variant="ghost"
          className={cn(TAP, "gap-1.5 text-muted-foreground")}
          onClick={() => onLater()}
        >
          <Icon name="Clock" aria-hidden className="size-3.5" />
          Remind me later
        </Button>
      ) : null}
    </div>
  );
}

const itemDetail = (item: QueueItem) =>
  item.kind === "blocked" ? (item.plan ?? null) : item.detail;

function Answer({ id, captainId, item }: { id: string; captainId: string; item: QueueItem }) {
  const navigate = useBbNavigate();
  const sdk = useSdk();
  const [root, setRoot] = useState<HTMLDivElement | null>(null);
  const [draft, setDraft] = useOtherDraft(captainId, item.key);
  const [editing, setEditing] = useState(draft !== null);
  const [error, setError] = useState<string | null>(null);
  const { answer, later, fail, pending } = useItemCommands(captainId, item.key, root, setError);
  const dismiss = useDismissNote(captainId, root, setError);
  const other = editing ? (draft ?? "") : null;
  const setOther = (value: string | null) => {
    setDraft(value);
    setEditing(value !== null);
  };
  const closeAndLater = (until?: number) => {
    setOpenAsk(captainId, null);
    later(until);
  };
  const sending = isSending(item);
  const steps = isStepsAsk(item) && !sending;
  const actions =
    sending || steps
      ? []
      : itemActions(item, {
          answer,
          navigate,
          sdk,
          fail,
          requestChanges: () => setOther(draft ?? ""),
        });
  const detail = itemDetail(item);
  const showEditor = other !== null && item.kind === "ask" && !sending;

  const sendOther = (text: string, feedback?: string) => {
    if (item.kind !== "ask") return;
    root?.focus();
    setEditing(false);
    void answer(item.id, text, feedback).then((accepted) => {
      if (accepted) setDraft(null);
      return accepted;
    });
  };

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
      {steps ? (
        <GuidedSteps item={item} later={closeAndLater} onError={setError} />
      ) : (
        <>
          {showEditor ? (
            <ItemAnswerEditor
              item={item}
              compact={false}
              className="gap-2"
              value={other}
              pending={pending}
              onChange={setOther}
              onCancel={() => {
                setOther(null);
                root?.focus();
              }}
              onRefused={setError}
              onSend={sendOther}
            />
          ) : null}
          {item.kind === "note" ? (
            <NoteFooter captainId={captainId} item={item} onDismiss={dismiss} />
          ) : null}
          <AnswerActions
            item={item}
            sending={sending}
            actions={actions}
            otherOpen={other !== null}
            draft={draft}
            onOpenOther={() => setOther(draft ?? "")}
            onPrefill={setOther}
            onLater={closeAndLater}
          />
        </>
      )}
      {error ? (
        <Alert variant="destructive" role="none">
          <AlertDescription className="break-words">{error}</AlertDescription>
        </Alert>
      ) : null}
    </div>
  );
}

type TaskListing = {
  tasks: CaptainTaskItem[];
  total: number;
  truncated: boolean;
  unavailable: string[];
};

function TasksBody({ listing }: { listing: TaskListing }) {
  const more = listing.total - listing.tasks.length;
  const unavailableText =
    listing.unavailable.length === 0
      ? null
      : `Couldn't load ${listing.unavailable.join(", ")} · the other repos are listed`;
  return (
    <>
      {unavailableText === null ? null : (
        <output
          className="block truncate px-2 py-1 text-xs leading-4 text-muted-foreground"
          title={unavailableText}
        >
          {unavailableText}
        </output>
      )}
      {listing.tasks.length === 0 ? (
        unavailableText === null ? (
          <EmptyState
            message="No open tasks for this Captain. Tasks it creates or hands to crew show here; ask it to take over one made elsewhere."
            className="m-2"
          />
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
  if (external) {
    return {
      label: "Open the Drive folder",
      run: () => void navigate.experimental_openFileExternally({ target, location: null }),
    };
  }
  const info = tabs.tabs.find((tab) => tab.detail.kind === "info");
  return info === undefined
    ? null
    : { label: "Show the Drive in Info", run: () => void panel.selectTab(info.key) };
}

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
      {Array.from({ length: rows }, (_, index) => (
        <Item
          key={index}
          size="xs"
          className={cn(line && TAP, "flex-nowrap", line ? "items-center" : "items-start")}
        >
          <Skeleton
            className={cn("size-4 shrink-0 rounded motion-reduce:animate-none", !line && "mt-0.5")}
          />
          {line ? (
            <span className="flex h-5 flex-1 items-center">
              <Skeleton className="h-4 w-3/4 rounded motion-reduce:animate-none" />
            </span>
          ) : (
            <span className="flex flex-1 flex-col gap-2">
              <Skeleton className="h-4 w-3/4 rounded motion-reduce:animate-none" />
              <Skeleton className="h-3 w-1/2 rounded motion-reduce:animate-none" />
            </span>
          )}
        </Item>
      ))}
      {cards ? (
        <div className={cn("px-2 py-1", CARD_GRID)}>
          {[0, 1, 2, 3, 4, 5].map((index) => (
            <span key={index} className="flex flex-col gap-1">
              <Skeleton className="h-32 rounded-lg motion-reduce:animate-none" />
              <Skeleton className="h-5 w-1/2 rounded motion-reduce:animate-none" />
            </span>
          ))}
        </div>
      ) : null}
    </div>
  );
}
