// Inputs beyond the basic set: a +/- stepper, a radio list with details, an
// editable string list, a growing text area, a date field and star ratings.
// Each writes its `$state` binding; the rules live in fieldLogic.ts.
import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type PointerEvent,
} from "react";
import type { PropsOf, Value } from "../../../core/language/types";
import { Button as BaseButton } from "@bb-plugins/ui/button";
import { Input } from "@bb-plugins/ui/input";
import { Label } from "@bb-plugins/ui/label";
import { RadioGroup, RadioGroupItem } from "@bb-plugins/ui/radio-group";
import { Textarea } from "@bb-plugins/ui/textarea";
import { cn } from "@bb-plugins/ui/utils";
import { useUiRuntime } from "../../block/runtime";
import { list, text } from "../../block/values";
import { ACCENT } from "../kit/colors";
import {
  addItem,
  isoDate,
  itemProblem,
  itemText,
  radioOptions,
  ratingMax,
  ratingValue,
  replaceItem,
  starFill,
  stepBy,
  stepPrecision,
  stepRange,
  stepperValue,
} from "./fieldLogic";
import { FieldValidationMessage, useFieldValidation } from "./fieldValidation";
import { CAPTION, CAPTION_LINE, FOCUS_RING, ROW_TARGET } from "../kit/styles";
import { RISE, useEntrance } from "../kit/motion";
import { keepTyping } from "../../block/keepTyping";

/** A 16px stroke glyph in currentColor; host icon names are not guaranteed. */
function Glyph({ d, className }: { d: string; className?: string }) {
  return (
    <svg viewBox="0 0 16 16" aria-hidden className={cn("size-3.5", className)}>
      <path d={d} fill="none" stroke="currentColor" strokeWidth={1.5} strokeLinecap="round" />
    </svg>
  );
}

const MINUS = "M3.5 8h9";
const PLUS = "M3.5 8h9M8 3.5v9";
const CROSS = "M4.5 4.5l7 7M11.5 4.5l-7 7";

// ── Stepper ──────────────────────────────────────────────────────────────────

/** Holding a button steps once, waits, then repeats. */
const HOLD_DELAY_MS = 400;
const HOLD_REPEAT_MS = 70;

/** Steps per key on the focused stepper; Home/End jump to the bounds. */
const STEPPER_KEYS: Readonly<Record<string, number>> = {
  ArrowUp: 1,
  ArrowRight: 1,
  ArrowDown: -1,
  ArrowLeft: -1,
  PageUp: 10,
  PageDown: -10,
  Home: -Infinity,
  End: Infinity,
};

const STEP_BUTTON =
  "flex h-full w-8 shrink-0 cursor-pointer touch-manipulation max-md:size-11 pointer-coarse:size-11 items-center justify-center text-muted-foreground transition-colors duration-150 hover:bg-surface-recessed hover:text-foreground focus-visible:outline-none disabled:pointer-events-none disabled:opacity-35";

export function Stepper({ props }: { props: PropsOf<"Stepper"> }) {
  const { setValue } = useUiRuntime();
  const labelId = useId();
  const binding = props.value;
  const validation = useFieldValidation(binding.value, props.checks, "Stepper");
  const range = stepRange(props.min, props.max, props.step);
  const current = stepperValue(binding.value, range);
  // A held button steps faster than renders land, so it steps from here.
  const latest = useRef(current);
  const hold = useRef<number | undefined>(undefined);
  useLayoutEffect(() => {
    latest.current = current;
  });
  useEffect(
    () => () => {
      clearTimeout(hold.current);
    },
    [],
  );
  const label = props.label ?? null;
  const move = (count: number): boolean => {
    validation.touch();
    const next = stepBy(latest.current, count, range);
    if (next === latest.current) return false;
    latest.current = next;
    setValue(binding.name, next);
    return true;
  };
  const release = () => {
    clearTimeout(hold.current);
    hold.current = undefined;
  };
  const press = (count: number) => (event: PointerEvent<HTMLButtonElement>) => {
    if (event.button !== 0) return;
    // No focus theft from the value, no text selection while held.
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    release();
    if (!move(count)) return;
    const repeat = () => {
      hold.current = move(count) ? window.setTimeout(repeat, HOLD_REPEAT_MS) : undefined;
    };
    hold.current = window.setTimeout(repeat, HOLD_DELAY_MS);
  };
  const buttonProps = (count: number) => ({
    type: "button" as const,
    tabIndex: -1,
    onPointerDown: press(count),
    onLostPointerCapture: release,
    // Pointer presses step on pointerdown; this is keyboard or assistive activation.
    onClick: (event: { detail: number }) => {
      if (event.detail === 0) move(count);
    },
  });
  const onKeyDown = (event: KeyboardEvent) => {
    const count = STEPPER_KEYS[event.key];
    if (count === undefined) return;
    event.preventDefault();
    move(count);
  };
  return (
    // Caption above the control, like the other fields, so a Row of fields lines up.
    <div className="flex min-w-0 flex-col items-start gap-1">
      {label === null ? null : (
        <span id={labelId} className={CAPTION_LINE} title={label}>
          {label}
        </span>
      )}
      {/* oxlint-disable-next-line jsx-a11y/no-noninteractive-element-interactions -- arrow keys step the number */}
      <div
        // oxlint-disable-next-line jsx-a11y/prefer-tag-over-role -- a fieldset brings a border, padding and a minimum width of its own
        role="group"
        aria-labelledby={label === null ? undefined : labelId}
        aria-label={label === null ? binding.name : undefined}
        onKeyDown={onKeyDown}
        className="inline-flex h-8 shrink-0 select-none items-stretch overflow-hidden max-md:h-auto pointer-coarse:h-auto rounded-md border border-border bg-background shadow-xs [-webkit-touch-callout:none] has-[:focus-visible]:ring-1 has-[:focus-visible]:ring-ring"
      >
        <button
          {...buttonProps(-1)}
          aria-label="Decrease"
          disabled={range.min !== null && current <= range.min}
          className={STEP_BUTTON}
        >
          <Glyph d={MINUS} />
        </button>
        <span
          // oxlint-disable-next-line jsx-a11y/prefer-tag-over-role -- edits in place with its own keys
          role="spinbutton"
          tabIndex={0}
          aria-valuenow={current}
          aria-valuemin={range.min ?? undefined}
          aria-valuemax={range.max ?? undefined}
          aria-labelledby={label === null ? undefined : labelId}
          aria-label={label === null ? binding.name : undefined}
          className="flex min-w-10 items-center justify-center px-1 text-sm font-medium tabular-nums text-foreground focus-visible:outline-none"
        >
          {new Intl.NumberFormat("en-US", {
            maximumFractionDigits: stepPrecision(current, range),
          }).format(current)}
        </span>
        <button
          {...buttonProps(1)}
          aria-label="Increase"
          disabled={range.max !== null && current >= range.max}
          className={STEP_BUTTON}
        >
          <Glyph d={PLUS} />
        </button>
      </div>
      <FieldValidationMessage
        id={validation.errorId}
        message={validation.showError ? validation.firstError : null}
      />
    </div>
  );
}

// ── Radio ────────────────────────────────────────────────────────────────────

/** Radio-group arrow keys: next or previous option, wrapping. */

export function Radio({ props }: { props: PropsOf<"Radio"> }) {
  const { setValue } = useUiRuntime();
  const labelId = useId();
  const binding = props.value;
  const label = props.label ?? null;
  const validation = useFieldValidation(binding.value, props.checks, "Radio");
  const options = radioOptions(props.options);
  const selected = options.findIndex((option) => option.value === binding.value);
  return (
    <div className="flex min-w-0 flex-col gap-1">
      {label === null ? null : (
        <span id={labelId} className={CAPTION_LINE} title={label}>
          {label}
        </span>
      )}
      {/* Roving focus and arrow keys come with the group; an arrow key moves the pick too. */}
      <RadioGroup
        aria-labelledby={label === null ? undefined : labelId}
        aria-label={label === null ? binding.name : undefined}
        aria-invalid={validation.showError || undefined}
        aria-describedby={validation.showError ? validation.errorId : undefined}
        // Options are positional: the same value may repeat, and any scalar round-trips.
        value={selected < 0 ? "" : String(selected)}
        onValueChange={(next) => {
          validation.touch();
          setValue(binding.name, options[Number(next)]?.value ?? null);
        }}
        className="-mx-1 flex min-w-0 flex-col gap-0"
      >
        {options.map((option, index) => {
          const id = `${labelId}-${index}`;
          return (
            <div
              // oxlint-disable-next-line react/no-array-index-key -- options are positional; the same value may repeat.
              key={index}
              className="relative flex w-full min-w-0 items-start gap-2 rounded-md px-1 py-1 max-md:py-3 pointer-coarse:py-3 transition-colors duration-150 hover:bg-surface-recessed"
            >
              <RadioGroupItem
                id={id}
                value={String(index)}
                {...keepTyping}
                className="mt-0.5 shrink-0"
              />
              <Label
                htmlFor={id}
                {...keepTyping}
                className={cn(
                  "flex min-w-0 flex-1 cursor-pointer flex-col gap-1 text-sm font-normal leading-5 text-foreground",
                  ROW_TARGET,
                )}
              >
                <span className="min-w-0 truncate" title={itemText(option.value)}>
                  {itemText(option.value)}
                </span>
                {option.detail === null ? null : (
                  <span
                    data-slot="option-description"
                    className="whitespace-normal text-xs leading-4 text-muted-foreground [overflow-wrap:anywhere]"
                  >
                    {option.detail}
                  </span>
                )}
              </Label>
            </div>
          );
        })}
      </RadioGroup>
      <FieldValidationMessage
        id={validation.errorId}
        message={validation.showError ? validation.firstError : null}
      />
    </div>
  );
}

// ── ListEditor ───────────────────────────────────────────────────────────────

export function ListEditor({ props }: { props: PropsOf<"ListEditor"> }) {
  const { setValue } = useUiRuntime();
  const id = useId();
  const hintId = useId();
  const [draft, setDraft] = useState("");
  const [editing, setEditing] = useState<number | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const binding = props.value;
  const label = props.label ?? null;
  const placeholder = props.placeholder ?? "Add an item";
  const validation = useFieldValidation(binding.value, props.checks, "ListEditor");
  const items = list(binding.value);
  const problem = itemProblem(items, draft);
  const add = () => {
    validation.touch();
    const next = addItem(items, draft);
    if (next === null) return;
    setValue(binding.name, next);
    setDraft("");
  };
  const remove = (index: number) => {
    validation.touch();
    setValue(
      binding.name,
      items.filter((_, position) => position !== index),
    );
    setEditing(null);
    input.current?.focus();
  };
  const commit = (index: number, edited: string) => {
    const next = replaceItem(items, index, edited);
    if (next !== null) setValue(binding.name, next);
    setEditing(null);
  };
  return (
    <div className="flex min-w-0 flex-col gap-1">
      {label === null ? null : (
        <Label htmlFor={id} className={cn(CAPTION, "font-normal")}>
          {label}
        </Label>
      )}
      {items.length === 0 ? null : (
        <ul
          aria-label={label ?? binding.name}
          className="flex min-w-0 flex-col md:pointer-fine:-mx-1"
        >
          {items.map((item, index) => (
            <ListEditorRow
              // oxlint-disable-next-line react/no-array-index-key -- rows are positional; a preset list may repeat an entry.
              key={index}
              item={item}
              editing={editing === index}
              onEdit={() => setEditing(index)}
              onCommit={(edited) => commit(index, edited)}
              onRemove={() => remove(index)}
            />
          ))}
        </ul>
      )}
      <div className="flex min-w-0 items-center gap-2">
        <Input
          id={id}
          ref={input}
          type="text"
          value={draft}
          placeholder={placeholder}
          enterKeyHint="done"
          aria-label={label === null ? placeholder : undefined}
          aria-describedby={problem === "duplicate" ? hintId : undefined}
          onChange={(event) => setDraft(event.currentTarget.value)}
          onKeyDown={(event) => {
            if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
            event.preventDefault();
            add();
          }}
          className="h-8 px-2 text-[13px] placeholder:text-subtle-foreground"
        />
        <BaseButton
          type="button"
          size="sm"
          variant="outline"
          disabled={problem !== null}
          onClick={add}
          className="shrink-0 bg-background"
        >
          Add
        </BaseButton>
      </div>
      {problem === "duplicate" ? (
        <p id={hintId} className="text-xs leading-4 text-muted-foreground">
          Already in the list
        </p>
      ) : null}
      <FieldValidationMessage
        id={validation.errorId}
        message={validation.showError ? validation.firstError : null}
      />
    </div>
  );
}

function ListEditorRow({
  item,
  editing,
  onEdit,
  onCommit,
  onRemove,
}: {
  item: Value;
  editing: boolean;
  onEdit: () => void;
  onCommit: (edited: string) => void;
  onRemove: () => void;
}) {
  const row = useEntrance<HTMLLIElement>(RISE);
  const itemButton = useRef<HTMLButtonElement>(null);
  // Finishing an edit from the keyboard returns focus to the item.
  const refocus = useRef(false);
  useEffect(() => {
    if (editing || !refocus.current) return;
    refocus.current = false;
    itemButton.current?.focus();
  }, [editing]);
  const shown = itemText(item);
  return (
    <li ref={row} className="flex min-h-8 min-w-0 items-center gap-1">
      {editing ? (
        <Input
          type="text"
          // oxlint-disable-next-line jsx-a11y/no-autofocus -- the user just asked to edit this item
          autoFocus
          defaultValue={shown}
          enterKeyHint="done"
          aria-label={`Edit ${shown}`}
          // Every exit (Enter, Escape, clicking away) commits on blur, once.
          onBlur={(event) => onCommit(event.currentTarget.value)}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing) return;
            if (event.key === "Escape") event.currentTarget.value = shown;
            else if (event.key !== "Enter") return;
            event.preventDefault();
            refocus.current = true;
            event.currentTarget.blur();
          }}
          className="h-7 flex-1 px-1"
        />
      ) : (
        <button
          ref={itemButton}
          type="button"
          onClick={onEdit}
          aria-label={`${shown}, edit`}
          className={cn(
            "min-w-0 flex-1 cursor-text truncate rounded-md px-1 py-1 text-left max-md:min-h-11 pointer-coarse:min-h-11 touch-manipulation text-sm leading-5 text-foreground transition-colors duration-150 hover:bg-surface-recessed",
            FOCUS_RING,
          )}
          title={shown}
        >
          {shown}
        </button>
      )}
      <BaseButton
        type="button"
        variant="ghost"
        size="icon"
        aria-label={`Remove ${shown}`}
        onClick={onRemove}
        className="size-7 shrink-0 max-md:size-11 pointer-coarse:size-11 text-muted-foreground [&_svg]:size-3"
      >
        <Glyph d={CROSS} className="size-3" />
      </BaseButton>
    </li>
  );
}

// ── TextArea ─────────────────────────────────────────────────────────────────

const TEXTAREA_MAX_ROWS = 12;

/** Grows the area to its content, from its 3 `rows` up to the max, then scrolls. */
function fitHeight(area: HTMLTextAreaElement) {
  area.style.height = "auto";
  const style = getComputedStyle(area);
  const borders = area.offsetHeight - area.clientHeight;
  const padding = parseFloat(style.paddingTop) + parseFloat(style.paddingBottom);
  const limit = (parseFloat(style.lineHeight) || 20) * TEXTAREA_MAX_ROWS + padding + borders;
  const content = area.scrollHeight + borders;
  area.style.height = `${Math.min(content, limit)}px`;
  area.style.overflowY = content > limit ? "auto" : "hidden";
}

export function TextArea({ props }: { props: PropsOf<"TextArea"> }) {
  const { setValue } = useUiRuntime();
  const id = useId();
  const area = useRef<HTMLTextAreaElement>(null);
  const binding = props.value;
  const value = text(binding.value);
  useLayoutEffect(() => {
    if (area.current !== null) fitHeight(area.current);
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- value refits the field to the new text.
  }, [value]);
  // A narrower pane wraps more lines.
  useEffect(() => {
    const element = area.current;
    if (element === null) return;
    let width = element.clientWidth;
    const observer = new ResizeObserver(() => {
      if (element.clientWidth === width) return;
      width = element.clientWidth;
      fitHeight(element);
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  const label = props.label ?? null;
  const placeholder = props.placeholder ?? null;
  const validation = useFieldValidation(binding.value, props.checks, "TextArea");
  return (
    <div className="flex min-w-0 flex-col gap-1">
      {label === null ? null : (
        <Label htmlFor={id} className={cn(CAPTION, "font-normal")}>
          {label}
        </Label>
      )}
      <Textarea
        id={id}
        ref={area}
        rows={3}
        value={value}
        placeholder={placeholder ?? undefined}
        aria-label={label === null ? (placeholder ?? binding.name) : undefined}
        aria-required={validation.required || undefined}
        aria-invalid={validation.showError || undefined}
        aria-describedby={validation.showError ? validation.errorId : undefined}
        onBlur={validation.touch}
        onChange={(event) => setValue(binding.name, event.currentTarget.value)}
        className={cn(
          "block h-auto min-h-8 resize-none overflow-y-hidden overscroll-y-contain px-2 py-1 text-[13px] leading-5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden placeholder:text-subtle-foreground",
          validation.showError && "border-destructive/60",
        )}
      />
      <FieldValidationMessage
        id={validation.errorId}
        message={validation.showError ? validation.firstError : null}
      />
    </div>
  );
}

// ── DateInput ────────────────────────────────────────────────────────────────

export function DateInput({ props }: { props: PropsOf<"DateInput"> }) {
  const { setValue } = useUiRuntime();
  const id = useId();
  const binding = props.value;
  const label = props.label ?? null;
  const validation = useFieldValidation(binding.value, props.checks, "DateInput");
  const date = isoDate(binding.value);
  return (
    <div className="flex min-w-0 flex-col gap-1">
      {label === null ? null : (
        <Label htmlFor={id} className={cn(CAPTION, "font-normal")}>
          {label}
        </Label>
      )}
      {/* The browser's own date picker: no calendar is vendored (react-day-picker isn't a dependency). */}
      <Input
        id={id}
        type="date"
        value={date ?? ""}
        aria-label={label === null ? binding.name : undefined}
        aria-required={validation.required || undefined}
        aria-invalid={validation.showError || undefined}
        aria-describedby={validation.showError ? validation.errorId : undefined}
        onBlur={validation.touch}
        onChange={(event) => {
          validation.touch();
          setValue(binding.name, isoDate(event.currentTarget.value));
        }}
        className={cn(
          "h-8 max-w-52 px-2 text-[13px] tabular-nums [&::-webkit-calendar-picker-indicator]:cursor-pointer [&::-webkit-calendar-picker-indicator]:opacity-60 [&::-webkit-date-and-time-value]:text-left",
          date === null && "text-muted-foreground",
          validation.showError && "border-destructive/60",
        )}
      />
      <FieldValidationMessage
        id={validation.errorId}
        message={validation.showError ? validation.firstError : null}
      />
    </div>
  );
}

// ── Rating ───────────────────────────────────────────────────────────────────

const STAR = "M12 3.2l2.6 5.3 5.8.85-4.2 4.1 1 5.8L12 16.5l-5.2 2.75 1-5.8-4.2-4.1 5.8-.85z";

/** Rating arrow keys: one star up or down. */
const RATING_KEYS: Readonly<Record<string, number>> = {
  ArrowRight: 1,
  ArrowUp: 1,
  ArrowLeft: -1,
  ArrowDown: -1,
};

/** An outlined star with the accent fill clipped to `fill` (0 to 1) of its width. */
function StarGlyph({ fill }: { fill: number }) {
  return (
    <span aria-hidden className="relative size-5">
      <svg viewBox="0 0 24 24" className="absolute inset-0 size-full text-muted-foreground">
        <path d={STAR} fill="none" stroke="currentColor" strokeWidth={1.5} strokeLinejoin="round" />
      </svg>
      {fill > 0 ? (
        <svg
          viewBox="0 0 24 24"
          className="absolute inset-0 size-full"
          style={fill < 1 ? { clipPath: `inset(0 ${(1 - fill) * 100}% 0 0)` } : undefined}
        >
          <path
            d={STAR}
            strokeWidth={1.5}
            strokeLinejoin="round"
            style={{ fill: ACCENT, stroke: ACCENT }}
          />
        </svg>
      ) : null}
    </span>
  );
}

export function Rating({ props }: { props: PropsOf<"Rating"> }) {
  const { setValue } = useUiRuntime();
  const labelId = useId();
  const group = useRef<HTMLDivElement>(null);
  const [preview, setPreview] = useState<number | null>(null);
  const binding = props.value;
  const label = props.label ?? null;
  const validation = useFieldValidation(binding.value, props.checks, "Rating");
  const max = ratingMax(props.max);
  const value = ratingValue(binding.value, max);
  const shown = preview ?? value;
  // Roving focus: Tab lands on the current rating's star, else the first.
  const focusable = Math.min(max, Math.max(1, Math.round(value)));
  const stars = Array.from({ length: max }, (_, index) => index + 1);
  const onKeyDown = (event: KeyboardEvent) => {
    const delta = RATING_KEYS[event.key];
    if (delta === undefined) return;
    event.preventDefault();
    validation.touch();
    const next = Math.min(max, Math.max(0, Math.round(value) + delta));
    setValue(binding.name, next);
    group.current?.querySelectorAll<HTMLElement>('[role="radio"]')[Math.max(1, next) - 1]?.focus();
  };
  return (
    <div className="flex min-w-0 flex-col gap-1">
      {label === null ? null : (
        <span id={labelId} className={CAPTION_LINE} title={label}>
          {label}
        </span>
      )}
      {/* oxlint-disable-next-line jsx-a11y/interactive-supports-focus -- its radios take the focus */}
      <div
        ref={group}
        role="radiogroup"
        aria-labelledby={label === null ? undefined : labelId}
        aria-label={label === null ? binding.name : undefined}
        aria-invalid={validation.showError || undefined}
        aria-describedby={validation.showError ? validation.errorId : undefined}
        onKeyDown={onKeyDown}
        onPointerLeave={() => setPreview(null)}
        className="flex w-fit max-w-full flex-wrap md:pointer-fine:-mx-1.5"
      >
        {stars.map((star) => (
          <button
            key={star}
            type="button"
            // oxlint-disable-next-line jsx-a11y/prefer-tag-over-role -- a star or an answer, drawn by its button
            role="radio"
            aria-checked={star === value}
            aria-label={star === 1 ? "1 star" : `${star} stars`}
            tabIndex={star === focusable ? 0 : -1}
            // Hover previews with a mouse only; on touch it would stick after the tap.
            onPointerEnter={(event) => {
              if (event.pointerType === "mouse") setPreview(star);
            }}
            {...keepTyping}
            onClick={() => {
              validation.touch();
              // Clicking the current rating clears it; drop the preview so the clear shows.
              setValue(binding.name, star === value ? 0 : star);
              setPreview(null);
            }}
            className={cn(
              "flex size-8 cursor-pointer items-center justify-center rounded-md max-md:size-11 pointer-coarse:size-11 touch-manipulation",
              FOCUS_RING,
            )}
          >
            <StarGlyph fill={starFill(shown, star)} />
          </button>
        ))}
      </div>
      <FieldValidationMessage
        id={validation.errorId}
        message={validation.showError ? validation.firstError : null}
      />
    </div>
  );
}
