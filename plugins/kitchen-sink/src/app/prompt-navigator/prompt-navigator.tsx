import { useEffect, useRef, useState } from "react";
import { experimental_Icon as Icon, useBbNavigate } from "@get-bb/plugin-sdk/app";
import { usePointerCoarse } from "@bb-plugins/ui/hooks/use-pointer-coarse";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@bb-plugins/ui/tooltip";
import {
  useConversationOutline,
  useTimelineViewport,
  type OutlineItem,
  type RevealMessage,
  type ThreadRailProps,
} from "./sdk.ts";
import {
  MIN_PROMPTS,
  openingTargets,
  promptTargets,
  sameTargets,
  type PromptTargets,
} from "./targets.ts";
import {
  measureTimeline,
  scrollRowToTop,
  scrollWasUndone,
  scrollerBeside,
} from "./timeline-dom.ts";

/** Re-check the ends this long after scrolling stops, as bb's viewport does. */
const SETTLE_MS = 120;

/*
 * bb's outline's own controls: muted ink, a `state-hover` fill and foreground
 * ink on hover, and a ring on keyboard focus. Nothing fills on press. On a
 * touch screen wide enough for the rail, an invisible hit area brings each
 * button to 44x44px without widening the rail, and the gap keeps the two apart.
 */
const BUTTON_CLASS =
  "relative flex size-7 cursor-pointer items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-state-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring aria-disabled:cursor-default aria-disabled:opacity-40 aria-disabled:hover:bg-transparent aria-disabled:hover:text-muted-foreground pointer-coarse:before:absolute pointer-coarse:before:-inset-2 pointer-coarse:before:content-['']";

type Direction = keyof PromptTargets;

function NavButton({
  label,
  icon,
  enabled,
  onPress,
}: {
  label: string;
  icon: string;
  enabled: boolean;
  onPress: () => void;
}) {
  const isCoarse = usePointerCoarse();
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        {/* aria-disabled, not disabled: a focused button stays focused at an end, and its tooltip still opens. */}
        <button
          type="button"
          aria-label={label}
          aria-disabled={!enabled}
          onClick={() => {
            if (enabled) onPress();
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
 * The arrows, mounted only while the rail shows and the thread has enough
 * prompts, so a hidden navigator subscribes to nothing and reads no replies.
 *
 * Every click measures the mounted prompt rows at that moment and scrolls a
 * mounted target into place itself, without bb's reveal highlight. bb's reveal
 * (which loads history and highlights the row) is used only for a prompt bb
 * has not mounted, and when bb undoes the scroll because the timeline is
 * following its latest message.
 */
function ShownNavigator({ threadId, users }: { threadId: string; users: readonly OutlineItem[] }) {
  // bb's viewport changes when rows mount or the settled view moves; re-measure then.
  const viewport = useTimelineViewport();
  // Replies place the top only when no user-message row is mounted; read them from then on.
  const [readReplies, setReadReplies] = useState(false);
  const replies = useConversationOutline(threadId, "assistant", { enabled: readReplies }).items;
  const navigate = useBbNavigate() as unknown as { toThread: RevealMessage };
  const navRef = useRef<HTMLElement>(null);
  const [targets, setTargets] = useState<PromptTargets>(() => openingTargets(users));

  useEffect(() => {
    const rail = navRef.current;
    const scroller = rail === null || viewport === null ? null : scrollerBeside(rail);
    if (scroller === null) return;
    const update = () => {
      const measured = measureTimeline(scroller, users, readReplies ? replies : null);
      if (measured.needsReplies && !readReplies) setReadReplies(true);
      if (measured.placement === null) return;
      const next = promptTargets(users, measured.placement);
      setTargets((current) => (sameTargets(current, next) ? current : next));
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    const onScroll = () => {
      clearTimeout(timer);
      timer = setTimeout(update, SETTLE_MS);
    };
    const frame = requestAnimationFrame(update);
    scroller.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      cancelAnimationFrame(frame);
      clearTimeout(timer);
      scroller.removeEventListener("scroll", onScroll);
    };
  }, [users, replies, readReplies, viewport]);

  const go = (direction: Direction) => {
    const rail = navRef.current;
    const scroller = rail === null ? null : scrollerBeside(rail);
    if (scroller === null) return;
    const measured = measureTimeline(scroller, users, readReplies ? replies : null);
    const target =
      measured.placement === null
        ? targets[direction]
        : promptTargets(users, measured.placement)[direction];
    if (target === null) return;
    const reveal = () => navigate.toThread(threadId, { messageSeq: target.messageSeq });
    const row = measured.rows.get(target.id);
    if (row === undefined) {
      reveal();
      return;
    }
    const expectedTop = scrollRowToTop(scroller, row);
    // Following the latest message, bb undoes our scroll; only its reveal moves it then.
    requestAnimationFrame(() => {
      if (scrollWasUndone(scroller, row, expectedTop)) reveal();
    });
  };

  return (
    <TooltipProvider delayDuration={200}>
      <nav
        ref={navRef}
        aria-label="Your prompts"
        className="flex w-8 flex-col items-center gap-1 pointer-coarse:gap-4"
      >
        <NavButton
          label="Previous prompt"
          icon="ChevronUp"
          enabled={targets.previous !== null}
          onPress={() => go("previous")}
        />
        <NavButton
          label="Next prompt"
          icon="ChevronDown"
          enabled={targets.next !== null}
          onPress={() => go("next")}
        />
      </nav>
    </TooltipProvider>
  );
}

/**
 * Up and down arrows under bb's thread outline that move to the person's own
 * prompt just above or below the top of the view.
 */
export function PromptNavigator({ threadId, visible }: ThreadRailProps) {
  const users = useConversationOutline(threadId, "user", { enabled: visible }).items;
  if (!visible || users.length < MIN_PROMPTS) return null;
  return <ShownNavigator threadId={threadId} users={users} />;
}
