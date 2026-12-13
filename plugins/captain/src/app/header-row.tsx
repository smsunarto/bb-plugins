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
  experimental_usePluginId as usePluginId,
  experimental_useAppPanel as useAppPanel,
  experimental_usePanelTabs as usePanelTabs,
  experimental_useRpcKeyedQuery as useRpcKeyedQuery,
  experimental_useRpcQuery as useRpcQuery,
  useBbNavigate,
  type ExperimentalThreadHeaderRowProps,
} from "@get-bb/plugin-sdk/app";
import { readStoredJson, removeStoredKey, writeStoredJson } from "./collapsed-storage.ts";
import { useEffect, useMemo } from "react";
import { DEFAULT_ICON_GLYPH, type CaptainIcon } from "../contract/icon.ts";
import {
  captainContract,
  type CrewRoster,
  type CrewRosterMember,
  type CrewState,
} from "../contract/rpc.ts";
import { CAPTAIN_OVERVIEW_TAB } from "./banner.tsx";
import { useIsCompactViewport } from "@bb-plugins/ui/hooks/use-compact-viewport";

/** Slot registration order kept alongside the shared statusbar host (`kitchen-sink` = 10). */
export const CAPTAIN_HEADER_ROW_ORDER = 20;

/** Highest precedence for Captain/Crew lineage and crew switcher slots. */
export const CAPTAIN_SEGMENT_PRIORITY = 10;

const NO_INPUT = {};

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
  idle: { label: "Idle", rank: 3, glyph: { kind: "dot", tone: "muted" }, tone: "muted" },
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

function captainGlyph(icon: CaptainIcon): HeaderBarGlyph {
  return icon.kind === "image"
    ? { kind: "image", src: icon.src }
    : {
        kind: "icon",
        name: icon.kind === "icon" ? icon.name : DEFAULT_ICON_GLYPH,
        tone: "default",
      };
}

function worstCrewState(members: readonly CrewRosterMember[]): CrewState {
  let worst: CrewState = "idle";
  for (const member of members) {
    if (STATE_META[member.state].rank < STATE_META[worst].rank) worst = member.state;
  }
  return worst;
}

function crewThreadsSegment(
  title: string,
  ariaLabel: string,
  members: readonly CrewRosterMember[],
  currentThreadId: string,
  onNavigate: (threadId: string, split?: boolean) => void,
): HeaderBarSegment {
  const worst = STATE_META[worstCrewState(members)];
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
      items: members.map((member): HeaderBarMenuItem => {
        const active = member.threadId === currentThreadId;
        const state = STATE_META[member.state].label;
        return {
          id: member.threadId,
          keyText: member.task ?? undefined,
          label: member.title,
          detail: active ? "Current" : member.role === null ? state : `${member.role} · ${state}`,
          glyph: STATE_META[member.state].glyph,
          active,
          onSelect: (options) => {
            if (!active) onNavigate(member.threadId, options?.split);
          },
        };
      }),
      testId: "captain-hb-threads-trigger",
    },
  });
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
    mode === "crew"
      ? captainSeg({
          slot: "lineage",
          prefixIcon: "ArrowLeft",
          glyph: { kind: "icon", name: DEFAULT_ICON_GLYPH, tone: "default" },
          label: "Captain",
          tone: "default",
          ariaLabel: "Back to Captain",
          title: errorMessage,
          testId: "captain-hb-lineage",
          onClick: (options) => onNavigate(captainId, options?.split),
        })
      : captainSeg({
          slot: "lineage",
          glyph: { kind: "icon", name: "AlertTriangle", tone: "warning" },
          label: "Crew unavailable",
          tone: "warning",
          title: errorMessage,
          testId: "captain-hb-degraded",
        }),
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

function buildCaptainSegments(args: {
  readonly mode: "captain" | "crew";
  readonly captainId: string;
  readonly threadId: string;
  readonly roster: CrewRoster | undefined;
  readonly errorMessage: string | null;
  readonly retrying: boolean;
  readonly showOverview: boolean;
  readonly onNavigate: (threadId: string, split?: boolean) => void;
  readonly onOpenOverview: () => void;
  readonly onRetry: () => void;
}): readonly HeaderBarSegment[] {
  const { mode, captainId, threadId, roster, errorMessage, retrying, showOverview, onNavigate } =
    args;
  if (roster === undefined) {
    return errorMessage === null
      ? LOADING_SEGMENTS
      : degradedSegments(mode, captainId, errorMessage, retrying, onNavigate, args.onRetry);
  }
  const { captain, members } = roster;
  if (mode === "crew") {
    const current = members.find((member) => member.threadId === threadId) ?? null;
    const segments: HeaderBarSegment[] = [
      captainSeg({
        slot: "lineage",
        prefixIcon: "ArrowLeft",
        glyph: captainGlyph(captain.icon),
        label: captain.name,
        tag: current?.role ?? undefined,
        tone: "default",
        shrink: true,
        ariaLabel: `Back to ${captain.name}`,
        title: current?.role
          ? `Back to ${captain.name} (${current.role})`
          : `Back to ${captain.name}`,
        testId: "captain-hb-lineage",
        onClick: (options) => onNavigate(captain.threadId, options?.split),
      }),
    ];
    if (members.length > 1) {
      segments.push(
        crewThreadsSegment(
          `${captain.name} crew (${members.length})`,
          `Switch between ${members.length} crew threads`,
          members,
          threadId,
          onNavigate,
        ),
      );
    }
    return segments;
  }
  const segments: HeaderBarSegment[] = [
    members.length === 0
      ? captainSeg({
          slot: "lineage",
          label: "No active crew",
          tone: "muted",
          testId: "captain-hb-lineage",
        })
      : crewThreadsSegment(
          `Crew (${members.length})`,
          `${members.length} crew ${members.length === 1 ? "thread" : "threads"} — jump to thread`,
          members,
          threadId,
          onNavigate,
        ),
  ];
  if (showOverview) {
    segments.push(
      captainSeg({
        slot: "action",
        glyph: { kind: "icon", name: "LayoutList", tone: "muted" },
        label: "Overview",
        tone: "muted",
        ariaLabel: "Open Captain Overview",
        title: "Open Captain Overview",
        testId: "captain-hb-overview",
        onClick: args.onOpenOverview,
      }),
    );
  }
  return segments;
}

/**
 * Resolves whether this thread is a live Captain, crew of a live Captain, or
 * unrelated, and publishes compact statusbar segments to `@bb-plugins/header-bar`.
 */
export function CaptainHeaderRow({ threadId }: ExperimentalThreadHeaderRowProps) {
  const captains = useRpcQuery({ contract: captainContract, method: "captains", input: NO_INPUT });
  const captainIds = captains.data?.ids;
  const hasCaptains = captainIds !== undefined && captainIds.length > 0;
  const isCaptain = hasCaptains && captainIds.includes(threadId);
  const crewKeys = useMemo(() => [threadId], [threadId]);
  const crewOf = useRpcKeyedQuery({
    contract: captainContract,
    method: "crewOf",
    keys: crewKeys,
    enabled: hasCaptains && !isCaptain,
  });

  const crewCaptainId = crewOf.data?.[threadId];
  const captainId = isCaptain
    ? threadId
    : crewCaptainId && captainIds?.includes(crewCaptainId)
      ? crewCaptainId
      : null;

  // Remember only geometry. Never request a roster or expose controls on a cached hint.
  const key = `${usePluginId()}:header-row:${threadId}`;
  const known = useMemo(() => readStoredJson(key, (value) => value === true, false), [key]);
  const pending =
    captainIds === undefined || (hasCaptains && !isCaptain && crewCaptainId === undefined);
  useEffect(() => {
    if (pending) return;
    if (captainId) writeStoredJson(key, true);
    else removeStoredKey(key);
  }, [key, pending, captainId]);

  if (pending) {
    const error = captainIds === undefined ? captains.error : crewOf.error;
    return known && !error ? <LoadingHeader threadId={threadId} /> : null;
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

function ResolvedHeaderPublisher({
  mode,
  captainId,
  threadId,
}: {
  mode: "captain" | "crew";
  captainId: string;
  threadId: string;
}) {
  const input = useMemo(() => ({ captainId }), [captainId]);
  const {
    data: rosterData,
    error: rosterError,
    isFetching: rosterFetching,
    refetch: refetchRoster,
  } = useRpcQuery({ contract: captainContract, method: "crewRoster", input });
  const navigate = useBbNavigate();
  const panel = useAppPanel();
  const panelTabs = usePanelTabs();
  const compactViewport = useIsCompactViewport();
  const showOverview = mode === "captain" && (!panelTabs.open || compactViewport);

  const segments = useMemo(
    () =>
      buildCaptainSegments({
        mode,
        captainId,
        threadId,
        roster: rosterData,
        errorMessage: rosterError?.message ?? null,
        retrying: rosterFetching,
        showOverview,
        onNavigate: (targetId, split) =>
          split ? navigate.toThread(targetId, { split: true }) : navigate.toThread(targetId),
        onOpenOverview: () => {
          panel.openTab({ tab: CAPTAIN_OVERVIEW_TAB });
        },
        onRetry: () => {
          void refetchRoster();
        },
      }),
    [
      mode,
      captainId,
      threadId,
      rosterData,
      rosterError?.message,
      rosterFetching,
      refetchRoster,
      showOverview,
      navigate,
      panel,
    ],
  );

  usePublishHeaderBarSegments(threadId, "captain", segments);
  return null;
}
