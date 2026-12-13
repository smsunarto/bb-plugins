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
  useBbNavigate,
  type ExperimentalThreadHeaderRowProps,
} from "@get-bb/plugin-sdk/app";
import { useHeaderHint } from "./header-hints.ts";
import { useMemo } from "react";
import { DEFAULT_ICON_GLYPH, type CaptainIcon } from "../contract/icon.ts";
import type { CrewRosterMember, CrewState } from "../contract/rpc.ts";
import { CAPTAIN_OVERVIEW_TAB } from "./banner.tsx";
import { NO_INPUT } from "./collapsed-storage.ts";
import { useCaptainKeyedQuery, useCaptainQuery } from "./rpc-hooks.ts";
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

const captainGlyph = (icon: CaptainIcon): HeaderBarGlyph =>
  icon.kind === "image"
    ? { kind: "image", src: icon.src }
    : {
        kind: "icon",
        name: icon.kind === "icon" ? icon.name : DEFAULT_ICON_GLYPH,
        tone: "default",
      };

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
    if (mode === "crew") {
      const current = members.find((member) => member.threadId === threadId) ?? null;
      const out: HeaderBarSegment[] = [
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
        out.push(
          crewThreadsSegment(
            `${captain.name} crew (${members.length})`,
            `Switch between ${members.length} crew threads`,
            members,
            threadId,
            onNavigate,
          ),
        );
      }
      return out;
    }
    const out: HeaderBarSegment[] = [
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
      out.push(
        captainSeg({
          slot: "action",
          glyph: { kind: "icon", name: "LayoutList", tone: "muted" },
          label: "Overview",
          tone: "muted",
          ariaLabel: "Open Captain Overview",
          title: "Open Captain Overview",
          testId: "captain-hb-overview",
          onClick: () => panel.openTab({ tab: CAPTAIN_OVERVIEW_TAB }),
        }),
      );
    }
    return out;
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
