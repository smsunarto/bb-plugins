import { useCallback, useEffect, useRef, useState } from "react";
import { experimental_Icon as Icon, useBbNavigate } from "@get-bb/plugin-sdk/app";
import { usePointerCoarse } from "@bb-plugins/ui/hooks/use-pointer-coarse";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@bb-plugins/ui/tooltip";
import {
  useConversationOutline,
  useTimelineViewport,
  type OutlineItem,
  type RevealMessage,
  type ThreadRailProps,
  type TimelineViewport,
} from "./sdk.ts";
import {
  MIN_PROMPTS,
  NO_TARGETS,
  firstPromptInView,
  promptTargets,
  type Landing,
  type PromptOffset,
  type PromptTargets,
} from "./targets.ts";

/*
 * bb's outline's own controls: muted ink, a `state-hover` fill and foreground
 * ink on hover, and a ring on keyboard focus. Nothing fills on press. On a
 * touch screen wide enough for the rail, an invisible hit area brings each
 * button to 44x44px without widening the rail, and the gap keeps the two apart.
 */
const BUTTON_CLASS =
  "relative flex size-7 cursor-pointer items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-state-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring aria-disabled:cursor-default aria-disabled:opacity-40 aria-disabled:hover:bg-transparent aria-disabled:hover:text-muted-foreground pointer-coarse:before:absolute pointer-coarse:before:-inset-2 pointer-coarse:before:content-['']";

/**
 * How far a timeline row sits below the top of the conversation's scroll
 * viewport, read from bb's DOM: the rail's `[data-scroll-overlay]` host shares
 * a parent with `[data-page-scroll-viewport]`, whose rows carry
 * `data-timeline-row-id`. Null when any of them is missing.
 */
export function rowOffsetFromTop(rail: Element, rowId: string): number | null {
  const scroller = rail
    .closest("[data-scroll-overlay]")
    ?.parentElement?.querySelector("[data-page-scroll-viewport]");
  const row = scroller?.querySelector(`[data-timeline-row-id="${CSS.escape(rowId)}"]`);
  if (!scroller || !row) return null;
  return row.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
}

function NavButton({
  label,
  icon,
  target,
  onGo,
}: {
  label: string;
  icon: string;
  target: OutlineItem | null;
  onGo: (target: OutlineItem) => void;
}) {
  const isCoarse = usePointerCoarse();
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        {/* aria-disabled, not disabled: a focused button stays focused at an end, and its tooltip still opens. */}
        <button
          type="button"
          aria-label={label}
          aria-disabled={target === null}
          onClick={() => {
            if (target !== null) onGo(target);
          }}
          className={BUTTON_CLASS}
        >
          <Icon name={icon} aria-hidden className="size-4" />
        </button>
      </TooltipTrigger>
      {!isCoarse ? <TooltipContent side="left">{label}</TooltipContent> : null}
    </Tooltip>
  );
}

/**
 * Up and down arrows under bb's thread outline that reveal the person's own
 * prompt just above or below the top of the view, loading history as needed.
 */
export function PromptNavigator({ threadId, visible }: ThreadRailProps) {
  const users = useConversationOutline(threadId, "user", { enabled: visible }).items;
  const viewport = useTimelineViewport();
  // Replies place the top only when no user message is in view; read them from then on.
  const [readReplies, setReadReplies] = useState(false);
  const replies = useConversationOutline(threadId, "assistant", {
    enabled: visible && readReplies,
  }).items;
  const [landing, setLanding] = useState<Landing | null>(null);
  const navRef = useRef<HTMLElement>(null);
  // Measure the first user message in view once per settled viewport, in a frame.
  const [measured, setMeasured] = useState<(PromptOffset & { viewport: TimelineViewport }) | null>(
    null,
  );
  const candidate = firstPromptInView(users, viewport);
  useEffect(() => {
    if (candidate === null || viewport === null) return;
    const frame = requestAnimationFrame(() => {
      const rail = navRef.current;
      const offset = rail === null ? null : rowOffsetFromTop(rail, candidate);
      if (offset !== null) setMeasured({ viewport, id: candidate, offset });
    });
    return () => cancelAnimationFrame(frame);
  }, [candidate, viewport]);
  const navigate = useBbNavigate() as unknown as { toThread: RevealMessage };

  const result = promptTargets({
    users,
    replies: readReplies ? replies : null,
    viewport,
    landing,
    measured: measured?.viewport === viewport ? measured : null,
  });
  if (result.kind === "needs-replies" && !readReplies) setReadReplies(true);
  // While the replies load, keep the last answer so the arrows do not flicker.
  const [lastTargets, setLastTargets] = useState<PromptTargets>(NO_TARGETS);
  if (
    result.kind === "ready" &&
    (result.targets.previous !== lastTargets.previous || result.targets.next !== lastTargets.next)
  ) {
    setLastTargets(result.targets);
  }
  const targets = result.kind === "ready" ? result.targets : lastTargets;

  const go = useCallback(
    (target: OutlineItem) => {
      setLanding({ id: target.id, viewport });
      navigate.toThread(threadId, { messageSeq: target.messageSeq });
    },
    [navigate, threadId, viewport],
  );

  if (viewport === null || users.length < MIN_PROMPTS) return null;
  return (
    <TooltipProvider delayDuration={200}>
      <nav
        ref={navRef}
        aria-label="Your prompts"
        className="flex w-8 flex-col items-center gap-1 pointer-coarse:gap-4"
      >
        <NavButton label="Previous prompt" icon="ChevronUp" target={targets.previous} onGo={go} />
        <NavButton label="Next prompt" icon="ChevronDown" target={targets.next} onGo={go} />
      </nav>
    </TooltipProvider>
  );
}
