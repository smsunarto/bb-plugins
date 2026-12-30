/**
 * Small pieces with no shadcn counterpart. Controls come from
 * `./components/ui/*`.
 */
import { experimental_Icon as Icon, UrlLink } from "@get-bb/plugin-sdk/app";
import { Button } from "@bb-plugins/ui/button";
import { GitHubMark } from "./page/icons.tsx";
import { createContext, useContext, type ReactElement, type ReactNode } from "react";
import { Spinner } from "@bb-plugins/ui/spinner";
import { cx } from "./format.ts";
import { useNow } from "./page/hooks.ts";
import { useActive } from "./surface-active.ts";
import { cn } from "@bb-plugins/ui/utils";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@bb-plugins/ui/tooltip";

const cancelPress = (event: { preventDefault(): void }) => event.preventDefault();

/**
 * For a control beside the composer that acts and leaves the user typing:
 * cancelling the press keeps focus, and a phone's keyboard, in the prompt
 * editor. The action stays on click, and keyboard activation is unchanged.
 */
export const KEEP_COMPOSER_FOCUS = { onPointerDown: cancelPress, onMouseDown: cancelPress };

/** A spinner while `pending`, else the icon, if any. */
export function Pending({ pending, icon }: { pending: boolean; icon?: string }) {
  if (pending) return <Spinner />;
  return icon ? <Icon name={icon} className="size-3.5 shrink-0" aria-hidden /> : null;
}

/** A control's 44px touch target under a finger on a phone, Apple's minimum. */
export const COARSE_TARGET_CLASS = "max-md:pointer-coarse:h-11 max-md:pointer-coarse:text-[14px]";
/** Review controls stay tappable on compact layouts and on wider touchscreens. */
export const REVIEW_TARGET =
  "max-md:min-h-11 max-md:min-w-11 pointer-coarse:min-h-11 pointer-coarse:min-w-11";
/** A row or disclosure's 44px touch height under a finger on a phone; its width is already the row's. */
export const COARSE_ROW_CLASS = "max-md:pointer-coarse:min-h-11";
/**
 * A small inline control's touch target under a finger on a phone, widened by
 * a pseudo-element so the layout does not move; the control needs `relative`.
 */
export const INLINE_HIT_CLASS =
  "max-md:pointer-coarse:after:absolute max-md:pointer-coarse:after:-inset-x-2 max-md:pointer-coarse:after:-inset-y-3";

/** An icon button's 44px square touch target under a finger on a phone. */
export const COARSE_ICON_TARGET_CLASS = "max-md:pointer-coarse:size-11";

/** A card's wrapping action, at the panel's 28px control height. */
export const CARD_ACTION_CLASS = `min-w-0 flex-[1_1_8rem] ${COARSE_TARGET_CLASS}`;

/** The same action at its label's width, among a header's controls. */
export const HEADER_ACTION_CLASS = `shrink-0 ${COARSE_TARGET_CLASS}`;

/**
 * A quiet text action beside a status line, such as Retry or Open thread:
 * the className for a Button variant="link" size="sm", in muted text.
 */
export const TEXT_LINK =
  "h-auto shrink-0 p-0 text-xs leading-4 font-normal text-muted-foreground hover:text-foreground";

/**
 * Retry's own 44px target under a finger, at any width (a phone turned on its
 * side is wider than `md`): the button itself, not a pseudo-element, so it stays
 * inside a row sized with `RETRY_ROW_CLASS`.
 */
const RETRY_TARGET_CLASS = "pointer-coarse:h-11 pointer-coarse:min-w-11";

/** A row holding a RetryButton: as tall as the button's target under a finger, so no target reaches the next row. */
export const RETRY_ROW_CLASS = "pointer-coarse:min-h-11 pointer-coarse:py-0";

/**
 * A source's Retry, as a muted text link that keeps its width while it runs:
 * the word stays for layout and a spinner covers it, so the line beside it
 * never loses room. `name` says what it retries, for a screen reader.
 */
export function RetryButton({
  pending,
  onClick,
  name,
}: {
  pending: boolean;
  onClick: () => void;
  name?: string;
}) {
  return (
    <Button
      variant="link"
      size="sm"
      onClick={onClick}
      disabled={pending}
      aria-busy={pending || undefined}
      aria-label={pending ? "Retrying…" : name}
      className={cx(TEXT_LINK, "relative", RETRY_TARGET_CLASS)}
    >
      <span className={pending ? "invisible" : undefined}>Retry</span>
      {pending ? (
        <span className="absolute inset-0 flex items-center justify-center">
          <Spinner className="size-3" />
        </span>
      ) : null}
    </Button>
  );
}

/** A box that scrolls, with the native bar hidden so it covers nothing. */
export const SCROLL_CLASS =
  "overflow-y-auto overscroll-contain [scrollbar-width:none] [&::-webkit-scrollbar]:hidden";

/** The part of a page that scrolls. */
export const PAGE_SCROLL_CLASS = `min-h-0 flex-1 ${SCROLL_CLASS}`;

/** A folded section's header button: its CollapsibleTrigger, chevron first. */
export const DISCLOSURE =
  "flex min-h-6 min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-sm border-0 bg-transparent p-0 text-start";

/** A folded section's chevron: down while open, pointing right while closed. */
export function DisclosureChevron({ open }: { open: boolean }) {
  return (
    <Icon
      name="ChevronDown"
      className={cx(
        "size-3 shrink-0 text-muted-foreground transition-transform motion-reduce:transition-none",
        !open && "-rotate-90",
      )}
      aria-hidden
    />
  );
}

/** Merged has no Badge tone: an outline Badge takes the theme's merged colour with this. */
export const MERGED_BADGE = "border-transparent bg-(--pr-merged)/15 text-(--pr-merged)";

/** Shared uppercase label styling for rail, card, and review sections. */
export const SECTION_LABEL_CLASS =
  "m-0 text-[11px] leading-4 font-normal tracking-[0.06em] text-(--tertiary-foreground) uppercase";

/** A small uppercase label over a section. */
export function SectionLabel({ children }: { children: ReactNode }) {
  return (
    <h2 className="m-0 text-[11px] leading-4 font-normal tracking-[0.06em] text-muted-foreground uppercase">
      {children}
    </h2>
  );
}

const TooltipProvidedContext = createContext(false);

/**
 * Shares one Radix TooltipProvider across a top-level Source Control surface
 * so individual Hint controls do not mount a provider per icon or button.
 */
export function SourceControlTooltips({ children }: { children: ReactNode }) {
  return (
    <TooltipProvidedContext.Provider value={true}>
      <TooltipProvider delayDuration={300}>{children}</TooltipProvider>
    </TooltipProvidedContext.Provider>
  );
}

/**
 * Leaf that subscribes to the shared clock ticker and formats a relative
 * timestamp, isolating periodic ticks from parent component trees.
 */
export function RelativeAge({
  every = 60_000,
  active,
  render,
}: {
  every?: number;
  active?: boolean;
  render: (now: number) => ReactNode;
}) {
  const surfaceActive = useActive();
  const now = useNow(every, active ?? surfaceActive);
  return <>{render(now)}</>;
}

/**
 * shadcn's Tooltip on one control, for an icon button's name or a disabled
 * control's reason. The tree is the same with or without `label`, so the
 * control keeps its focus when the reason comes and goes. A disabled button
 * takes no pointer or focus: wrap it in a focusable span to explain it.
 */
export function Hint({
  label,
  side,
  children,
}: {
  label: ReactNode;
  side?: "top" | "bottom" | "left" | "right";
  children: ReactElement;
}) {
  const provided = useContext(TooltipProvidedContext);
  const tooltip = (
    <Tooltip>
      <TooltipTrigger asChild>{children}</TooltipTrigger>
      {label ? <TooltipContent side={side}>{label}</TooltipContent> : null}
    </Tooltip>
  );
  return provided ? tooltip : <TooltipProvider delayDuration={300}>{tooltip}</TooltipProvider>;
}

/**
 * A control's reason, on hover and keyboard focus: why it is off, or what it
 * does. A disabled button takes neither, so the tooltip sits on a span
 * around it, focusable while `off` (by default, while there is a reason).
 */
export function ReasonHint({
  reason,
  off = Boolean(reason),
  className,
  children,
}: {
  reason: string | null | undefined;
  off?: boolean;
  className?: string;
  children: ReactNode;
}) {
  // A reason can hold a checkout's path, one long word: it wraps inside the tooltip's width.
  const label = reason ? <span className="min-w-0 [overflow-wrap:anywhere]">{reason}</span> : null;
  return (
    <Hint label={label}>
      <span
        className={cn("inline-flex min-w-0", className)}
        // Keyboard readers reach the reason here: the disabled control itself takes no focus.
        // oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex
        tabIndex={off && reason ? 0 : undefined}
      >
        {children}
      </span>
    </Hint>
  );
}

/** The pull request on GitHub: an outlined icon button, opened through bb's link handling. */
export function OpenOnGitHub({
  href,
  label,
  compact = false,
  className,
}: {
  href: string;
  label: string;
  /** The phone header's 28px icon rather than the page header's 32px. */
  compact?: boolean;
  className?: string;
}) {
  return (
    <Hint label="Open in GitHub">
      {/* UrlLink takes no ref: the tooltip anchors on this span. */}
      <span className="inline-flex shrink-0">
        <Button
          variant="outline"
          size="icon-sm"
          className={cn(compact && "size-7", className)}
          asChild
        >
          <UrlLink href={href} aria-label={label}>
            <GitHubMark />
          </UrlLink>
        </Button>
      </span>
    </Hint>
  );
}
