import { useEffect, useMemo, useRef, useState } from "react";
import {
  experimental_Icon as Icon,
  experimental_useConversationOutline as useConversationOutline,
  experimental_useTimelineViewport as useTimelineViewport,
  useBbNavigate,
  type ExperimentalThreadRailProps,
} from "@get-bb/plugin-sdk/app";
import { usePointerCoarse } from "@bb-plugins/ui/hooks/use-pointer-coarse";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@bb-plugins/ui/tooltip";
import {
  MIN_PROMPTS,
  openingTargets,
  sameTargets,
  type OutlineItem,
  type PromptTargets,
} from "./targets.ts";
import {
  NO_REPLIES,
  locateTargets,
  scrollerBeside,
  indexOutline,
  type Replies,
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
 * below the top, and handles following the latest message. At the scroll limit
 * Next has no target, since nothing below the top can move up to it.
 */
function ShownNavigator({ threadId, users }: { threadId: string; users: readonly OutlineItem[] }) {
  // bb's viewport changes when rows mount or the settled view moves; re-check the ends then.
  const viewport = useTimelineViewport();
  // Replies place the top only when the window holds no user prompt; read them from then on.
  const [readReplies, setReadReplies] = useState(false);
  const assistant = useConversationOutline(threadId, "assistant", { enabled: readReplies });
  // bb keeps each outline array stable until a message changes. Reuse its index,
  // but always measure the mounted rows again on scroll or a press.
  const prompts = useMemo(() => indexOutline(users), [users]);
  // Loaded replies place the top even if the whole-thread read fails; only a
  // complete read may bound a window of tool rows.
  const replies = useMemo<Replies>(
    () =>
      readReplies
        ? { ...indexOutline(assistant.items), complete: assistant.status === "ready" }
        : NO_REPLIES,
    [readReplies, assistant.items, assistant.status],
  );
  const navigate = useBbNavigate();
  const navRef = useRef<HTMLElement>(null);
  const [targets, setTargets] = useState<PromptTargets>(() => openingTargets(users));

  useEffect(() => {
    const rail = navRef.current;
    const scroller = rail === null || viewport === null ? null : scrollerBeside(rail);
    if (scroller === null) return;
    const update = () => {
      const located = locateTargets(scroller, prompts, replies);
      if (located.needsReplies && !readReplies) setReadReplies(true);
      const next = located.targets;
      if (next !== null) setTargets((current) => (sameTargets(current, next) ? current : next));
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
  }, [prompts, replies, readReplies, viewport]);

  const go = (direction: Direction) => {
    const rail = navRef.current;
    const scroller = rail === null ? null : scrollerBeside(rail);
    if (scroller === null) return;
    // Fresh geometry on every press: nothing is remembered from an earlier jump.
    const located = locateTargets(scroller, prompts, replies);
    if (located.needsReplies && !readReplies) setReadReplies(true);
    const next = located.targets;
    // Only tool rows in the window, and not every reply is loaded: a jump now could skip prompts.
    if (next === null) return;
    setTargets((current) => (sameTargets(current, next) ? current : next));
    const target = next[direction];
    if (target === null) return;
    navigate.toThread(threadId, { messageSeq: target.messageSeq });
  };

  /*
   * bb wraps each rail item in a `display: contents` root, so the two arrow
   * cells are items of the rail's own column: Previous takes `order-first`
   * to sit above bb's outline, Next stays below it. Equal cells either side
   * keep the centred outline where it was.
   */
  return (
    <TooltipProvider delayDuration={200}>
      <nav ref={navRef} aria-label="Your prompts" className="contents">
        <div className="order-first flex w-8 justify-center">
          <NavButton
            label="Previous prompt"
            icon="ChevronUp"
            atEnd={targets.previous === null}
            onPress={() => go("previous")}
          />
        </div>
        <div className="flex w-8 justify-center">
          <NavButton
            label="Next prompt"
            icon="ChevronDown"
            atEnd={targets.next === null}
            onPress={() => go("next")}
          />
        </div>
      </nav>
    </TooltipProvider>
  );
}

/**
 * Up and down arrows above and below bb's thread outline that move to the person's own
 * prompt just above or below the top of the view.
 */
export function PromptNavigator({ threadId, visible }: ExperimentalThreadRailProps) {
  const users = useConversationOutline(threadId, "user", { enabled: visible }).items;
  if (!visible || users.length < MIN_PROMPTS) return null;
  return <ShownNavigator threadId={threadId} users={users} />;
}
