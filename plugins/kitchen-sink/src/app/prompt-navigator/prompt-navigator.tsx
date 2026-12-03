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
import { followReveal, locateTop, scrollerBeside, type PendingReveal } from "./timeline-dom.ts";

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
  atEnd,
  onPress,
}: {
  label: string;
  icon: string;
  atEnd: boolean;
  onPress: () => void;
}) {
  const isCoarse = usePointerCoarse();
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        {/*
         * aria-disabled, not disabled: a focused button stays focused at an end
         * and its tooltip still opens. The end state can lag a scroll by the
         * settle delay, so a press always re-checks and acts when a target exists.
         */}
        <button
          type="button"
          aria-label={label}
          aria-disabled={atEnd}
          onClick={onPress}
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
 * Every press measures where the top of the view is at that moment and jumps
 * with bb's own reveal, which loads history as needed, lands the prompt just
 * below the top, and handles the scroll limit and following the latest message.
 */
function ShownNavigator({ threadId, users }: { threadId: string; users: readonly OutlineItem[] }) {
  // bb's viewport changes when rows mount or the settled view moves; re-check the ends then.
  const viewport = useTimelineViewport();
  // Replies place the top only when the window holds no user prompt; read them from then on.
  const [readReplies, setReadReplies] = useState(false);
  const replies = useConversationOutline(threadId, "assistant", { enabled: readReplies }).items;
  const navigate = useBbNavigate() as unknown as { toThread: RevealMessage };
  const navRef = useRef<HTMLElement>(null);
  const pending = useRef<PendingReveal | null>(null);
  // The targets from the last time the window placed the top; the opening guess is not one.
  const measured = useRef<PromptTargets | null>(null);
  const [targets, setTargets] = useState<PromptTargets>(() => openingTargets(users));

  useEffect(() => {
    const rail = navRef.current;
    const scroller = rail === null || viewport === null ? null : scrollerBeside(rail);
    if (scroller === null) return;
    const update = () => {
      const located = locateTop(scroller, users, readReplies ? replies : null, pending.current);
      if (located.needsReplies && !readReplies) setReadReplies(true);
      if (located.top === null) return;
      const next = promptTargets(users, located.top);
      measured.current = next;
      setTargets((current) => (sameTargets(current, next) ? current : next));
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    const onScroll = () => {
      followReveal(pending.current, scroller, performance.now());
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
    const located = locateTop(scroller, users, readReplies ? replies : null, pending.current);
    if (located.needsReplies && !readReplies) setReadReplies(true);
    // Only tool rows in the window: fall back to the last placed targets, never a guess.
    const target =
      located.top === null
        ? (measured.current?.[direction] ?? null)
        : promptTargets(users, located.top)[direction];
    if (target === null) return;
    pending.current = {
      seq: target.messageSeq,
      scrollTop: scroller.scrollTop,
      at: performance.now(),
    };
    const next = promptTargets(users, target.messageSeq);
    measured.current = next;
    setTargets((current) => (sameTargets(current, next) ? current : next));
    navigate.toThread(threadId, { messageSeq: target.messageSeq });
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
          atEnd={targets.previous === null}
          onPress={() => go("previous")}
        />
        <NavButton
          label="Next prompt"
          icon="ChevronDown"
          atEnd={targets.next === null}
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
