/**
 * Publishes Captain ↔ Crew segments into the shared `@bb-plugins/header-bar`
 * Vim-style thread statusbar (`lineage`, `threads`, `action`) and renders
 * nothing itself so only one unified bar appears under the thread header.
 *
 * Gates on the shared cached `captains` read and keyed `crewOf` read before
 * requesting `crewRoster`, publishing zero segments on unrelated threads.
 */
import {
  usePublishHeaderBarSegments,
  type HeaderBarGlyph,
  type HeaderBarMenuItem,
  type HeaderBarSegment,
  type HeaderBarTone,
} from "@bb-plugins/header-bar";
import {
  experimental_useAppPanel as useAppPanel,
  experimental_usePanelTabs as usePanelTabs,
  experimental_useSidebarThreads as useSidebarThreads,
  useBbNavigate,
  type ExperimentalThreadHeaderRowProps,
} from "@get-bb/plugin-sdk/app";
import { useHeaderHint, useRememberedCaptain } from "./header-hints.ts";
import { useMemo } from "react";
import { DEFAULT_ICON_GLYPH, type CaptainIcon } from "../contract/icon.ts";
import type { CrewRosterMember, CrewState } from "../contract/rpc.ts";
import { OVERVIEW_TAB } from "./overview-default.ts";
import { NO_INPUT } from "./collapsed-storage.ts";
import { plural, useCaptainKeyedQuery, useCaptainQuery } from "./rpc-hooks.ts";
import { useIsCompactViewport } from "@bb-plugins/ui/hooks/use-compact-viewport";

/** Slot registration order kept alongside the shared statusbar host (`kitchen-sink` = 10). */
export const CAPTAIN_HEADER_ROW_ORDER = 20;

/** Highest precedence for Captain/Crew lineage and crew switcher slots. */
export const CAPTAIN_SEGMENT_PRIORITY = 10;

const STATE_META: Readonly<
  Record<CrewState, { label: string; rank: number; glyph: HeaderBarGlyph; tone: HeaderBarTone }>
> = {
  "needs-input": {
    label: "Needs input",
    rank: 0,
    glyph: { kind: "dot", tone: "warning" },
    tone: "warning",
  },
  errored: {
    label: "Errored",
    rank: 1,
    glyph: { kind: "dot", tone: "destructive" },
    tone: "destructive",
  },
  working: {
    label: "Working",
    rank: 2,
    glyph: { kind: "dot", tone: "accent", pulse: true },
    tone: "muted",
  },
  stopped: {
    label: "Stopped",
    rank: 3,
    glyph: { kind: "dot", tone: "muted" },
    tone: "muted",
  },
  idle: { label: "Idle", rank: 4, glyph: { kind: "dot", tone: "muted" }, tone: "muted" },
};

const captainSeg = <T extends Omit<HeaderBarSegment, "owner" | "priority">>(
  rest: T,
): HeaderBarSegment =>
  ({ owner: "captain", priority: CAPTAIN_SEGMENT_PRIORITY, ...rest }) as HeaderBarSegment;

const LOADING_SEGMENTS = [
  captainSeg({
    slot: "lineage",
    label: "Loading crew…",
    tone: "muted",
    testId: "captain-hb-loading",
  }),
];

function LoadingHeader({ threadId }: { threadId: string }) {
  usePublishHeaderBarSegments(threadId, "captain", LOADING_SEGMENTS);
  return null;
}

/**
 * Holds the bar for a child of a Captain that this browser has not opened before, so its bar does
 * not arrive late or name the Captain as a plain parent first. Any other thread keeps the bar it has.
 */
function FirstVisitHeader(props: { threadId: string; captainIds: readonly string[] | undefined }) {
  const { threadId, captainIds } = props;
  const { threads } = useSidebarThreads();
  const parentId = threads.find((thread) => thread.id === threadId)?.parentThreadId ?? null;
  const remembered = useRememberedCaptain(parentId);
  const ofCaptain =
    parentId !== null && (captainIds === undefined ? remembered : captainIds.includes(parentId));
  return ofCaptain ? <LoadingHeader threadId={threadId} /> : null;
}

function crewThreadsSegment(
  title: string,
  ariaLabel: string,
  members: readonly CrewRosterMember[],
  currentThreadId: string,
  onNavigate: (threadId: string, split?: boolean) => void,
): HeaderBarSegment {
  const worst =
    STATE_META[
      members.reduce<CrewState>(
        (acc, m) => (STATE_META[m.state].rank < STATE_META[acc].rank ? m.state : acc),
        "idle",
      )
    ];
  return captainSeg({
    slot: "threads",
    testId: "captain-hb-threads",
    menu: {
      triggerLabel: `${members.length} crew`,
      ariaLabel,
      title,
      glyph: worst.glyph,
      tone: worst.tone,
      heading: `Crew (${members.length})`,
      testId: "captain-hb-threads-trigger",
      items: members.map((m): HeaderBarMenuItem => {
        const active = m.threadId === currentThreadId;
        const meta = STATE_META[m.state];
        return {
          id: m.threadId,
          keyText: m.task ?? undefined,
          label: m.title,
          detail: active ? "Current" : m.role === null ? meta.label : `${m.role} · ${meta.label}`,
          glyph: meta.glyph,
          active,
          onSelect: (opts) => !active && onNavigate(m.threadId, opts?.split),
        };
      }),
    },
  });
}

/**
 * Resolves whether this thread is a live Captain, crew of a live Captain, or
 * unrelated, and publishes compact statusbar segments to `@bb-plugins/header-bar`.
 */
export function CaptainHeaderRow({ threadId }: ExperimentalThreadHeaderRowProps) {
  const captains = useCaptainQuery("captains", NO_INPUT);
  const captainIds = captains.data?.ids;
  const hasCaptains = captainIds !== undefined && captainIds.length > 0;
  const isCaptain = hasCaptains && captainIds.includes(threadId);
  const crewKeys = useMemo(() => [threadId], [threadId]);
  const crewOf = useCaptainKeyedQuery("crewOf", crewKeys, hasCaptains && !isCaptain);

  const crewCaptainId = crewOf.data?.[threadId];
  const captainId = isCaptain
    ? threadId
    : crewCaptainId && captainIds?.includes(crewCaptainId)
      ? crewCaptainId
      : null;

  const pending =
    captainIds === undefined || (hasCaptains && !isCaptain && crewCaptainId === undefined);
  const known = useHeaderHint(threadId, captainIds, pending ? undefined : captainId);

  if (pending) {
    const error = captainIds === undefined ? captains.error : crewOf.error;
    if (error) return null;
    return known ? (
      <LoadingHeader threadId={threadId} />
    ) : (
      <FirstVisitHeader threadId={threadId} captainIds={captainIds} />
    );
  }
  if (!captainId) return null;
  return (
    <ResolvedHeaderPublisher
      mode={isCaptain ? "captain" : "crew"}
      captainId={captainId}
      threadId={threadId}
    />
  );
}

function degradedSegments(
  mode: "captain" | "crew",
  captainId: string,
  errorMessage: string,
  retrying: boolean,
  onNavigate: (threadId: string, split?: boolean) => void,
  onRetry: () => void,
): readonly HeaderBarSegment[] {
  return [
    captainSeg(
      mode === "crew"
        ? {
            slot: "lineage",
            prefixIcon: "ArrowLeft",
            glyph: { kind: "icon", name: DEFAULT_ICON_GLYPH, tone: "default" },
            label: "Captain",
            tone: "default",
            ariaLabel: "Back to Captain",
            title: errorMessage,
            testId: "captain-hb-lineage",
            onClick: (opts) => onNavigate(captainId, opts?.split),
          }
        : {
            slot: "lineage",
            glyph: { kind: "icon", name: "AlertTriangle", tone: "warning" },
            label: "Crew unavailable",
            tone: "warning",
            title: errorMessage,
            testId: "captain-hb-degraded",
          },
    ),
    captainSeg({
      slot: "action",
      label: retrying ? "Retrying…" : "Retry",
      tone: "muted",
      ariaLabel: "Retry loading crew",
      testId: "captain-hb-retry",
      onClick: onRetry,
    }),
  ];
}

const captainGlyph = (icon: CaptainIcon): HeaderBarGlyph =>
  icon.kind === "image"
    ? { kind: "image", src: icon.src }
    : {
        kind: "icon",
        name: icon.kind === "icon" ? icon.name : DEFAULT_ICON_GLYPH,
        tone: "default",
      };

function ResolvedHeaderPublisher(props: {
  mode: "captain" | "crew";
  captainId: string;
  threadId: string;
}) {
  const { mode, captainId, threadId } = props;
  const input = useMemo(() => ({ captainId }), [captainId]);
  const {
    data: roster,
    error,
    isFetching: retrying,
    refetch,
  } = useCaptainQuery("crewRoster", input);
  const navigate = useBbNavigate();
  const panel = useAppPanel();
  const panelTabs = usePanelTabs();
  const compactViewport = useIsCompactViewport();
  const showOverview = mode === "captain" && (!panelTabs.open || compactViewport);
  const errorMessage = error?.message ?? null;

  const segments = useMemo((): readonly HeaderBarSegment[] => {
    const onNavigate = (targetId: string, split?: boolean) =>
      split ? navigate.toThread(targetId, { split: true }) : navigate.toThread(targetId);
    if (roster === undefined) {
      return errorMessage === null
        ? LOADING_SEGMENTS
        : degradedSegments(
            mode,
            captainId,
            errorMessage,
            retrying,
            onNavigate,
            () => void refetch(),
          );
    }
    const { captain, members } = roster;
    // From the Captain every pick opens beside it; in a crew thread's own pane it takes that pane.
    const openBeside = (targetId: string) => onNavigate(targetId, true);
    if (mode === "crew") {
      const role = members.find((m) => m.threadId === threadId)?.role ?? undefined;
      return [
        captainSeg({
          slot: "lineage",
          prefixIcon: "ArrowLeft",
          glyph: captainGlyph(captain.icon),
          label: captain.name,
          tag: role,
          tone: "default",
          shrink: true,
          ariaLabel: `Back to ${captain.name}`,
          title: `Back to ${captain.name}${role ? ` (${role})` : ""}`,
          testId: "captain-hb-lineage",
          onClick: (opts) => onNavigate(captain.threadId, opts?.split),
        }),
        ...(members.length > 1
          ? [
              crewThreadsSegment(
                `${captain.name} crew (${members.length})`,
                `Switch between ${members.length} crew threads`,
                members,
                threadId,
                onNavigate,
              ),
            ]
          : []),
      ];
    }
    return [
      members.length === 0
        ? captainSeg({
            slot: "lineage",
            label: "No active crew",
            tone: "muted",
            testId: "captain-hb-lineage",
          })
        : crewThreadsSegment(
            `Crew (${members.length})`,
            `${plural(members.length, "crew thread")} — jump to thread`,
            members,
            threadId,
            openBeside,
          ),
      ...(showOverview
        ? [
            captainSeg({
              slot: "action",
              glyph: { kind: "icon", name: "LayoutList", tone: "muted" },
              label: "Overview",
              tone: "muted",
              ariaLabel: "Open Captain Overview",
              title: "Open Captain Overview",
              testId: "captain-hb-overview",
              onClick: () => panel.openTab({ tab: OVERVIEW_TAB }),
            }),
          ]
        : []),
    ];
  }, [
    mode,
    captainId,
    threadId,
    roster,
    errorMessage,
    retrying,
    refetch,
    showOverview,
    navigate,
    panel,
  ]);

  usePublishHeaderBarSegments(threadId, "captain", segments);
  return null;
}
