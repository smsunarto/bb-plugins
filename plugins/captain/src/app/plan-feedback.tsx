/**
 * Request changes on a plan ask: an inline box for what should change. The
 * banner and the Overview both open it from the Request changes button; its
 * text is the item's shared draft (see other-drafts.ts), so it survives a
 * remount. Escape cancels, Ctrl- or ⌘-Enter sends, plain Enter adds a line.
 */
import { CompactButton, Button } from "@bb-plugins/ui/button";
import { Icon } from "@bb-plugins/ui/icon";
import { Kbd } from "@bb-plugins/ui/kbd";
import { surface } from "@bb-plugins/ui/surface";
import { Textarea } from "@bb-plugins/ui/textarea";
import { cn } from "@bb-plugins/ui/utils";
import { useId, useState, type KeyboardEvent } from "react";
import { PLAN_FEEDBACK_MAX } from "../contract/ask-answer.ts";
import { TAP, TEXT_ACTION_PRESS } from "./banner-tokens.ts";

const EMPTY = "Say what should change before sending.";

/** ⌘ on Apple platforms, Ctrl elsewhere: the modifier that sends. */
function sendModifier(): string {
  const platform =
    (navigator as Navigator & { userAgentData?: { platform?: string } }).userAgentData?.platform ??
    navigator.platform;
  return /mac|iphone|ipad|ios/iu.test(platform) ? "⌘" : "Ctrl";
}

export function PlanFeedback({
  value,
  onChange,
  onCancel,
  onSubmit,
  pending = false,
  compact = true,
  plan = null,
  className,
}: {
  value: string;
  onChange: (value: string) => void;
  onCancel: () => void;
  /** The trimmed feedback; called only when it is not empty. */
  onSubmit: (feedback: string) => void;
  /** The answer is sending: the box holds its text and waits. */
  pending?: boolean;
  /** The banner's compact controls; the Overview uses its larger ones. */
  compact?: boolean;
  /** The clamped plan above, which the user can open while writing; null where it shows whole. */
  plan?: { id: string; open: boolean; toggle: () => void } | null;
  className?: string;
}) {
  const hintId = useId();
  const [refused, setRefused] = useState(false);
  const Control = compact ? CompactButton : Button;
  const submit = () => {
    if (pending) return;
    const text = value.trim();
    if (text === "") {
      setRefused(true);
      return;
    }
    onSubmit(text);
  };
  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      if (!pending) onCancel();
      return;
    }
    if (
      event.key === "Enter" &&
      (event.metaKey || event.ctrlKey) &&
      !event.nativeEvent.isComposing
    ) {
      event.preventDefault();
      submit();
    }
  };
  const modifier = sendModifier();
  return (
    <form
      data-captain-plan-feedback=""
      aria-busy={pending}
      className={cn("flex min-w-0 flex-1 flex-col gap-1.5", className)}
      onSubmit={(event) => {
        event.preventDefault();
        submit();
      }}
    >
      <Textarea
        ref={focusOnMount}
        aria-label="What should change in the plan"
        aria-describedby={hintId}
        aria-invalid={refused || undefined}
        placeholder="What should change? The Captain gets this with your answer."
        rows={3}
        maxLength={PLAN_FEEDBACK_MAX}
        value={value}
        readOnly={pending}
        onKeyDown={onKeyDown}
        className={cn("max-h-[8lh] min-h-[3lh] w-full min-w-0 resize-y text-xs leading-snug", TAP)}
        onChange={(event) => {
          if (refused) setRefused(false);
          onChange(event.target.value);
        }}
      />
      <div className="flex min-w-0 flex-wrap items-center justify-end gap-1.5 max-sm:grid max-sm:grid-cols-2">
        <p
          id={hintId}
          role={refused ? "alert" : undefined}
          className={cn(
            "m-0 me-auto min-w-0 text-2xs leading-4 max-sm:col-span-2",
            // A touch keyboard has no ⌘ or Ctrl to press: the hint shows only with a pointer.
            refused ? "text-destructive" : "text-muted-foreground pointer-coarse:hidden",
          )}
        >
          {refused ? (
            EMPTY
          ) : (
            <>
              <Kbd className="h-4 min-w-4 text-2xs">{modifier}</Kbd>
              <Kbd className="ms-0.5 h-4 min-w-4 text-2xs">↵</Kbd> to send ·{" "}
              <Kbd className="h-4 min-w-4 text-2xs">Esc</Kbd> to cancel
            </>
          )}
        </p>
        {plan ? (
          <Control
            type="button"
            size="sm"
            variant="ghost"
            tone="muted"
            className={cn(
              TAP,
              surface.bannerHover,
              TEXT_ACTION_PRESS,
              "px-2 max-sm:col-span-2 max-sm:w-full max-sm:justify-center",
            )}
            aria-expanded={plan.open}
            aria-controls={plan.id}
            onClick={plan.toggle}
            onKeyDown={onKeyDown}
          >
            <Icon name="FileText" aria-hidden data-icon="inline-start" className="size-3.5!" />
            {plan.open ? "Close plan" : "Read plan"}
          </Control>
        ) : null}
        <Control
          type="button"
          size="sm"
          variant="ghost"
          tone="muted"
          className={cn(
            TAP,
            surface.bannerHover,
            TEXT_ACTION_PRESS,
            "px-2 max-sm:w-full max-sm:justify-center",
          )}
          disabled={pending}
          onClick={onCancel}
          onKeyDown={onKeyDown}
        >
          Cancel
        </Control>
        <Control
          type="submit"
          size="sm"
          className={cn(TAP, "max-sm:w-full max-sm:justify-center")}
          disabled={pending || value.trim() === ""}
          aria-keyshortcuts={modifier === "⌘" ? "Meta+Enter" : "Control+Enter"}
          onKeyDown={onKeyDown}
        >
          {pending ? "Sending…" : "Send changes"}
        </Control>
      </div>
    </form>
  );
}

/** The box opens on request, so it takes focus as it mounts, at the end of any draft. */
function focusOnMount(node: HTMLTextAreaElement | null): void {
  if (node === null) return;
  node.focus({ preventScroll: true });
  node.setSelectionRange(node.value.length, node.value.length);
}
