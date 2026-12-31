import { requestNewThread } from "../../lib/new-thread";
import { SlidingDisclosure } from "./sliding-disclosure";
import { familyPanelId, FamilyColumns, threadColumns, type RowColumns } from "./thread-row-frame";
import {
  Fragment,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { createPortal } from "react-dom";
import { DndContext, DragOverlay } from "@dnd-kit/core";
import { SortableContext, verticalListSortingStrategy } from "@dnd-kit/sortable";
import {
  experimental_useSidebarThreads as useSidebarThreads,
  useBbNavigate,
  useSdk,
  type PluginSidebarThread,
  type PluginSidebarThreadsState,
  type PluginThreadListProps,
} from "@get-bb/plugin-sdk/app";
import { toast } from "sonner";
import * as z from "zod";
import { cn } from "@bb-plugins/ui/utils";
import { FailedRead, RowShimmer, Shimmer } from "../shimmer";
import { ThreadCard } from "./thread-card";
import { ThreadTitleText } from "./thread-details";
import { SlimRow } from "./slim-row";
import { ArchiveEnd } from "./archive-end";
import {
  rowActionPlan,
  type ActiveThreadShelf,
  type DispatchRowCommand,
  type ParkedShelf,
  type RowCommand,
} from "./thread-actions";
import { RowMenuArea, type RowMenuTarget } from "./row-menu";
import { SwipeRowArea, useCloseOpenSwipeRow } from "./swipe-row";
import { useCollapsedThreads } from "../../hooks/use-collapsed-threads";
import {
  useSidebarDrag,
  type SidebarDragApi,
  type SidebarProjectDrop,
} from "../../hooks/use-nest-drag";
import { usePortalScopeProps } from "@bb-plugins/ui/lib/portal-scope";
import { useLifecycle, type LifecycleApi } from "../../hooks/use-lifecycle";
import { useHiddenWorkerActivity } from "../../hooks/use-hidden-worker-activity";
import { useSettledArchivePaging } from "../../hooks/use-settled-threads";
import {
  NO_THREADS,
  useArchiveFill,
  useArchivePages,
  withArchive,
} from "../../hooks/use-archived-threads";
import { useHarnessModels } from "../../hooks/use-harness-models";
import { useSettledLineage } from "../../hooks/use-settled-lineage";
import { useCommittedEvent } from "../../hooks/use-committed-event";
import { useSidebarRefresh } from "../../hooks/use-sidebar-refresh";
import { saveAnswer, useSavedAnswer } from "../../lib/saved-answer";
import {
  forgetSettleableThreads,
  forgetSidebarActions,
  publishSettleableThreads,
  publishSidebarActions,
  usePublishNextCount,
} from "../../lib/sidebar-actions-bridge";
import {
  ARCHIVE_ACTION_KEY,
  PIN_ACTION_KEY,
  READ_ACTION_KEY,
  type ThreadActionTarget,
} from "../../lib/thread-action-target";
import {
  SETTLE_WAIT_REASON,
  SettleWaitsContext,
  usePendingThreadActions,
  useSettles,
} from "./pending-archives";
import { heldReason } from "../../lib/held";
import { asksUser, nextThreadIdAfterSettle, pickNextActionThreadId } from "../../lib/inbox";
import {
  archiveAsksFirst,
  archiveCascade,
  archiveCascades,
  isPlainThread,
} from "../../lib/optimistic-settles";
import type { SettleOwner } from "../../lib/settle-owner";
import { snoozeUntilTomorrow } from "../../lib/lifecycle";
import type { DragBatchActionKind } from "../../lib/drag-batch-action";
import { partitionCustomGroups, type ThreadGroupIconName } from "../../lib/thread-groups";
import type { ThreadGroupRecord } from "../../lib/rpc-contract";
import {
  DragBatchContext,
  useDragBatchController,
  useDragBatchSummary,
} from "../../hooks/use-drag-batch-action";
import { useBlocked, type BlockedApi } from "../../hooks/use-blocked";
import { useAutoSettle, type AutoSettleApi } from "../../hooks/use-auto-settle";
import { useThreadGroups, type ThreadGroupsApi } from "../../hooks/use-thread-groups";
import { ThreadGroupSection, type ThreadGroupActions } from "./thread-group-section";
import { ThreadGroupDialog, type ThreadGroupDialogRequest } from "./thread-group-dialog";
import type { ExtraMenuRow } from "./thread-menu-actions";

declare global {
  interface Window {
    __bbGtdSidebarNextAction?: (excludeThreadId?: string) => string | null | undefined;
  }
}
import {
  buildInboxTree,
  createShelfArrivals,
  drawnFamilyIds,
  nestDropAllowed,
  unnestDropAllowed,
  visibleInboxRows,
  type InboxShelf,
  type InboxThreadNode,
  type VisibleInboxRow,
} from "../../lib/inbox-tree";
import {
  applyProjectMove,
  groupCollapseKey,
  groupIdFromCollapseKey,
  groupRowsByProject,
  shelveHiddenFamilies,
  splitShelvedGroup,
  groupStartsCollapsed,
  isProjectGroup,
  projectDropReorderArgs,
  projectReorderArgs,
  overriddenProjectOrder,
  settleProjectOrderDrop,
  shouldGroupByProject,
  type ProjectGroup as ProjectGroupRows,
  type ProjectOrderOverride,
} from "../../lib/project-groups";
import { ProjectGroup, ShelvedGroup, SortableProjectGroup } from "./project-group";
import { ProjectFoldersPreload } from "../../hooks/use-project-folders";
import type { LineageLookup } from "../../lib/lineage";
import { isOwnWork, isShelvedThread, SIDEBAR_LIFECYCLES } from "../../lib/settled-threads";
import { isLongLivedThread, stayOpenReason } from "../../lib/long-lived";
import { useStableThreads } from "../../hooks/use-stable-threads";
import { useDismissSelection, useListSelection } from "../../hooks/use-thread-selection";
import { useSelectionMenu } from "../../hooks/use-selection-menu";
import { threadCount } from "../../lib/selection-actions";
import type { ThreadSelection } from "../../lib/thread-selection";
import { useMinuteClock } from "../../hooks/use-minute-clock";
import { NewThreadFab } from "./new-thread-fab";
import { NewCaptainDialog, type NewCaptainRequest } from "./new-captain-dialog";
import { useCaptainRoster } from "../../hooks/use-captain";
import { useAutomationThreadIds } from "../../hooks/use-automation-threads";
import { useListGate, useTimedRead, type ListGate } from "../../hooks/use-list-gate";
import { useSidebarSettings } from "../../hooks/use-sidebar-settings";
import { repoChoices } from "../../lib/new-captain";
import { MachineAppearanceProvider, useLocalMachine, useRemoteMachine } from "./machine-appearance";
import { RenameProvider } from "./inline-rename";
import {
  CompactViewportOverrideProvider,
  useIsCompactViewport,
} from "@bb-plugins/ui/hooks/use-compact-viewport";
import { usePointerCoarse } from "@bb-plugins/ui/hooks/use-pointer-coarse";
import { OverlayScrollbar } from "./overlay-scrollbar";
import { CompactButton } from "@bb-plugins/ui/button";
import { EmptyState } from "@bb-plugins/ui/empty-state";
import { TooltipProvider } from "@bb-plugins/ui/tooltip";
import {
  useInboxWindow,
  type HeaderMeasureProps,
  type InboxWindow,
} from "../../hooks/use-inbox-window";
import {
  buildInboxWindow,
  encodeWindowedNav,
  shelfKey,
  shelfInset,
  compactShelfInset,
  grid,
  depthStep,
  windowSegments,
  type InboxWindowSegment,
} from "../../lib/inbox-window";
import { handOffRowFocus } from "../../lib/row-focus";

// The Settled shelf is a view of bb's archive, so the host list is asked for
// archived threads too; `isShelvedThread` cuts it to the shelf's window and
// `isOwnWork` to the user's own threads.
export function ThreadInbox(props: PluginThreadListProps) {
  const sdk = useSdk();
  // Retry after a failed roster read remounts the list: bb's roster query
  // refetches when a new reader mounts on its error, and the plugin's own
  // reads start over with it.
  const [attempt, retry] = useReducer((count: number) => count + 1, 0);
  // bb's silent title write, the one its own inline rename makes.
  const renameThread = useCallback(
    (threadId: string, title: string) => sdk.threads.update({ threadId, title }),
    [sdk],
  );
  // bb's slot prop, not a media query, decides compact for the vendored
  // registry hooks, so the rename editor and the rows agree. One tooltip
  // provider serves every row control's hint.
  return (
    <CompactViewportOverrideProvider isCompactViewport={props.isCompactViewport}>
      <TooltipProvider>
        <RenameProvider renameThread={renameThread}>
          <SwipeRowArea enabled={props.isCompactViewport}>
            <InboxList key={attempt} {...props} onRetry={retry} />
          </SwipeRowArea>
        </RenameProvider>
      </TooltipProvider>
    </CompactViewportOverrideProvider>
  );
}

// Track layout changes near the edge while the list is at rest.
const threadFadeThresholds = Array.from({ length: 65 }, (_, index) => index / 64);

function observeThreadScrollFade(end: HTMLDivElement | null) {
  const scroller = end?.closest<HTMLElement>('[data-gtd-thread-scroll="compact"]');
  if (!end || !scroller) return;
  let frame: number | undefined;
  let depth: number | undefined;
  const schedule = () => {
    if (frame !== undefined) return;
    frame = requestAnimationFrame(() => {
      frame = undefined;
      const { bottom, height } = end.getBoundingClientRect();
      const clipped = Math.max(0, bottom - scroller.getBoundingClientRect().bottom);
      const nextDepth = Math.min(clipped, height);
      if (nextDepth === depth) return;
      depth = nextDepth;
      scroller.style.setProperty("--gtd-thread-fade-depth", `${depth}px`);
      scroller.toggleAttribute("data-gtd-thread-more-below", depth > 0);
    });
  };
  // A scroll jump, a resize or a row change can leave the intersection
  // ratio unchanged.
  scroller.addEventListener("scroll", schedule, { passive: true });
  const resize = new ResizeObserver(schedule);
  resize.observe(scroller);
  resize.observe(end);
  // The rows and the clearance: it changes height when a row is added,
  // removed or resized, which moves the strip at an unchanged scrollTop.
  const content = end.closest("[data-gtd-thread-content]");
  if (content) resize.observe(content);
  const intersection = new IntersectionObserver(schedule, {
    root: scroller,
    threshold: threadFadeThresholds,
  });
  intersection.observe(end);
  schedule();
  return () => {
    scroller.removeEventListener("scroll", schedule);
    resize.disconnect();
    intersection.disconnect();
    intersection.takeRecords();
    if (frame !== undefined) cancelAnimationFrame(frame);
    scroller.style.removeProperty("--gtd-thread-fade-depth");
    scroller.removeAttribute("data-gtd-thread-more-below");
  };
}

function InboxList({
  activeThreadId,
  activeProjectId,
  isCompactViewport,
  onNavigate,
  onRetry,
}: PluginThreadListProps & { onRetry: () => void }) {
  const sidebar = useSidebarThreads({ experimental_lifecycles: SIDEBAR_LIFECYCLES });
  const { status, projects } = sidebar;
  const workerActivity = useHiddenWorkerActivity(sidebar.threads);
  const listedThreads = useStableThreads(workerActivity.threads);
  const now = useMinuteClock();
  const lifecycle = useLifecycle(listedThreads);
  const [archivedOpen, setArchivedOpen] = useState(false);
  const archivePages = useArchivePages(archivedOpen, sidebar.experimental_hosts);
  const sidebarThreads = useMemo(
    () => withArchive(listedThreads, archivePages.threads),
    [listedThreads, archivePages.threads],
  );
  // The cut is made against the list's own clock, so a row ages off the shelf
  // while the sidebar sits open rather than on the next unrelated refresh.
  useSettledArchivePaging(sidebar, now);
  const pendingActions = usePendingThreadActions();
  const { settleOwner, settleWaits, drawnThreads, threads, unsettle } = useDrawnThreads(
    sidebarThreads,
    sidebar.threads,
    now,
    pendingActions.runAction,
  );
  // Optional enhancements stay off until the SDK confirms an explicit opt-in.
  const settings = useSidebarSettings();
  const settingValues = settings.values;
  const repositoryGroupsEnabled = settingValues?.groupThreadsByProject !== false;
  const threadGroupsEnabled = settingValues?.enableThreadGroups !== false;
  const autoSettle = useAutoSettle();
  const blocked = useBlocked();
  const threadGroups = useThreadGroups(threadGroupsEnabled);
  const [groupDialog, setGroupDialog] = useState<ThreadGroupDialogRequest | null>(null);
  const groupDialogSeq = useRef(0);
  const openCreateGroupDialog = useCommittedEvent((initialThreadIds?: readonly string[]) => {
    groupDialogSeq.current += 1;
    setGroupDialog({ seq: groupDialogSeq.current, mode: "create", initialThreadIds });
  });
  const openEditGroupDialog = useCommittedEvent((group: ThreadGroupRecord) => {
    groupDialogSeq.current += 1;
    setGroupDialog({
      seq: groupDialogSeq.current,
      mode: "edit",
      groupId: group.id,
      initialName: group.name,
      initialIcon: group.icon,
    });
  });
  const closeGroupDialog = useCommittedEvent(() => setGroupDialog(null));

  const { projectNameById, personalProjectIds, projectOrder } = useProjectMaps(projects);
  // Captain's shelf depends only on Captain-origin threads (unioned with
  // `captains` RPC ids once answered), independent of plugin availability.
  const {
    available: captainAvailable,
    expected: captainExpected,
    captainIds,
    shelvedIds,
    needsYou,
    uncounted,
    placed: captainsPlaced,
    read: captainRead,
    refetch: refetchCaptain,
  } = useCaptainRoster(threads);
  const captainProjectIds = useCaptainProjectIds(threads);
  const { automationIds, read: automationRead } = useAutomationThreadIds();
  const { lineage, undecided } = useSettledLineage(
    threads,
    drawnThreads,
    captainIds,
    automationIds,
  );
  // Closed, the shelf holds nothing, so none of this has any work.
  const archivedThreads = useMemo(
    () =>
      archivedOpen
        ? drawnThreads.filter((thread) => thread.isArchived && !isShelvedThread(thread, now))
        : NO_THREADS,
    [archivedOpen, drawnThreads, now],
  );
  const archivedLineage = useSettledLineage(
    archivedThreads,
    archivedOpen ? drawnThreads : NO_THREADS,
    captainIds,
    automationIds,
  );
  const { tree, shelves, foldRead, foldingThreads, toggleThread, revealFamily } = useInboxTree(
    threads,
    lifecycle,
    captainIds,
    automationIds,
    lineage,
    undecided,
    archivedThreads,
    archivedLineage,
    blocked.marks,
  );
  const archiveFill = useArchiveFill(
    archivedOpen,
    archivePages,
    shelves.archived.reduce((roots, row) => (row.depth === 0 ? roots + 1 : roots), 0),
    archivedLineage.undecided.size > 0,
  );
  const archive = sidebar.experimental_archived;
  const localMachine = useLocalMachine(settingValues?.localMachineId, settingValues !== undefined);
  const archiveRead = useTimedRead({
    name: "settled threads",
    state: archive?.status === "error" ? "failed" : (archive?.status ?? "ready"),
    // With no page loaded, bb's next page is the first one again.
    retry: () => archive?.fetchNextPage(),
  });
  const gate = useListGate([
    lifecycle.read,
    workerActivity.read,
    automationRead,
    blocked.read,
    foldRead,
    threadGroups.read,
    settings.read,
    archiveRead,
    captainRead,
  ]);
  /** Whether the list was on screen before this render. */
  const drawn = useRef(false);
  useEffect(() => {
    drawn.current = status === "ready" && gate.open;
  });
  useSidebarRefresh(refetchCaptain, workerActivity.refresh);
  const captainsAttention = useMemo(
    () => attentionTotal(shelves.captains, needsYou),
    [shelves.captains, needsYou],
  );
  const shelvedTotal = shelvedCount(shelves) - shelves.archived.length + undecided.size;
  usePublishNextCount(status === "ready" && gate.countable ? shelves.nextAction.length : 0);
  const grouped = repositoryGroupsEnabled && shouldGroupByProject(shelves, captainProjectIds);
  const { isGroupCollapsed: isProjectGroupCollapsed, toggleGroup: toggleProjectGroup } =
    useCollapsedGroups();
  const customGroupById = useMemo(
    () => new Map(threadGroups.groups.map((group) => [group.id, group])),
    [threadGroups.groups],
  );
  const isGroupCollapsed = useCallback(
    (key: string) => {
      const id = groupIdFromCollapseKey(key);
      if (id !== null) {
        const custom = customGroupById.get(id);
        if (custom !== undefined) return custom.collapsed;
      }
      return isProjectGroupCollapsed(key);
    },
    [customGroupById, isProjectGroupCollapsed],
  );
  const toggleGroup = useCommittedEvent((key: string) => {
    const id = groupIdFromCollapseKey(key);
    if (id !== null) {
      const custom = customGroupById.get(id);
      if (custom !== undefined) {
        void threadGroups.updateGroup({ groupId: custom.id, collapsed: !custom.collapsed });
        return;
      }
    }
    toggleProjectGroup(key);
  });
  const { orderedProjectIds, onProjectDrop, moveProject } = useProjectReorder(projectOrder);
  const groupedShelves = useGroupedShelves(
    shelves,
    orderedProjectIds,
    personalProjectIds,
    captainProjectIds,
    shelvedIds,
    threadGroups.groups,
  );
  const {
    pinned,
    captains,
    blocked: blockedGroups,
    nextAction,
    waiting,
    slopcop,
    automation,
    snoozed,
  } = groupedShelves;
  const loadingColumns = useLoadingColumns(
    groupedShelves,
    { listed: status === "ready", known: gate.known, captainExpected },
    repositoryGroupsEnabled,
  );
  const {
    shelfViews,
    windowLayout,
    captainsOpen,
    blockedOpen,
    waitingOpen,
    slopcopOpen,
    automationOpen,
    snoozedOpen,
    settledOpen,
  } = useShelfWindow(groupedShelves, grouped, isGroupCollapsed, {
    expanded: archivedOpen,
    onToggle: () => setArchivedOpen((open) => !open),
  });
  const visibleActiveRows = useMemo(
    () =>
      collectVisibleActiveRows(
        [
          ["pinned", pinned],
          ["captains", captainsOpen ? captains : []],
          ["blocked", blockedOpen ? blockedGroups : []],
          ["nextAction", nextAction],
          ["waiting", waitingOpen ? waiting : []],
          ["slopcop", slopcopOpen ? slopcop : []],
          ["automation", automationOpen ? automation : []],
        ],
        grouped,
        isGroupCollapsed,
      ),
    [
      pinned,
      captains,
      captainsOpen,
      blockedGroups,
      blockedOpen,
      nextAction,
      waiting,
      waitingOpen,
      slopcop,
      slopcopOpen,
      automation,
      automationOpen,
      grouped,
      isGroupCollapsed,
    ],
  );
  const visibleSnoozedRows = useMemo(
    () =>
      snoozedOpen ? collectVisibleShelfRows("snoozed", snoozed, grouped, isGroupCollapsed) : [],
    [snoozedOpen, snoozed, grouped, isGroupCollapsed],
  );
  // Settled draws flat, so its rows are the ones in view.
  const visibleSettledRows = settledOpen ? shelves.settled : [];
  const {
    onNewThread,
    onNewThreadFab,
    newCaptain,
    onNewCaptain,
    closeNewCaptain,
    onCaptainStarted,
    captainRepos,
  } = useNewThreadActions({ activeProjectId, onNavigate, projects, captainProjectIds });
  // One drag context for both payloads (lib/sidebar-drag): a row onto a row
  // nests, a row onto a project header lifts it back out, and a group header
  // onto another group reorders its project. Desktop only: the compact
  // viewport has no drag.
  // Committed, not memoized on `threads`: a new roster must not hand every
  // row a new `drag` prop and redraw it.
  const titleFor = useCommittedEvent((threadId: string) => {
    const thread = threads.find((candidate) => candidate.id === threadId);
    return thread === undefined ? null : thread.displayTitle;
  });
  const { onAnyDragEnd, onClickCapture } = useDragClickGuard();
  const sidebarDrag = useSidebarDrag({
    onNestedUnder: revealFamily,
    onProjectDrop,
    onAnyDragEnd,
  });
  const drag = isCompactViewport ? undefined : sidebarDrag.drag;
  const portalScope = usePortalScopeProps();
  const renderRow = (shelf: InboxShelf, row: VisibleInboxRow) => {
    const thread = row.node.thread;
    if (isParked(shelf)) {
      return (
        <SlimRow
          host={markedHost(thread, captainIds)}
          model={modelOf(thread)}
          isUnread={row.isUnread}
          thread={thread}
          isActive={thread.id === activeThreadId}
          shelf={shelf}
          wakeAt={shelf === "snoozed" ? lifecycle.wakeAtFor(thread) : null}
          depth={row.depth}
          childCount={row.node.children.length}
          expanded={row.expanded}
          guides={row.guides}
          lastChild={row.lastChild}
          toggleThread={toggleThread}
          isCompactViewport={isCompactViewport}
          command={command}
        />
      );
    }
    return (
      <ThreadCard
        host={markedHost(thread, captainIds)}
        model={modelOf(thread)}
        isUnread={row.isUnread}
        thread={thread}
        shelf={shelf}
        depth={row.depth}
        parentId={row.parentId}
        childCount={row.node.children.length}
        expanded={row.expanded}
        guides={row.guides}
        lastChild={row.lastChild}
        statusThread={row.statusThread}
        toggleThread={toggleThread}
        isActive={thread.id === activeThreadId}
        canPark={canParkFamily(row.node, lifecycle)}
        isCompactViewport={isCompactViewport}
        command={command}
        drag={drag}
        dropAllowed={threadDropAllowed(drag, tree, thread.id, captainIds)}
        blockedReason={blocked.marks.get(thread.id)?.reason}
        needsYou={needsYou[thread.id] ?? (uncounted.has(thread.id) ? undefined : 0)}
      />
    );
  };
  const renderRows = (shelf: InboxShelf, key: string, rows: readonly VisibleInboxRow[]) => {
    const start = windowLayout.rowsStart.get(key);
    return start === undefined
      ? null
      : windowedRows(
          inboxWindow,
          start,
          rows,
          foldingThreads,
          {
            grouped,
            besideFolders: startsBesideFolders(shelf, key, grouped),
            captainIds,
          },
          (row) => renderRow(shelf, row),
        );
  };
  const renderCustomGroup = (shelf: InboxShelf, group: ProjectGroupRows) => {
    const meta = group.customGroup!;
    const key = groupCollapseKey(shelf, group.projectId);
    const memberRows = group.rows.filter((row) => row.depth === 0);
    const allPinned = memberRows.length > 0 && memberRows.every((row) => row.node.thread.isPinned);
    const canSnoozeAny = memberRows.some(
      (row) => !isLongLivedThread(row.node.thread) && canParkFamily(row.node, lifecycle),
    );
    const canSettleAny = memberRows.some(
      (row) =>
        !row.node.thread.isArchived &&
        !isLongLivedThread(row.node.thread) &&
        !settleOwner.isBusy(row.node.thread.id),
    );
    return (
      <ThreadGroupSection
        key={group.projectId}
        meta={meta}
        families={group.families}
        threadIds={rowThreadIds(group.rows)}
        expanded={!isGroupCollapsed(key)}
        allPinned={allPinned}
        canSnoozeAny={canSnoozeAny}
        canSettleAny={canSettleAny}
        isCompactViewport={isCompactViewport}
        onToggle={() => toggleGroup(key)}
        actions={customGroupActions}
        measureRef={inboxWindow.measureRef}
        measureIndex={windowLayout.headerIndex.get(key)}
      >
        {renderRows(shelf, key, group.rows)}
      </ThreadGroupSection>
    );
  };
  const renderGroups = (shelf: InboxShelf, groups: readonly ProjectGroupRows[]) => {
    const shelvedContext: ShelvedGroupContext = {
      isGroupCollapsed,
      toggleGroup,
      isCompactViewport,
      measureRef: inboxWindow.measureRef,
      headerIndex: windowLayout.headerIndex,
      renderRows,
    };
    if (!grouped) {
      const { custom, flat, shelved: shelvedGroup } = splitShelvedGroup(groups);
      return (
        <>
          {custom.map((group) => renderCustomGroup(shelf, group))}
          {flat.length > 0 || custom.length === 0 ? (
            <ul className="flex flex-col">{renderRows(shelf, shelfKey(shelf), flat)}</ul>
          ) : null}
          {renderShelvedGroup(shelf, shelvedGroup, shelvedContext)}
        </>
      );
    }
    const groupIds = groups.filter(isProjectGroup).map((group) => group.projectId);
    // The shelf's sortable list is its groups that bb can reorder, in
    // rendered order: the personal project and any stale id are out — never
    // draggable, never a landing spot — while staying put where they render.
    const sortableIds = isCompactViewport
      ? []
      : groupIds.filter((projectId) => orderedProjectIds.includes(projectId));
    const renderGroup = (group: ProjectGroupRows) => {
      if (group.customGroup !== undefined) return renderCustomGroup(shelf, group);
      if (group.shelved === true) return renderShelvedGroup(shelf, group, shelvedContext);
      if (group.ungrouped) {
        return (
          <ul key={shelfKey(shelf)} className="flex flex-col">
            {renderRows(shelf, shelfKey(shelf), group.rows)}
          </ul>
        );
      }
      const key = groupCollapseKey(shelf, group.projectId);
      const Group = sortableIds.includes(group.projectId) ? SortableProjectGroup : ProjectGroup;
      return (
        <Group
          key={group.projectId}
          projectId={group.projectId}
          name={projectNameById.get(group.projectId) ?? "Unknown project"}
          families={group.families}
          threadIds={rowThreadIds(group.rows)}
          attention={group.attention}
          expanded={!isGroupCollapsed(key)}
          onToggle={() => toggleGroup(key)}
          onNewThread={onNewThread}
          {...projectMoveProps(group.projectId, groupIds, orderedProjectIds, moveProject)}
          isCompactViewport={isCompactViewport}
          shelf={shelf}
          dropAllowed={projectDropAllowed(drag, tree, group.projectId)}
          measureRef={inboxWindow.measureRef}
          measureIndex={windowLayout.headerIndex.get(key)}
        >
          {renderRows(shelf, key, group.rows)}
        </Group>
      );
    };
    return (
      <SortableContext id={shelf} items={sortableIds} strategy={verticalListSortingStrategy}>
        {groups.map(renderGroup)}
      </SortableContext>
    );
  };

  // The ghost rides the pointer only for a dragged row; a dragged group
  // moves itself through the sortable's transform instead.
  const dragSource = sidebarDrag.drag.source;
  const dragGhostTitle = dragSource?.kind === "thread" ? titleFor(dragSource.threadId) : null;
  const { command, settleBatch, prepareSettle, canSettle } = useRowCommands({
    activeThreadId,
    onNavigate,
    lifecycle,
    unsettle,
    visibleActiveRows,
    threads: drawnThreads,
    settleOwner,
    runAction: pendingActions.runAction,
    openNewCaptain: onNewCaptain,
  });

  // Shared Next-Action advance contract (for t3-composer and external callers).
  // Undefined says the list has not loaded, null that nothing is left to do.
  const getNextActionThreadId = useCommittedEvent((excludeThreadId?: string) => {
    if (status !== "ready" || !gate.known) return undefined;
    const ids = visibleActiveRows
      .filter(
        ({ shelf, row: { node } }) =>
          shelf === "nextAction" &&
          !settleOwner.isSettling(node.thread.id) &&
          // A subthread or a group member can sit here blocked or held, with nothing to do on it.
          heldReason(node.thread) === undefined &&
          (!blocked.marks.has(node.thread.id) || asksUser(node.thread)),
      )
      .map((entry) => entry.row.node.thread.id);
    return pickNextActionThreadId(ids, excludeThreadId);
  });
  useLayoutEffect(() => {
    window.__bbGtdSidebarNextAction = getNextActionThreadId;
    return () => {
      if (window.__bbGtdSidebarNextAction === getNextActionThreadId) {
        delete window.__bbGtdSidebarNextAction;
      }
    };
  }, [getNextActionThreadId]);

  // Desktop drag-to-settle / drag-to-wake / drag-to-unsettle controller.
  const getDragBatchCandidates = useCommittedEvent((kind: DragBatchActionKind) => {
    if (kind === "settle") {
      const orderedIds = visibleActiveRows.map((entry) => entry.row.node.thread.id);
      const eligibleIds = new Set(orderedIds.filter((id) => canSettle(id)));
      return { orderedIds, eligibleIds };
    }
    if (kind === "wake") {
      const orderedIds = visibleSnoozedRows.map((row) => row.node.thread.id);
      return { orderedIds, eligibleIds: new Set(orderedIds) };
    }
    const orderedIds = visibleSettledRows.map((row) => row.node.thread.id);
    const eligibleIds = new Set(orderedIds.filter((id) => !settleOwner.isBusy(id)));
    return { orderedIds, eligibleIds };
  });
  const onCommitDragBatch = useCommittedEvent(
    (kind: DragBatchActionKind, threadIds: readonly string[]) => {
      if (threadIds.length === 0) return;
      if (kind === "settle") {
        if (threadIds.length === 1) command({ kind: "settle", threadId: threadIds[0]! });
        else settleBatch(threadIds);
        return;
      }
      if (kind === "wake") {
        handOffRowFocus(document, threadIds[0]!);
        for (const id of threadIds) lifecycle.unsnooze(id);
        return;
      }
      handOffRowFocus(document, threadIds[0]!);
      for (const id of threadIds) void unsettle(id);
    },
  );
  const dragBatch = useDragBatchController({
    enabled: !isCompactViewport,
    getCandidates: getDragBatchCandidates,
    onCommit: onCommitDragBatch,
    onAnyDragEnd,
  });

  // Group-level header actions (rename, icon, pin, snooze, settle, ungroup).
  const onRenameGroup = useCommittedEvent((groupId: string) => {
    const group = customGroupById.get(groupId);
    if (group !== undefined) openEditGroupDialog(group);
  });
  const onChangeGroupIcon = useCommittedEvent((groupId: string, icon: ThreadGroupIconName) => {
    void threadGroups.updateGroup({ groupId, icon });
  });
  const onPinGroup = useCommittedEvent((groupId: string, pin: boolean) => {
    const group = customGroupById.get(groupId);
    if (group === undefined) return;
    for (const threadId of group.threadIds) {
      const thread = drawnThreads.find((entry) => entry.id === threadId && !entry.isArchived);
      if (thread !== undefined && thread.isPinned !== pin) {
        pendingActions.runAction({ id: thread.id }, PIN_ACTION_KEY);
      }
    }
  });
  const onSnoozeGroup = useCommittedEvent((groupId: string) => {
    const group = customGroupById.get(groupId);
    if (group === undefined) return;
    const until = snoozeUntilTomorrow(new Date());
    for (const threadId of group.threadIds) {
      const thread = drawnThreads.find((entry) => entry.id === threadId && !entry.isArchived);
      if (thread !== undefined && !isLongLivedThread(thread) && lifecycle.canPark(thread)) {
        lifecycle.snooze(thread.id, until);
      }
    }
  });
  const onSettleGroup = useCommittedEvent((groupId: string) => {
    const group = customGroupById.get(groupId);
    if (group === undefined) return;
    const eligible = group.threadIds.filter((id) => canSettle(id));
    if (eligible.length === 1) command({ kind: "settle", threadId: eligible[0]! });
    else if (eligible.length > 1) settleBatch(eligible);
  });
  const onUngroup = useCommittedEvent((groupId: string) => {
    void threadGroups.deleteGroup(groupId);
  });
  const customGroupActions: ThreadGroupActions = {
    onRename: onRenameGroup,
    onChangeIcon: onChangeGroupIcon,
    onPinGroup,
    onSnoozeGroup,
    onSettleGroup,
    onUngroup,
  };

  const resolveMenuTarget = (threadId: string) =>
    menuTargetFor(
      shelves,
      threadId,
      lifecycle,
      command,
      settleOwner,
      blocked,
      autoSettle,
      threadGroups,
      openCreateGroupDialog,
    );
  const selection = useListSelection(windowLayout.threadIds, activeThreadId, !isCompactViewport);
  const selectionMenu = useSelectionMenu({
    selection,
    threads: drawnThreads,
    lifecycle,
    prepareSettle,
    unsettle,
  });
  const resolveSelection = (ids: ReadonlySet<string>) => {
    const drawnIds = new Set(
      windowLayout.items.flatMap((item) => (item.kind === "row" ? [item.row.node.thread.id] : [])),
    );
    const listed = new Map(
      (Object.keys(shelves) as InboxShelf[]).flatMap((shelf) =>
        shelves[shelf].map((row) => [row.node.thread.id, { shelf, row }] as const),
      ),
    );
    const rows = [...ids].flatMap((id) => {
      const entry = listed.get(id);
      if (entry === undefined) return [];
      const { shelf, row } = entry;
      const plan = listedRowPlan(shelf, row, lifecycle, command, settleOwner);
      return [{ thread: row.node.thread, plan }];
    });
    if (rows.length === 0) return null;
    return selectionMenu(rows, rows.filter(({ thread }) => !drawnIds.has(thread.id)).length);
  };
  const scrollRef = useRef<HTMLDivElement>(null);
  const isCoarsePointer = usePointerCoarse();
  const closeOpenSwipeRow = useCloseOpenSwipeRow();
  const focusedRow = useFocusedRow();
  const inboxWindow = useInboxWindow({
    layout: windowLayout,
    scrollRef,
    isCompactViewport,
    isCoarsePointer,
    activeThreadId,
    focusedThreadId: focusedRow.focusedThreadId,
    draggedThreadId: dragSource?.kind === "thread" ? dragSource.threadId : null,
  });
  const listDrawn = status === "ready" && gate.open;
  // The mounted rows alone: a folded or offscreen one reads no model.
  const modelOf = useHarnessModels(
    listDrawn
      ? [...inboxWindow.mounted].flatMap((index) => {
          const item = windowLayout.items[index];
          return item?.kind === "row" ? [item.row.node.thread] : [];
        })
      : NO_THREADS,
  );

  return (
    <MachineAppearanceProvider
      localMachineId={localMachine}
      knownMachines={sidebar.experimental_hosts}
    >
      {pendingActions.runners}
      {grouped ? <ProjectFoldersPreload /> : null}
      <SettleWaitsContext.Provider value={settleWaits}>
        <DragBatchContext.Provider value={dragBatch}>
          <DndContext {...sidebarDrag.contextProps}>
            <DragBatchListFrame
              style={
                {
                  "--gtd-shelf-inset": `${isCompactViewport ? compactShelfInset : shelfInset}px`,
                  "--gtd-row-gap": `${grid}px`,
                  "--gtd-depth-step": `${depthStep}px`,
                } as React.CSSProperties
              }
              onClickCapture={onClickCapture}
            >
              <RowMenuArea
                resolveTarget={resolveMenuTarget}
                selection={selection}
                resolveSelection={resolveSelection}
                isCompactViewport={isCompactViewport}
                ref={scrollRef}
                data-gtd-thread-scroll={isCompactViewport ? "compact" : "desktop"}
                className={cn(
                  "relative min-h-0 flex-1 px-2",
                  !isCompactViewport && "overflow-y-auto pb-2",
                )}
                onFocus={focusedRow.onFocus}
                onBlur={focusedRow.onBlur}
                onScroll={isCompactViewport ? closeOpenSwipeRow : undefined}
              >
                <div data-gtd-thread-content="">
                  <InboxContent
                    status={status}
                    gate={gate}
                    count={shelvedTotal}
                    hasArchived={shelves.archived.length > 0}
                    loadingColumns={loadingColumns}
                    isCompactViewport={isCompactViewport}
                    onRetry={onRetry}
                  >
                    {shelfViews.map(({ shelf, label, fold }) =>
                      groupedShelves[shelf].length > 0 ||
                      shelf === "archived" ||
                      (shelf === "settled" && undecided.size > 0) ? (
                        <Shelf
                          key={label}
                          label={label}
                          count={shelves[shelf].length}
                          attention={shelf === "captains" ? captainsAttention : 0}
                          isCompactViewport={isCompactViewport}
                          fold={fold}
                          drawn={drawn}
                          measureRef={inboxWindow.measureRef}
                          measureIndex={windowLayout.headerIndex.get(shelfKey(shelf))}
                        >
                          {shelf === "captains" && !captainsPlaced ? (
                            <PlaceholderRows
                              columns="shelf"
                              count={shelves.captains.length}
                              isCompactViewport={isCompactViewport}
                            />
                          ) : (
                            renderGroups(shelf, groupedShelves[shelf])
                          )}
                          {shelf === "settled" && undecided.size > 0 ? (
                            <PlaceholderRows
                              columns={grouped ? "shelf" : "flat"}
                              count={1}
                              isCompactViewport={isCompactViewport}
                            />
                          ) : null}
                          {shelf === "archived" ? (
                            <ArchiveEnd
                              state={archiveFill.state}
                              isEmpty={shelves.archived.length === 0}
                              onShowMore={archiveFill.showMore}
                              onRetry={archivePages.retry}
                            >
                              <PlaceholderRows
                                columns={grouped ? "shelf" : "flat"}
                                count={shelves.archived.length === 0 ? 3 : 1}
                                isCompactViewport={isCompactViewport}
                              />
                            </ArchiveEnd>
                          ) : null}
                        </Shelf>
                      ) : null,
                    )}
                  </InboxContent>
                  {isCompactViewport ? (
                    <div ref={observeThreadScrollFade} data-gtd-thread-scroll-end="" aria-hidden />
                  ) : null}
                </div>
              </RowMenuArea>
              {selection === null ? null : <SelectionStatus selection={selection} />}
              {isCompactViewport ? (
                <NewThreadFab onPress={onNewThreadFab} />
              ) : (
                <>
                  <DragBatchIndicator />
                  <OverlayScrollbar scrollRef={scrollRef} />
                </>
              )}
            </DragBatchListFrame>
            {captainAvailable ? (
              <NewCaptainDialog
                request={newCaptain}
                repos={captainRepos}
                reposStatus={status}
                onClose={closeNewCaptain}
                onStarted={onCaptainStarted}
              />
            ) : null}
            {threadGroupsEnabled ? (
              <ThreadGroupDialog
                request={groupDialog}
                onClose={closeGroupDialog}
                onCreate={threadGroups.createGroup}
                onUpdate={threadGroups.editGroup}
              />
            ) : null}
            {/* The ghost rides the pointer from document.body, clear of the list's
          scroll clip, so the rows themselves never shift under the drag. */}
            {createPortal(
              <div {...portalScope}>
                <DragOverlay dropAnimation={null}>
                  {dragGhostTitle === null ? null : <NestDragGhost title={dragGhostTitle} />}
                </DragOverlay>
              </div>,
              document.body,
            )}
          </DndContext>
        </DragBatchContext.Provider>
      </SettleWaitsContext.Provider>
    </MachineAppearanceProvider>
  );
}

/**
 * Marks the list root with `data-gtd-batch-dragging` only while a drag-batch
 * gesture is active, isolated here so toggling it never re-renders InboxList.
 */
function DragBatchListFrame({
  style,
  onClickCapture,
  children,
}: {
  style: React.CSSProperties;
  onClickCapture: (event: React.MouseEvent) => void;
  children: React.ReactNode;
}) {
  const { kind } = useDragBatchSummary();
  return (
    <div
      data-gtd-sidebar-thread-list=""
      data-gtd-batch-dragging={kind === null ? undefined : "true"}
      style={style}
      className="relative flex min-h-0 flex-1 flex-col"
      onClickCapture={onClickCapture}
    >
      {children}
    </div>
  );
}

/** Says how many threads are selected, and lets Escape or a press elsewhere clear them. */
function SelectionStatus({ selection }: { selection: ThreadSelection }) {
  const count = useDismissSelection(selection);
  return <output className="sr-only">{count === 0 ? "" : `${threadCount(count)} selected`}</output>;
}

function rowThreadIds(rows: readonly VisibleInboxRow[]): string[] {
  return rows.map(({ node }) => node.thread.id);
}

const DRAG_BATCH_VERB: Record<DragBatchActionKind, string> = {
  settle: "Settle",
  wake: "Wake",
  unsettle: "Un-settle",
};

/** Non-layout-shifting pill shown when dragging across 2+ rows. */
function DragBatchIndicator() {
  const { kind, count } = useDragBatchSummary();
  if (kind === null || count < 2) return null;
  return (
    <output
      aria-live="polite"
      data-gtd-batch-indicator=""
      className="gtd-batch-indicator pointer-events-none absolute inset-x-3 bottom-2 z-10 flex items-center justify-between gap-2 rounded-md border border-border-hairline bg-popover px-2.5 py-1.5 text-xs text-popover-foreground shadow-md"
    >
      <span className="truncate font-medium">
        {DRAG_BATCH_VERB[kind]} {count} threads
      </span>
      <span className="shrink-0 text-2xs text-muted-foreground">Esc to cancel</span>
    </output>
  );
}

interface ShelvedGroupContext {
  isGroupCollapsed: (key: string) => boolean;
  toggleGroup: (key: string) => void;
  isCompactViewport: boolean;
  measureRef: (element: Element | null) => void;
  headerIndex: ReadonlyMap<string, number>;
  renderRows: (shelf: InboxShelf, key: string, rows: readonly VisibleInboxRow[]) => React.ReactNode;
}

/** A shelf's Shelved group, under its own folding header; nothing when the shelf has none. */
function renderShelvedGroup(
  shelf: InboxShelf,
  group: ProjectGroupRows | undefined,
  context: ShelvedGroupContext,
) {
  if (group === undefined) return null;
  const key = groupCollapseKey(shelf, group.projectId);
  return (
    <ShelvedGroup
      key={key}
      families={group.families}
      expanded={!context.isGroupCollapsed(key)}
      onToggle={() => context.toggleGroup(key)}
      isCompactViewport={context.isCompactViewport}
      measureRef={context.measureRef}
      measureIndex={context.headerIndex.get(key)}
    >
      {context.renderRows(shelf, key, group.rows)}
    </ShelvedGroup>
  );
}

/**
 * Any project holding a Captain-origin root thread draws flat on every shelf
 * and is excluded from New Captain repo choices.
 */
function useCaptainProjectIds(threads: readonly PluginSidebarThread[]): ReadonlySet<string> {
  return useMemo(() => {
    const ids = new Set<string>();
    for (const thread of threads) {
      if (isLongLivedThread(thread)) ids.add(thread.projectId);
    }
    return ids;
  }, [threads]);
}

/** The Captains shelf's Needs you items, summed. */
function attentionTotal(
  rows: readonly VisibleInboxRow[],
  needsYou: Readonly<Record<string, number>>,
): number {
  return rows.reduce((sum, row) => sum + (needsYou[row.node.thread.id] ?? 0), 0);
}

function shelvedCount(shelves: Record<InboxShelf, readonly VisibleInboxRow[]>): number {
  return Object.values(shelves).reduce((total, rows) => total + rows.length, 0);
}

/**
 * bb's list as the inbox draws it, with each instant settle drawn on it
 * (lib/settle-owner). Everything that acts on a thread (the advance, the
 * palette's Settle, menus) keeps reading bb's own list.
 */
function useDrawnThreads(
  sidebarThreads: readonly PluginSidebarThread[],
  bbThreads: readonly PluginSidebarThread[],
  now: number,
  runAction: (thread: ThreadActionTarget, actionKey: string) => void,
) {
  const settles = useSettles(sidebarThreads, bbThreads, (thread) =>
    runAction({ id: thread.id }, ARCHIVE_ACTION_KEY),
  );
  const threads = useMemo(
    () => settles.threads.filter((thread) => isShelvedThread(thread, now)),
    [now, settles.threads],
  );
  const settleOwner = settles.owner;
  /** Answers whether the thread came back. */
  const unsettle = useCommittedEvent(async (threadId: string) => {
    const thread = sidebarThreads.find((entry) => entry.id === threadId);
    if (thread === undefined) return false;
    return isShelvedThread(thread, now)
      ? settleOwner.unsettle(thread)
      : settleOwner.unarchiveFamily(thread);
  });
  return {
    settleOwner,
    settleWaits: settles.waits,
    drawnThreads: settles.threads,
    threads,
    unsettle,
  };
}

function useProjectMaps(projects: PluginSidebarThreadsState["projects"]) {
  const projectNameById = useMemo(
    () => new Map(projects.map((project) => [project.id, project.name])),
    [projects],
  );
  // Threads without a project sit in bb's implicit personal project. Their
  // group trails the real projects in every shelf.
  const personalProjectIds = useMemo(
    () => new Set(projects.filter((project) => project.isPersonal).map((project) => project.id)),
    [projects],
  );
  // bb's project order — the same sortKey order `bb project list` reports —
  // with the personal project left out: it trails every shelf and bb refuses
  // to reorder it, so it is never a move anchor.
  const projectOrder = useMemo(
    () => projects.filter((project) => !project.isPersonal).map((project) => project.id),
    [projects],
  );
  return { projectNameById, personalProjectIds, projectOrder };
}

/** New thread (header `+`, phone pill) and New Captain, opened from the list. */
function useNewThreadActions({
  activeProjectId,
  onNavigate,
  projects,
  captainProjectIds,
}: {
  activeProjectId: PluginThreadListProps["activeProjectId"];
  onNavigate: PluginThreadListProps["onNavigate"];
  projects: PluginSidebarThreadsState["projects"];
  captainProjectIds: ReadonlySet<string>;
}) {
  const navigate = useBbNavigate();
  const compact = useIsCompactViewport();
  const onNewThread = useCommittedEvent((projectId: string | null) => {
    // The drawer closes on navigation. Restore focus to its trigger when the pill disappears.
    const opener = compact ? document.querySelector<HTMLElement>('[data-sidebar="trigger"]') : null;
    requestNewThread(
      projectId,
      () =>
        navigate.toCompose({
          ...(projectId === null ? {} : { projectId }),
          focusPrompt: true,
        }),
      opener,
    );
    onNavigate();
  });
  // The phone pill starts a thread in the project on screen, if any.
  const onNewThreadFab = useCommittedEvent(() => onNewThread(activeProjectId));
  const [newCaptain, setNewCaptain] = useState<NewCaptainRequest | null>(null);
  const newCaptainSeq = useRef(0);
  const onNewCaptain = useCommittedEvent(() => {
    newCaptainSeq.current += 1;
    setNewCaptain({ seq: newCaptainSeq.current, projectId: activeProjectId });
  });
  const closeNewCaptain = useCommittedEvent(() => setNewCaptain(null));
  const onCaptainStarted = useCommittedEvent((threadId: string) => {
    setNewCaptain(null);
    navigate.toThread(threadId);
    onNavigate();
  });
  const captainRepos = useMemo(
    () => (newCaptain === null ? [] : repoChoices(projects, captainProjectIds)),
    [newCaptain, projects, captainProjectIds],
  );
  return {
    onNewThread,
    onNewThreadFab,
    newCaptain,
    onNewCaptain,
    closeNewCaptain,
    onCaptainStarted,
    captainRepos,
  };
}

/**
 * The pointerup that ends a drag still fires click where it lands; the guard
 * keeps that trailing click from folding a group or opening a row the drag
 * was dropped on.
 */
function useDragClickGuard() {
  const lastDragEndAt = useRef(0);
  const onAnyDragEnd = useCommittedEvent(() => {
    lastDragEndAt.current = performance.now();
  });
  const onClickCapture = useCommittedEvent((event: React.MouseEvent) => {
    if (performance.now() - lastDragEndAt.current < 200) {
      event.preventDefault();
      event.stopPropagation();
    }
  });
  return { onAnyDragEnd, onClickCapture };
}

/** The GTD moves that lead a listed row's menu. */
function listedRowPlan(
  shelf: InboxShelf,
  { node }: VisibleInboxRow,
  lifecycle: LifecycleApi,
  command: DispatchRowCommand,
  settleOwner: SettleOwner,
) {
  const parked = isParked(shelf);
  return rowActionPlan(
    parked ? shelf : "active",
    node.thread.id,
    !parked && canParkFamily(node, lifecycle),
    command,
    parked ? null : stayOpenReason(node.thread),
    settleOwner.isBusy(node.thread.id) ? SETTLE_WAIT_REASON : null,
  );
}

/**
 * The shared menu asks for its row as the list has it now, so an open menu
 * follows the thread's state and closes when the thread leaves the list.
 */
function menuTargetFor(
  shelves: Record<InboxShelf, readonly VisibleInboxRow[]>,
  threadId: string,
  lifecycle: LifecycleApi,
  command: DispatchRowCommand,
  settleOwner: SettleOwner,
  blocked: BlockedApi,
  autoSettle: AutoSettleApi,
  threadGroups: ThreadGroupsApi,
  openCreateGroupDialog: (initialThreadIds?: readonly string[]) => void,
): RowMenuTarget | null {
  for (const shelf of Object.keys(shelves) as InboxShelf[]) {
    const row = shelves[shelf].find((entry) => entry.node.thread.id === threadId);
    if (row === undefined) continue;
    const parked = isParked(shelf);
    const extraRows: ExtraMenuRow[] = [];

    const mark = parked ? undefined : blocked.marks.get(threadId);
    if (mark !== undefined) {
      extraRows.push({
        key: "gtd/not-blocked",
        label: "Not blocked",
        detail: mark.reason,
        icon: "Blocked",
        run: () => {
          // A subthread stays under its parent and a member in its group.
          const leaving =
            shelf === "blocked" &&
            row.depth === 0 &&
            threadGroups.groupForThread(threadId) === undefined;
          handOffRowFocus(document, threadId, leaving);
          blocked.clear(threadId);
        },
      });
    }

    const behavior = autoSettle.behaviorFor(threadId);
    extraRows.push({
      key: "gtd/auto-settle",
      label: "Auto-settle",
      detail: behavior === "never" ? "Never" : "Default",
      read: autoSettle.read,
      icon: "Clock",
      choices: {
        heading: "Auto-settle",
        items: [
          { id: "default", label: "Default", selected: behavior === "default" },
          { id: "never", label: "Never", selected: behavior === "never" },
        ],
      },
      run: (value) => {
        if (value === "default" || value === "never") {
          autoSettle.setBehavior(threadId, value);
        }
      },
    });

    if (threadGroups.enabled) {
      const currentGroup = threadGroups.groupForThread(threadId);
      const groupItems: { id: string; label: string; selected: boolean }[] = [
        { id: "__new__", label: "New group…", selected: false },
        ...threadGroups.groups.map((group) => ({
          id: `group:${group.id}`,
          label: group.name,
          selected: currentGroup?.id === group.id,
        })),
      ];
      if (currentGroup !== undefined) {
        groupItems.push(
          { id: "__remove__", label: `Remove from ${currentGroup.name}`, selected: false },
          { id: "__ungroup__", label: `Ungroup ${currentGroup.name}`, selected: false },
        );
      }
      extraRows.push({
        key: "gtd/group",
        label: "Group",
        ...(currentGroup === undefined ? {} : { detail: currentGroup.name }),
        icon: "Layers",
        read: threadGroups.read,
        choices: {
          heading: currentGroup === undefined ? "Add to group" : `Group (${currentGroup.name})`,
          items: groupItems,
        },
        run: (value) => {
          if (value === "__new__") {
            openCreateGroupDialog([threadId]);
          } else if (value === "__remove__") {
            void threadGroups.removeThreadsFromGroup([threadId]);
          } else if (value === "__ungroup__" && currentGroup !== undefined) {
            void threadGroups.deleteGroup(currentGroup.id);
          } else if (value?.startsWith("group:")) {
            const targetGroupId = value.slice("group:".length);
            if (targetGroupId && targetGroupId !== currentGroup?.id) {
              void threadGroups.addThreadsToGroup(targetGroupId, [threadId]);
            }
          }
        },
      });
    }

    return {
      thread: row.node.thread,
      plan: listedRowPlan(shelf, row, lifecycle, command, settleOwner),
      extraRows,
    };
  }
  return null;
}

/** A shelf's collapse toggle: its open state and the click that flips it. */
interface ShelfFold {
  expanded: boolean;
  onToggle: () => void;
}

interface ShelfView {
  shelf: InboxShelf;
  label: string;
  /** Present on the shelves that fold; absent, the shelf always shows. */
  fold?: ShelfFold;
}

/**
 * The shelves in draw order, with the fold state of the ones that fold, and
 * the list window laid out over them.
 */
function useShelfWindow(
  groupedShelves: Record<InboxShelf, readonly ProjectGroupRows[]>,
  grouped: boolean,
  isGroupCollapsed: (key: string) => boolean,
  archived: ShelfFold,
) {
  // Pinned and Next Action always show; the rest fold.
  const [captainsOpen, setCaptainsOpen] = useState(true);
  const [snoozedOpen, setSnoozedOpen] = useState(false);
  const [settledOpen, setSettledOpen] = useState(false);
  // Waiting and SlopCop are the active shelves worth folding away: Waiting's
  // rows are work you cannot act on, SlopCop's are reviews no one asked for
  // in this list, and either can outnumber Next Action several times over.
  const [waitingOpen, setWaitingOpen] = useState(true);
  // Blocked threads wait on something outside them, so theirs folds too.
  const [blockedOpen, setBlockedOpen] = useState(true);
  const [slopcopOpen, setSlopcopOpen] = useState(false);
  // Automation holds long-lived threads that work unattended, such as an
  // intake converter, so it starts folded too.
  const [automationOpen, setAutomationOpen] = useState(false);
  // Every shelf in the order it draws. Captains sit right below Pinned so
  // explicit pins stay first while long-lived Captains stay above Next Action.
  const shelfViews: readonly ShelfView[] = [
    { shelf: "pinned", label: "Pinned" },
    {
      shelf: "captains",
      label: "Captains",
      fold: { expanded: captainsOpen, onToggle: () => setCaptainsOpen((open) => !open) },
    },
    {
      shelf: "blocked",
      label: "Blocked",
      fold: { expanded: blockedOpen, onToggle: () => setBlockedOpen((open) => !open) },
    },
    { shelf: "nextAction", label: "Next Action" },
    {
      shelf: "waiting",
      label: "Waiting",
      fold: { expanded: waitingOpen, onToggle: () => setWaitingOpen((open) => !open) },
    },
    {
      shelf: "slopcop",
      label: "SlopCop",
      fold: { expanded: slopcopOpen, onToggle: () => setSlopcopOpen((open) => !open) },
    },
    {
      shelf: "automation",
      label: "Automation",
      fold: { expanded: automationOpen, onToggle: () => setAutomationOpen((open) => !open) },
    },
    {
      shelf: "snoozed",
      label: "Snoozed",
      fold: { expanded: snoozedOpen, onToggle: () => setSnoozedOpen((open) => !open) },
    },
    {
      shelf: "settled",
      label: "Settled",
      fold: { expanded: settledOpen, onToggle: () => setSettledOpen((open) => !open) },
    },
    { shelf: "archived", label: "Archived", fold: archived },
  ];
  const windowLayout = useMemo(
    () =>
      buildInboxWindow(
        [
          { shelf: "pinned", expanded: true, groups: groupedShelves.pinned },
          { shelf: "captains", expanded: captainsOpen, groups: groupedShelves.captains },
          { shelf: "blocked", expanded: blockedOpen, groups: groupedShelves.blocked },
          { shelf: "nextAction", expanded: true, groups: groupedShelves.nextAction },
          { shelf: "waiting", expanded: waitingOpen, groups: groupedShelves.waiting },
          { shelf: "slopcop", expanded: slopcopOpen, groups: groupedShelves.slopcop },
          { shelf: "automation", expanded: automationOpen, groups: groupedShelves.automation },
          { shelf: "snoozed", expanded: snoozedOpen, groups: groupedShelves.snoozed },
          { shelf: "settled", expanded: settledOpen, groups: groupedShelves.settled },
          { shelf: "archived", expanded: archived.expanded, groups: groupedShelves.archived },
        ],
        grouped,
        (key) => !isGroupCollapsed(key),
      ),
    [
      groupedShelves,
      captainsOpen,
      blockedOpen,
      waitingOpen,
      slopcopOpen,
      automationOpen,
      snoozedOpen,
      settledOpen,
      archived.expanded,
      grouped,
      isGroupCollapsed,
    ],
  );
  return {
    shelfViews,
    windowLayout,
    captainsOpen,
    blockedOpen,
    waitingOpen,
    slopcopOpen,
    automationOpen,
    snoozedOpen,
    settledOpen,
  };
}

/** The shelves of slim rows, whose one action brings a thread back. */
function isParked(shelf: InboxShelf): shelf is ParkedShelf {
  return shelf === "snoozed" || shelf === "settled" || shelf === "archived";
}

/** The live shelves whose roots all start in the thread column, under a folder or not. */
const THREAD_COLUMN_SHELVES: ReadonlySet<InboxShelf> = new Set([
  "blocked",
  "nextAction",
  "waiting",
]);

/**
 * Whether the rows under `key` start at the folders' names. A Captain does, with
 * projects grouped or not: it has no icon to leave room for. A shelved one starts
 * in the thread column, one in from its divider. A user's own group keeps one
 * column for everything in it, and Blocked, Next Action and Waiting one for
 * every root, under a folder or not.
 */
function startsBesideFolders(shelf: InboxShelf, key: string, grouped: boolean): boolean {
  if (key !== shelfKey(shelf)) return false;
  return shelf === "captains" || (grouped && !THREAD_COLUMN_SHELVES.has(shelf));
}

/** Whether the list last opened on Captains, for the column its loading rows take. */
const OPENS_ON_CAPTAINS = "opens-on-captains";
const opensOnCaptainsCopy = z.boolean();

/**
 * The column of rows still loading: where the list opens as far as its threads
 * are in, else where this browser last had it open. A browser with neither
 * expects Captains if bb runs Captain.
 */
function useLoadingColumns(
  groupedShelves: Record<InboxShelf, readonly ProjectGroupRows[]>,
  { listed, known, captainExpected }: { listed: boolean; known: boolean; captainExpected: boolean },
  groupsEnabled: boolean,
): RowColumns {
  const { pinned, captains } = groupedShelves;
  // The user's own group comes first on its shelf, and keeps the threads' column.
  const opens =
    pinned.length === 0 && captains.length > 0 && captains[0]!.customGroup === undefined;
  const saved = useSavedAnswer(OPENS_ON_CAPTAINS, opensOnCaptainsCopy);
  useEffect(() => {
    if (listed && known) saveAnswer(OPENS_ON_CAPTAINS, opens);
  }, [listed, known, opens]);
  return (listed ? opens : (saved ?? captainExpected)) ? "shelf" : threadColumns(groupsEnabled);
}

/** The machine a row marks when it is not the main one. A Captain's row marks none. */
function markedHost(thread: PluginSidebarThread, captainIds: ReadonlySet<string>) {
  return captainIds.has(thread.id) ? null : thread.host;
}

interface FamilyLayout {
  grouped: boolean;
  /** A root starts at the folders' names (`startsBesideFolders`). */
  besideFolders: boolean;
  captainIds: ReadonlySet<string>;
}

// The root can be windowed out while its children are still visible. Decide
// once for the whole segment, using the same host identity as HostLead.
function Family({
  layout,
  root,
  children,
}: {
  layout: FamilyLayout;
  root: InboxThreadNode;
  children: React.ReactNode;
}) {
  const remote = useRemoteMachine(markedHost(root.thread, layout.captainIds));
  const columns = () => {
    if (!layout.besideFolders) return threadColumns(layout.grouped);
    if (root.children.length === 0) return "shelf";
    // This title's column hangs on the machine, so the family's rows wait for it.
    if (remote === null) return "waiting";
    return remote ? "shared" : "shelf";
  };
  return <FamilyColumns value={columns()}>{children}</FamilyColumns>;
}

/**
 * A container's rows, windowed: the rows in and near view mount in their
 * wrappers, and each run between them collapses into one placeholder as tall
 * as the rows it stands for. The placeholder lists those threads for bb's
 * next/previous-thread keys, which walk the rows in DOM order. A family's
 * children draw in a sliding panel after its row, so it folds the way a
 * project group does.
 */
function windowedRows(
  inboxWindow: InboxWindow,
  start: number,
  rows: readonly VisibleInboxRow[],
  foldingThreads: ReadonlySet<string>,
  layout: FamilyLayout,
  renderRow: (row: VisibleInboxRow) => React.ReactNode,
) {
  const placeholder = (from: number, to: number) => (
    <li
      key={`placeholder:${from}`}
      aria-hidden
      className="list-none"
      style={{ height: inboxWindow.span(start + from, start + to) }}
      data-sidebar-windowed-nav={encodeWindowedNav(rows.slice(from, to))}
    />
  );
  const draw = (segments: readonly InboxWindowSegment[]): React.ReactNode[] =>
    segments.map((segment) => {
      if (segment.kind === "placeholder") return placeholder(segment.from, segment.to);
      const row = rows[segment.offset]!;
      const threadId = row.node.thread.id;
      const content = (
        <Fragment key={threadId}>
          {segment.mounted ? (
            <li
              key="row"
              ref={inboxWindow.measureRef}
              data-index={start + segment.offset}
              data-gtd-row={threadId}
              // The gap lives on the row, not the list, so a measured row
              // carries it and a placeholder can stand in for it exactly.
              className="list-none mt-(--gtd-row-gap)"
            >
              {renderRow(row)}
            </li>
          ) : (
            placeholder(segment.offset, segment.offset + 1)
          )}
          {segment.family === null ? null : (
            <li key="family" className="list-none">
              <SlidingDisclosure
                id={familyPanelId(threadId)}
                open={row.expanded}
                appear={false}
                animate={foldingThreads.has(threadId)}
              >
                <ul data-gtd-family="" className="flex flex-col">
                  {draw(segment.family)}
                </ul>
              </SlidingDisclosure>
            </li>
          )}
        </Fragment>
      );
      return row.depth === 0 ? (
        <Family key={threadId} root={row.node} layout={layout}>
          {content}
        </Family>
      ) : (
        content
      );
    });
  return draw(
    windowSegments(
      start,
      rows.map((row) => row.depth),
      (offset) => rows[offset]!.node.children.length > 0,
      inboxWindow.mounted,
    ),
  );
}

/**
 * The row holding focus, such as an open rename, so it stays mounted while
 * the list scrolls away from it. The handlers go on the scroll container.
 */
function useFocusedRow() {
  const [focusedThreadId, setFocusedThreadId] = useState<string | null>(null);
  const onFocus = (event: React.FocusEvent) => {
    const row = event.target.closest("[data-gtd-row]");
    setFocusedThreadId(row?.getAttribute("data-gtd-row") ?? null);
  };
  const onBlur = (event: React.FocusEvent) => {
    if (!event.currentTarget.contains(event.relatedTarget)) {
      setFocusedThreadId(null);
    }
  };
  return { focusedThreadId, onFocus, onBlur };
}

/** The tree's verdict on dropping the dragged row onto `threadId`; false between drags. */
function threadDropAllowed(
  drag: SidebarDragApi | undefined,
  tree: readonly InboxThreadNode[],
  threadId: string,
  captainIds: ReadonlySet<string>,
): boolean {
  const source = drag?.source;
  return source?.kind === "thread" && nestDropAllowed(tree, source.threadId, threadId, captainIds);
}

/** A family can park only when every member can park. */
function canParkFamily(node: InboxThreadNode, lifecycle: LifecycleApi): boolean {
  const pending = [node];
  while (pending.length > 0) {
    const current = pending.pop()!;
    if (!lifecycle.canPark(current.thread)) return false;
    pending.push(...current.children);
  }
  return true;
}

/** Whether the dragged row may lift to `projectId`'s top level; false between drags. */
function projectDropAllowed(
  drag: SidebarDragApi | undefined,
  tree: readonly InboxThreadNode[],
  projectId: string,
): boolean {
  const source = drag?.source;
  return source?.kind === "thread" && unnestDropAllowed(tree, source.threadId, projectId);
}

/** The dragged row's stand-in under the pointer: its title on the accent ground. */
function NestDragGhost({ title }: { title: string }) {
  return (
    <div className="gtd-nest-ghost">
      <span className="gtd-thread-title min-w-0 text-sidebar-accent-foreground">
        <ThreadTitleText title={title} />
      </span>
    </div>
  );
}

/**
 * Optimistic project-order override for drag drops plus the Move up/down
 * reorder action shared by context menus and touch action sheets.
 */
function useProjectReorder(projectOrder: readonly string[]) {
  const sdk = useSdk();
  // A dropped group draws in its new slot before bb's write lands: the order
  // the drop predicts stands in for bb's until project-order-changed
  // republishes `projects`, when the real order replaces it.
  const [projectOrderOverride, setProjectOrderOverride] = useState<ProjectOrderOverride | null>(
    null,
  );
  const orderedProjectIds = overriddenProjectOrder(projectOrderOverride, projectOrder);
  const onProjectDrop = useCommittedEvent(
    ({ projectId, overProjectId, edge }: SidebarProjectDrop) => {
      const args = projectDropReorderArgs(projectId, overProjectId, edge, orderedProjectIds);
      if (args === null) return;
      const optimistic = applyProjectMove(orderedProjectIds, projectId, args);
      const base = projectOrder;
      setProjectOrderOverride({ base, order: optimistic });
      const settle = (order: readonly string[] | null) => {
        setProjectOrderOverride((current) =>
          settleProjectOrderDrop(current, base, optimistic, order),
        );
      };
      void sdk.projects.reorder({ projectId, ...args }).then(
        (projects) => settle(projects.map((project) => project.id)),
        () => settle(null),
      );
    },
  );
  const moveProject = useCommittedEvent(
    (projectId: string, direction: "up" | "down", shelfOrder: readonly string[]) => {
      const args = projectReorderArgs(projectId, direction, shelfOrder, orderedProjectIds);
      if (args !== null) {
        void sdk.projects.reorder({ projectId, ...args }).then(
          () => undefined,
          (error: unknown) => {
            toast.error(error instanceof Error ? error.message : "Couldn’t move the project.");
            return undefined;
          },
        );
      }
    },
  );
  return { orderedProjectIds, onProjectDrop, moveProject };
}

function useGroupedShelves(
  shelves: Record<InboxShelf, readonly VisibleInboxRow[]>,
  orderedProjectIds: readonly string[],
  personalProjectIds: ReadonlySet<string>,
  captainProjectIds: ReadonlySet<string>,
  shelvedIds: ReadonlySet<string>,
  customGroups: readonly ThreadGroupRecord[],
) {
  const { customGroupsByShelf, remainingShelves } = useMemo(
    () => partitionCustomGroups(shelves, customGroups),
    [shelves, customGroups],
  );
  const groupsFor = useCallback(
    (shelf: InboxShelf, rows: readonly VisibleInboxRow[]): ProjectGroupRows[] => [
      ...customGroupsByShelf[shelf],
      ...groupRowsByProject(
        rows,
        orderedProjectIds,
        (projectId) => personalProjectIds.has(projectId),
        // Settled and Archived are one list of the user's finished work, whatever the project.
        (projectId) =>
          shelf === "captains" ||
          shelf === "settled" ||
          shelf === "archived" ||
          captainProjectIds.has(projectId),
      ),
    ],
    [customGroupsByShelf, orderedProjectIds, personalProjectIds, captainProjectIds],
  );
  // Only the Captains shelf reads placement, so a shelved change regroups it alone.
  // `shelvedIds` holds hidden Captains with no Needs you item; one that raises a
  // hand has already risen to Next Action.
  const captains = useMemo(() => {
    const { shown, shelved } = shelveHiddenFamilies(remainingShelves.captains, shelvedIds);
    return [...groupsFor("captains", shown), ...(shelved === null ? [] : [shelved])];
  }, [groupsFor, remainingShelves.captains, shelvedIds]);
  const others = useMemo(
    () => ({
      pinned: groupsFor("pinned", remainingShelves.pinned),
      blocked: groupsFor("blocked", remainingShelves.blocked),
      nextAction: groupsFor("nextAction", remainingShelves.nextAction),
      waiting: groupsFor("waiting", remainingShelves.waiting),
      slopcop: groupsFor("slopcop", remainingShelves.slopcop),
      automation: groupsFor("automation", remainingShelves.automation),
      snoozed: groupsFor("snoozed", remainingShelves.snoozed),
      settled: groupsFor("settled", remainingShelves.settled),
      archived: groupsFor("archived", remainingShelves.archived),
    }),
    [groupsFor, remainingShelves],
  );
  return useMemo(() => ({ ...others, captains }), [others, captains]);
}

function collectVisibleShelfRows(
  shelf: InboxShelf,
  groups: readonly ProjectGroupRows[],
  grouped: boolean,
  isGroupCollapsed: (key: string) => boolean,
): VisibleInboxRow[] {
  return groups.flatMap((group) =>
    (group.shelved === true || group.customGroup !== undefined || (grouped && !group.ungrouped)) &&
    isGroupCollapsed(groupCollapseKey(shelf, group.projectId))
      ? []
      : group.rows,
  );
}

/**
 * The rows the user can see, in the order they see them and tagged with the
 * shelf they sit under, so settling walks to the visible neighbour in its
 * own section and never into a folded group or another shelf.
 */
function collectVisibleActiveRows(
  entries: readonly (readonly [ActiveThreadShelf, readonly ProjectGroupRows[]])[],
  grouped: boolean,
  isGroupCollapsed: (key: string) => boolean,
) {
  return entries.flatMap(([shelf, groups]) =>
    collectVisibleShelfRows(shelf, groups, grouped, isGroupCollapsed).map((row) => ({
      shelf,
      row,
    })),
  );
}

/**
 * The group header's Move up/down handlers, absent where the move cannot run:
 * edge groups and the personal project. On fine pointers they feed the
 * right-click menu; on coarse touch they feed the header's long-press sheet.
 * Visibility is decided from this render's orders; the click itself recomputes
 * against the latest so a stale anchor never writes.
 */
function projectMoveProps(
  projectId: string,
  shelfOrder: readonly string[],
  projectOrder: readonly string[],
  moveProject: (projectId: string, direction: "up" | "down", shelfOrder: readonly string[]) => void,
): { onMoveUp?: () => void; onMoveDown?: () => void } {
  const props: { onMoveUp?: () => void; onMoveDown?: () => void } = {};
  if (projectReorderArgs(projectId, "up", shelfOrder, projectOrder) !== null) {
    props.onMoveUp = () => moveProject(projectId, "up", shelfOrder);
  }
  if (projectReorderArgs(projectId, "down", shelfOrder, projectOrder) !== null) {
    props.onMoveDown = () => moveProject(projectId, "down", shelfOrder);
  }
  return props;
}

/**
 * The rows a settle may advance to, in list order: none the same archive
 * removes (its subtree and every thread its archive takes with it, wherever
 * the list draws them), and none already settling.
 */
function advanceCandidates(
  rows: readonly { row: { parentId: string | null; node: { thread: PluginSidebarThread } } }[],
  threadId: string,
  cascade: readonly string[],
  isSettling: (threadId: string) => boolean,
): PluginSidebarThread[] {
  const removed = new Set(cascade);
  const candidates: PluginSidebarThread[] = [];
  for (const { row } of rows) {
    const { id } = row.node.thread;
    const parentId = row.parentId;
    if (removed.has(id) || parentId === threadId || (parentId !== null && removed.has(parentId))) {
      removed.add(id);
    } else if (!isSettling(id)) {
      candidates.push(row.node.thread);
    }
  }
  return candidates;
}

function useRowCommands({
  activeThreadId,
  onNavigate,
  lifecycle,
  unsettle,
  visibleActiveRows,
  threads,
  settleOwner,
  runAction,
  openNewCaptain,
}: {
  activeThreadId: PluginThreadListProps["activeThreadId"];
  onNavigate: PluginThreadListProps["onNavigate"];
  lifecycle: LifecycleApi;
  unsettle: (threadId: string) => Promise<boolean>;
  visibleActiveRows: readonly {
    shelf: ActiveThreadShelf;
    row: VisibleInboxRow;
  }[];
  threads: readonly PluginSidebarThread[];
  /**
   * The window's settles: a plain thread with bb's confirmation off settles
   * at once, any other runs bb's own Archive (lib/settle-owner).
   */
  settleOwner: SettleOwner;
  /** Runs any bb thread-action registry entry (pin, read, archive) for a row. */
  runAction: (thread: ThreadActionTarget, actionKey: string) => void;
  openNewCaptain: () => void;
}) {
  const navigate = useBbNavigate();
  // bb's split placement rules, or a plain open; either one expands the
  // thread's conversation if a side panel had collapsed it.
  const openThread = useCommittedEvent((threadId: string, split = false) => {
    if (split) navigate.toThread(threadId, { split: true });
    else navigate.toThread(threadId);
  });
  // bb's archive sends the viewer to the compose screen once the mutation
  // resolves. Route changes commit inside a React transition, so against a
  // local server that lands before the neighbour's route does and wins. The
  // neighbour is therefore opened twice if need be: eagerly, and again from
  // this effect once the view has left the settled thread for nothing.
  const pendingAdvanceRef = useRef<{
    settledThreadId: string;
    nextThreadId: string;
    /** bb asked first, so the advance also waits for the list to drop the thread. */
    awaitsArchive: boolean;
  } | null>(null);
  useEffect(() => {
    const pending = pendingAdvanceRef.current;
    if (pending === null || activeThreadId === pending.settledThreadId) return;
    if (activeThreadId !== null) {
      pendingAdvanceRef.current = null;
      return;
    }
    // A cancelled confirmation leaves the thread live; an empty route is then
    // the composer opened by hand, not the archive landing, so stay put. The
    // route and the list refresh land in either order, so both are watched.
    if (
      pending.awaitsArchive &&
      threads.some((entry) => entry.id === pending.settledThreadId && !entry.isArchived)
    ) {
      return;
    }
    pendingAdvanceRef.current = null;
    openThread(pending.nextThreadId);
  }, [activeThreadId, threads, openThread]);

  // A long-lived thread is never settled or snoozed: every caller (menus,
  // row buttons, the palette, the phone header) lands here, so this one
  // check covers them all.
  const staysOpen = useCommittedEvent((threadId: string) =>
    threads.some((entry) => entry.id === threadId && isLongLivedThread(entry)),
  );
  // The palette offers Settle only for a thread the list knows, that is
  // still active, and that does not stay open.
  const canSettle = useCommittedEvent((threadId: string) =>
    threads.some(
      (entry) =>
        entry.id === threadId &&
        !entry.isArchived &&
        !isLongLivedThread(entry) &&
        !settleOwner.isBusy(threadId),
    ),
  );

  const settle = useCommittedEvent((threadId: string) => {
    // Settle acts on the row as it draws: active, not staying open, and with
    // no request for it under way. Only then does the list advance.
    const thread = threads.find((entry) => entry.id === threadId);
    if (thread === undefined || thread.isArchived) return;
    if (staysOpen(threadId) || settleOwner.isBusy(threadId)) return;
    const settled = visibleActiveRows.find((entry) => entry.row.node.thread.id === threadId);
    if (settled !== undefined) {
      // The advance stays inside the settled row's own shelf, and skips all
      // the same archive removes: its subtree and every thread its archive
      // takes with it, wherever the list draws them.
      const section = advanceCandidates(
        visibleActiveRows.filter((entry) => entry.shelf === settled.shelf),
        threadId,
        archiveCascade(threads, threadId),
        (id) => settleOwner.isSettling(id),
      );
      const nextThreadId = nextThreadIdAfterSettle(section, threadId, activeThreadId);
      if (nextThreadId !== null) {
        const awaitsArchive = archiveAsksFirst(threads, threadId);
        pendingAdvanceRef.current = { settledThreadId: threadId, nextThreadId, awaitsArchive };
        // A parent waits on bb's confirmation, so only the effect above
        // advances, once the archive lands. A cancel leaves the user in place.
        // The advance opens the neighbour behind the list without closing a
        // phone's drawer, so triage can carry on down the shelf.
        if (!awaitsArchive) openThread(nextThreadId);
      }
    }
    // The open thread and any thread the list already shows a family for
    // take bb's own Archive: it closes the thread's panes, leaves its route,
    // and owns the confirmation. bb's data decides the rest.
    settleOwner.settle(thread, thread.id !== activeThreadId && isPlainThread(threads, thread.id));
  });

  /**
   * The threads of a batch that may settle. If the open one is among them, the
   * list advances past the whole batch.
   */
  const advancePastBatch = useCommittedEvent((threadIds: readonly string[], asksOnce: boolean) => {
    const byId = new Map(threads.map((thread) => [thread.id, thread]));
    const eligibleThreads = threadIds
      .map((id) => byId.get(id))
      .filter(
        (thread): thread is PluginSidebarThread =>
          thread !== undefined &&
          !thread.isArchived &&
          !isLongLivedThread(thread) &&
          !settleOwner.isBusy(thread.id),
      );
    if (eligibleThreads.length === 0) return eligibleThreads;
    const batchSet = new Set(eligibleThreads.map(({ id }) => id));
    // If the currently open thread is one of them, advance once to the
    // nearest visible row in its shelf that is NOT being settled by this batch.
    if (activeThreadId !== null && batchSet.has(activeThreadId)) {
      const activeEntry = visibleActiveRows.find(
        (entry) => entry.row.node.thread.id === activeThreadId,
      );
      if (activeEntry !== undefined) {
        const cascadeOf = archiveCascades(threads);
        const cascadeRemoved = new Set<string>(batchSet);
        const cascades = eligibleThreads.map(({ id }) => cascadeOf(id));
        for (const id of cascades.flat()) cascadeRemoved.add(id);
        const section = visibleActiveRows
          .filter((entry) => entry.shelf === activeEntry.shelf)
          .map((entry) => entry.row.node.thread)
          .filter(
            (candidate) =>
              candidate.id === activeThreadId ||
              (!cascadeRemoved.has(candidate.id) && !settleOwner.isSettling(candidate.id)),
          );
        const nextThreadId = nextThreadIdAfterSettle(section, activeThreadId, activeThreadId);
        if (nextThreadId !== null) {
          const awaitsArchive = asksOnce
            ? cascades.some((cascade) => cascade.length > 0)
            : archiveAsksFirst(threads, activeThreadId);
          pendingAdvanceRef.current = {
            settledThreadId: activeThreadId,
            nextThreadId,
            awaitsArchive,
          };
          if (!awaitsArchive) openThread(nextThreadId);
        }
      }
    }

    return eligibleThreads;
  });

  const settleBatch = useCommittedEvent((threadIds: readonly string[]) => {
    for (const thread of advancePastBatch(threadIds, false)) {
      settleOwner.settle(thread, thread.id !== activeThreadId && isPlainThread(threads, thread.id));
    }
  });

  // bb asks once about a whole selection, so any thread it may ask about holds
  // the advance.
  const prepareSettle = useCommittedEvent((threadIds: readonly string[]) =>
    advancePastBatch(threadIds, true).map(({ id }) => id),
  );

  // The palette's settle row and navigation's New Captain action run through
  // this mounted list. Publish in a layout effect so navigation sees the
  // handler before first paint and avoids cold-load layout shift.
  useLayoutEffect(() => {
    const published = { settle, canSettle, openNewCaptain };
    publishSidebarActions(published);
    return () => forgetSidebarActions(published);
  }, [settle, canSettle, openNewCaptain]);

  // The phone header's Settle reads this set, so it appears once the roster
  // arrives and leaves while a request for the thread is under way, as the
  // row's Settle waits. The owner's snapshot is a new map after every change,
  // so a pending request republishes the set even when the roster does not.
  const settleEntries = useSyncExternalStore(settleOwner.subscribe, settleOwner.snapshot);
  const settleableKey = useMemo(
    () =>
      threads
        .flatMap((entry) =>
          entry.isArchived || isLongLivedThread(entry) || settleOwner.isBusy(entry.id)
            ? []
            : [entry.id],
        )
        .join("\n"),
    // `settleEntries` is what `isBusy` reads.
    // oxlint-disable-next-line react-hooks/exhaustive-deps
    [threads, settleOwner, settleEntries],
  );
  // One set per distinct membership, so a roster update that changes nothing
  // here republishes nothing.
  const settleable = useMemo(
    () => new Set(settleableKey === "" ? [] : settleableKey.split("\n")),
    [settleableKey],
  );
  useLayoutEffect(() => {
    publishSettleableThreads(settleable);
    return () => forgetSettleableThreads(settleable);
  }, [settleable]);

  const command = useCommittedEvent((command: RowCommand) => {
    switch (command.kind) {
      case "open":
        openThread(command.threadId, command.split);
        onNavigate();
        return;
      case "settle":
        settle(command.threadId);
        return;
      case "snooze":
        if (staysOpen(command.threadId)) return;
        // The row leaves for the Snoozed shelf; focus stays in this one.
        handOffRowFocus(document, command.threadId);
        lifecycle.snooze(command.threadId, command.until);
        return;
      case "restore":
        handOffRowFocus(document, command.threadId);
        if (command.shelf === "snoozed") lifecycle.unsnooze(command.threadId);
        else void unsettle(command.threadId);
        return;
      case "toggle-read":
        runActionIfPresent(threads, command.threadId, READ_ACTION_KEY, runAction);
        return;
      case "toggle-pin":
        runActionIfPresent(threads, command.threadId, PIN_ACTION_KEY, runAction);
        return;
    }
  });

  return { command, settleBatch, prepareSettle, canSettle };
}

function runActionIfPresent(
  threads: readonly PluginSidebarThread[],
  threadId: string,
  actionKey: string,
  runAction: (thread: ThreadActionTarget, key: string) => void,
): void {
  const thread = threads.find((entry) => entry.id === threadId);
  if (thread !== undefined) runAction({ id: thread.id }, actionKey);
}

function useInboxTree(
  threads: readonly PluginSidebarThread[],
  lifecycle: LifecycleApi,
  captainIds: ReadonlySet<string>,
  automationIds: ReadonlySet<string>,
  lineage: LineageLookup,
  undecided: ReadonlySet<string>,
  archived: readonly PluginSidebarThread[],
  archivedLineage: ReturnType<typeof useSettledLineage>,
  blocked: BlockedApi["marks"],
) {
  // The arrival memory lives for the mount: a row keeps the place it earned
  // when it entered its shelf until the shelf itself changes.
  const [arrivals] = useState(createShelfArrivals);
  const tree = useMemo(
    () =>
      buildInboxTree(
        threads.filter(
          (thread) =>
            !thread.isArchived ||
            (!undecided.has(thread.id) && isOwnWork(thread, lineage, captainIds, automationIds)),
        ),
        (thread) => (lifecycle.shelfFor(thread) === "snoozed" ? "snoozed" : "active"),
        {
          arrivals,
          snoozedAtFor: lifecycle.snoozedAtFor,
          captainIds,
          automationIds,
          blocked,
          lineage,
        },
      ),
    [lifecycle, threads, arrivals, captainIds, automationIds, blocked, lineage, undecided],
  );
  // A tree of its own: a family settled in parts sits part on each shelf, and
  // no thread is on both.
  const archivedTree = useMemo(
    () =>
      buildInboxTree(
        archived.filter(
          (thread) =>
            !archivedLineage.undecided.has(thread.id) &&
            isOwnWork(thread, archivedLineage.lineage, captainIds, automationIds),
        ),
        () => "settled",
        { captainIds, automationIds, lineage: archivedLineage.lineage },
      ),
    [archived, archivedLineage, captainIds, automationIds],
  );
  // Folded families are the backend's `expandedThreads` preference, kept
  // across reloads and windows. Folded project groups stay session state below.
  // bb's parent links count even while parent and child sit on different
  // shelves, so a child coming back finds its family's saved fold loaded. The
  // tree adds the settled families drawn under an ancestor further up.
  const familyIds = useMemo(() => {
    const listed = new Set(threads.map((thread) => thread.id));
    return [
      ...drawnFamilyIds(tree),
      ...drawnFamilyIds(archivedTree),
      ...threads.flatMap(({ parentThreadId }) =>
        parentThreadId && listed.has(parentThreadId) ? [parentThreadId] : [],
      ),
    ];
  }, [threads, tree, archivedTree]);
  const {
    read: foldRead,
    collapsedThreads,
    foldingThreads,
    toggleThread,
  } = useCollapsedThreads(familyIds);
  const shelves = useMemo(() => {
    const rows = (shelf: (typeof tree)[number]["shelf"]) =>
      visibleInboxRows(
        tree.filter((node) => node.shelf === shelf),
        collapsedThreads,
      );
    return {
      pinned: rows("pinned"),
      captains: rows("captains"),
      blocked: rows("blocked"),
      nextAction: rows("nextAction"),
      waiting: rows("waiting"),
      slopcop: rows("slopcop"),
      automation: rows("automation"),
      snoozed: rows("snoozed"),
      settled: rows("settled"),
      archived: visibleInboxRows(archivedTree, collapsedThreads),
    };
  }, [collapsedThreads, tree, archivedTree]);
  // A row dropped into a folded family would vanish; the drop opens it.
  const revealFamily = useCommittedEvent((threadId: string) => {
    if (collapsedThreads.has(threadId)) toggleThread(threadId);
  });
  return { tree, shelves, foldRead, foldingThreads, toggleThread, revealFamily };
}

/**
 * Folded project groups, keyed by shelf and project: folding bb-plugins in
 * Next Action leaves it open in Waiting. Session state on purpose — a fold is
 * a way to tidy the current scan, not a preference to carry across restarts.
 * The set holds the groups toggled away from their starting fold.
 */
function useCollapsedGroups() {
  const [toggled, setToggled] = useState<ReadonlySet<string>>(() => new Set());
  const toggleGroup = useCommittedEvent((key: string) => {
    setToggled((current) => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  });
  const isGroupCollapsed = useMemo(
    () => (key: string) => toggled.has(key) !== groupStartsCollapsed(key),
    [toggled],
  );
  return { isGroupCollapsed, toggleGroup };
}

/**
 * Wait for the gate before deciding whether the list is empty. Until then,
 * placeholder rows hold the list's shape so the shelves do not push in from
 * nothing; a failed roster read offers Retry, and any other failed read says
 * so above the list.
 */
function InboxContent({
  status,
  gate,
  count,
  hasArchived,
  loadingColumns,
  isCompactViewport,
  onRetry,
  children,
}: {
  status: ReturnType<typeof useSidebarThreads>["status"];
  gate: ListGate;
  count: number;
  /** The Archived shelf is open and shows a thread. */
  hasArchived: boolean;
  loadingColumns: RowColumns;
  isCompactViewport: boolean;
  onRetry: () => void;
  children: React.ReactNode;
}) {
  if (status === "error") {
    return (
      <InboxStatus message="Couldn’t load threads.">
        <CompactButton
          variant="outline"
          size="sm"
          className={cn(isCompactViewport && "h-11 px-4")}
          onClick={onRetry}
        >
          Retry
        </CompactButton>
      </InboxStatus>
    );
  }
  if (status === "loading" || !gate.open) {
    return <InboxPlaceholder columns={loadingColumns} isCompactViewport={isCompactViewport} />;
  }
  const failed = gate.retrying || gate.failed;
  // One shape with and without the line, so the list never remounts for it.
  return (
    <>
      {failed ? (
        <FailedRead name={gate.failed} retrying={gate.retrying} onRetry={gate.retry} />
      ) : count === 0 ? (
        <InboxStatus message={hasArchived ? "No active threads" : "No threads yet"} />
      ) : null}
      {children}
    </>
  );
}

function InboxStatus({ message, children }: { message: string; children?: React.ReactNode }) {
  return (
    // A status message is a polite live region, not a calculation result.
    // oxlint-disable-next-line jsx-a11y/prefer-tag-over-role
    <div role="status" className="flex flex-col items-center gap-3 px-2 py-6">
      <EmptyState message={message} className="justify-center" messageClassName="text-center" />
      {children}
    </div>
  );
}

/** Title widths for the placeholder rows, varied so they read as a list. */
const PLACEHOLDER_TITLE_WIDTHS = ["w-3/4", "w-1/2", "w-2/3", "w-3/5", "w-4/5", "w-1/2"];

/**
 * The list's shape while the first reads land: a shelf header and rows at
 * the real rows' heights, inset to the title column.
 */
function InboxPlaceholder({
  columns,
  isCompactViewport,
}: {
  columns: RowColumns;
  isCompactViewport: boolean;
}) {
  return (
    // oxlint-disable-next-line jsx-a11y/prefer-tag-over-role -- polite live region for the load
    <div role="status" aria-label="Loading threads" className="flex flex-col">
      <div
        aria-hidden
        // The loaded plain header's height, so the rows land where they load.
        className={cn(
          "flex items-center pl-(--gtd-label-inset)",
          isCompactViewport ? "h-12 pt-1" : "h-10 pt-2",
        )}
      >
        <Shimmer className="h-2.5 w-16" />
      </div>
      <PlaceholderRows
        columns={columns}
        count={PLACEHOLDER_TITLE_WIDTHS.length}
        isCompactViewport={isCompactViewport}
      />
    </div>
  );
}

function PlaceholderRows({
  columns,
  count,
  isCompactViewport,
}: {
  columns: RowColumns;
  count: number;
  isCompactViewport: boolean;
}) {
  return Array.from({ length: count }, (_, index) => (
    // oxlint-disable-next-line react/no-array-index-key -- rows without identity
    <div key={index} className="mt-(--gtd-row-gap)">
      <RowShimmer
        columns={columns}
        className={PLACEHOLDER_TITLE_WIDTHS[index % PLACEHOLDER_TITLE_WIDTHS.length]!}
        isCompactViewport={isCompactViewport}
      />
    </div>
  ));
}

/**
 * A shelf of full cards. Passing `fold` turns the header into a collapse
 * toggle; without it the header is a plain label and the rows always show.
 */
function Shelf({
  label,
  count,
  attention = 0,
  fold,
  drawn,
  children,
  isCompactViewport,
  measureRef,
  measureIndex,
}: {
  label: string;
  count: number;
  attention?: number;
  fold?: ShelfFold;
  /** A shelf that joins a drawn list slides open; the first draw is in place at once. */
  drawn: React.RefObject<boolean>;
  children: React.ReactNode;
  isCompactViewport: boolean;
} & HeaderMeasureProps) {
  const panelId = useId();
  return (
    <section aria-label={label} className="gtd-shelf">
      <ShelfHeader
        panelId={panelId}
        label={label}
        count={count}
        attention={attention}
        fold={fold}
        isCompactViewport={isCompactViewport}
        measureRef={measureRef}
        measureIndex={measureIndex}
      />
      {fold === undefined ? (
        children
      ) : (
        <SlidingDisclosure id={panelId} open={fold.expanded} appear={drawn}>
          {children}
        </SlidingDisclosure>
      )}
    </section>
  );
}

/**
 * One header for every shelf, collapsible or not, so a folded Waiting reads
 * exactly like a folded Snoozed. The label is the shelf's name alone (user
 * feedback on BBP-326); a folded shelf's thread count stays in its accessible
 * name, and a folded shelf with asks carries its visible attention count so
 * folding never hides them.
 */
function ShelfHeader({
  panelId,
  label,
  count,
  attention = 0,
  fold,
  isCompactViewport,
  measureRef,
  measureIndex,
}: {
  label: string;
  count: number;
  attention?: number;
  fold?: ShelfFold;
  isCompactViewport: boolean;
  /** The folding panel's id, for the toggle's `aria-controls`. */
  panelId: string;
} & HeaderMeasureProps) {
  const folded = fold?.expanded === false;
  // The shelves are the plugin's core idea, so their names read at full muted
  // tone, never the faintest text in the list. 12px/500 is Linear's section
  // label (BBP-310).
  const title = (
    <span
      title={label}
      className="gtd-shelf-label min-w-0 truncate text-xs font-medium text-muted-foreground"
    >
      {label}
    </span>
  );
  if (fold === undefined) {
    return (
      <h2
        ref={measureRef}
        data-index={measureIndex}
        className={cn(
          "gtd-shelf-header flex items-center gap-2 pr-2",
          isCompactViewport ? "h-12 pt-1" : "h-10 pt-2",
        )}
      >
        {title}
      </h2>
    );
  }

  // The heading owns the sticky pin and the list's measurement. The button
  // inside it reaches back over the heading's left inset (app.css), so it
  // stays the whole hit target.
  return (
    <h2
      ref={measureRef}
      data-index={measureIndex}
      className={cn("gtd-shelf-header group/shelf flex", isCompactViewport ? "pt-1" : "pt-2")}
    >
      <button
        type="button"
        onClick={fold.onToggle}
        // A header the next shelf pushes out fades its toggle (app.css).
        // Keyboard focus brings the whole header back into view, which puts the
        // fade at its start, so the focused toggle shows in full and later
        // scrolling fades it again. The browser's own focus scroll stops at the
        // button, short of the header's top padding. Pointer focus (Chrome
        // focuses on mousedown) skips it, or the list would move under the
        // press and lose the click. jsdom has no scrollIntoView.
        onFocus={(event) => {
          if (!event.currentTarget.matches(":focus-visible")) return;
          event.currentTarget.parentElement?.scrollIntoView?.({ block: "nearest" });
        }}
        aria-expanded={fold.expanded}
        aria-controls={panelId}
        aria-label={
          folded
            ? attention > 0
              ? `${label} (${count}), ${attention} ${attention === 1 ? "needs" : "need"} you`
              : // None yet while the first ones are still being decided.
                `${label}${count ? ` (${count})` : ""}`
            : undefined
        }
        // `cursor-pointer` is explicit because Tailwind v4's preflight gives a button `cursor: default`,
        // and the whole header is the hit target for collapsing the shelf.
        className={cn(
          "gtd-shelf-toggle flex min-w-0 cursor-pointer items-center gap-2 pr-2 text-left",
          isCompactViewport ? "min-h-11" : "h-8 pointer-coarse:h-11",
        )}
      >
        {title}
      </button>
    </h2>
  );
}
