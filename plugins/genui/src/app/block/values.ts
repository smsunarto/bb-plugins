// Readers for evaluated props. The evaluator normalizes catalog params by
// kind (core/language/evaluate.ts `param`) and `PropsOf` (core/language/types.ts) carries that
// to the components typed by it; these readers are for content inside `any`
// and `list` params, whose shapes the catalog does not describe, and for the
// components still reading the untyped `Props` bag.
import type { UiNode, Value } from "../../core/language/types";
import {
  finite,
  isAction,
  isBinding,
  isNode,
  isObject,
  isScalar,
  listOf,
  optionalScalarText,
  parseTone,
  scalarText,
  type Tone,
} from "../../core/kit/fields";

export type Props = Readonly<Record<string, Value>>;

export {
  isObject,
  isNode,
  isBinding,
  isAction,
  isScalar,
  scalarText as text,
  optionalScalarText as optionalText,
  finite as finiteNumber,
  listOf as list,
  parseTone as tone,
  type Tone,
};

export function nodes(value: Value | undefined): UiNode[] {
  return listOf(value).filter(isNode);
}

/** BB's timeline accent (a muted blue in the stock themes), else the primary ink. */
export const ACCENT = "var(--color-timeline-accent,var(--primary))";

/** Text color per tone; neutral inherits. */
export const TONE_TEXT: Record<Tone, string> = {
  neutral: "",
  good: "text-success",
  warn: "text-warning-text",
  bad: "text-destructive",
  info: "text-[var(--color-timeline-accent,var(--primary))]",
};

/** The info tone's faint wash with its ink, for marks that aren't badges (Steps' current step). */
export const INFO_WASH =
  "bg-[color-mix(in_oklch,var(--color-timeline-accent,var(--primary))_12%,transparent)] text-[var(--color-timeline-accent,var(--primary))]";

/** Status-dot fill per tone. */
export const TONE_DOT: Record<Tone, string> = {
  neutral: "bg-muted-foreground/45",
  good: "bg-success",
  warn: "bg-warning",
  bad: "bg-destructive",
  info: "bg-[var(--color-timeline-accent,var(--primary))]",
};

/** StatusDot tone per tone. */
export const TONE_STATUS_DOT = {
  neutral: "neutral",
  good: "success",
  warn: "warning",
  bad: "destructive",
  info: "info",
} as const satisfies Record<Tone, "neutral" | "success" | "warning" | "destructive" | "info">;

/** Badge variant per tone (@bb-plugins/ui's status tones). */
export const TONE_BADGE = {
  neutral: "secondary",
  good: "success",
  warn: "warning",
  bad: "danger",
  info: "info",
} as const satisfies Record<Tone, "secondary" | "success" | "warning" | "danger" | "info">;

const NUMBER_FORMAT = new Intl.NumberFormat("en-US", {
  maximumFractionDigits: 2,
});

/** Locale-independent grouping, up to 2 decimals (matches `fmt`). */
export function formatNumber(value: number): string {
  return NUMBER_FORMAT.format(value);
}
