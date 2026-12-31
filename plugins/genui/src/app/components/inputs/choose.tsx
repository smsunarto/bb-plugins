// Choosing: option cards (pictures or details), colour swatches, suggested
// follow-up questions, and a swipeable row of cards. The rules live in
// choose-logic.ts.
import {
  useContext,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import type { PropsOf, Scalar } from "../../../core/language/types";
import { Icon } from "@bb-plugins/ui/icon";
import { cn } from "@bb-plugins/ui/utils";
import { resolveIconName } from "../../block/icons";
import { RenderNode } from "../../block/render";
import {
  CardDepthContext,
  NodeKeyContext,
  sentFor,
  useAnswers,
  useUiRuntime,
} from "../../block/runtime";
import { list, nodes, type Props } from "../../block/values";
import { actionIntent, sendEffect, type SendEffect } from "./action-logic";
import {
  cardOptions,
  followUpPrompts,
  sameColor,
  swatchColors,
  togglePick,
  type CardOption,
} from "../../../core/components/inputs/choose-logic";
import { CheckMark, ErrorLine } from "../content/display";
import { FieldValidationMessage, useFieldValidation } from "./fieldValidation";
import { ActionHint, AnswerControls, InMessageLine, SentLine, useClosedChoices } from "./button";
import { CAPTION } from "../kit/styles";
import { useImageUrl, type ImageState } from "../content/media";
import { reducedMotion, RISE, useEntrance } from "../kit/motion";
import { useGroupPicture, ViewerGroup } from "../media/viewer";
import { keepTyping } from "../../block/keepTyping";
import { Button } from "@bb-plugins/ui/button";
import { Skeleton } from "@bb-plugins/ui/skeleton";

/** Selectable tiles get an offset ring, so focus never reads as selection. */
const TILE_FOCUS =
  "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background";

/** Arrow keys of a roving radio group: next or previous option, wrapping. */
const ROVING_KEYS: Readonly<Record<string, number>> = {
  ArrowDown: 1,
  ArrowRight: 1,
  ArrowUp: -1,
  ArrowLeft: -1,
};

/**
 * Keyboard for a radio group drawn as tiles: arrows move focus and pick, like
 * native radios. Returns the handler for the group element.
 */
function useRovingRadios(pick: (index: number) => void) {
  const group = useRef<HTMLDivElement>(null);
  const onKeyDown = (event: KeyboardEvent) => {
    const delta = ROVING_KEYS[event.key];
    const radios = Array.from(group.current?.querySelectorAll<HTMLElement>('[role="radio"]') ?? []);
    const from = radios.indexOf(event.target as HTMLElement);
    if (delta === undefined || from < 0) return;
    event.preventDefault();
    const to = (from + delta + radios.length) % radios.length;
    radios[to]?.focus();
    pick(to);
  };
  return { group, onKeyDown };
}

// ── OptionCards ──────────────────────────────────────────────────────────────

/** Whether the browser could draw the picture at `url`. */
type Decoded = { readonly url: string; readonly ok: boolean };

/** An option's picture, read like every image through the runtime (files and the https proxy). */
function OptionPicture({
  src,
  picture,
  decoded,
  setDecoded,
}: {
  src: string;
  picture: ImageState;
  decoded: Decoded | null;
  setDecoded: (decoded: Decoded) => void;
}) {
  const url = picture.status === "ready" ? picture.url : null;
  const result = url !== null && decoded?.url === url ? decoded : null;
  const failed =
    picture.status === "failed"
      ? picture.error
      : result?.ok === false
        ? `Couldn't load ${src}`
        : null;
  return (
    <span className="relative block aspect-[4/3] w-full overflow-hidden bg-surface-recessed">
      {failed !== null ? (
        <span
          title={failed}
          className="absolute inset-0 flex items-center justify-center px-3 text-center text-xs text-muted-foreground"
        >
          {picture.status === "failed" && picture.off ? "Web images are off" : "Image unavailable"}
        </span>
      ) : result === null ? (
        <Skeleton className="absolute inset-0 rounded-none" />
      ) : null}
      {url === null || failed !== null ? null : (
        <img
          src={url}
          alt=""
          decoding="async"
          draggable={false}
          onLoad={() => setDecoded({ url, ok: true })}
          onError={() => setDecoded({ url, ok: false })}
          className={cn(
            "absolute inset-0 size-full object-cover transition-opacity duration-300 motion-reduce:transition-none",
            result?.ok ? "opacity-100" : "opacity-0",
          )}
        />
      )}
    </span>
  );
}

/** The radio dot or checkbox tick of a tile; `onImage` floats it over a picture. */
function SelectionMark({
  checked,
  multiple,
  onImage,
}: {
  checked: boolean;
  multiple: boolean;
  onImage: boolean;
}) {
  return (
    <span
      aria-hidden
      className={cn(
        "flex size-4 shrink-0 items-center justify-center border transition-colors duration-150 motion-reduce:transition-none",
        multiple ? "rounded-[5px]" : "rounded-full",
        checked
          ? "border-transparent bg-primary text-primary-foreground"
          : "border-border bg-background",
        onImage && "absolute right-2 top-2 shadow-[0_1px_3px_rgb(0_0_0/0.25)]",
        // Over the picture's own button, so a press on the mark picks.
        onImage && "z-10",
        onImage && !checked && "border-white/80 bg-black/20 backdrop-blur-sm",
      )}
    >
      {!checked ? null : multiple ? (
        <CheckMark className="size-3" />
      ) : (
        <span className="size-1.5 rounded-full bg-primary-foreground" />
      )}
    </span>
  );
}

function OptionCard({
  option,
  order,
  checked,
  multiple,
  tabIndex,
  onSelect,
}: {
  option: CardOption;
  order: number;
  checked: boolean;
  multiple: boolean;
  tabIndex: number;
  onSelect: () => void;
}) {
  const rise = useEntrance<HTMLDivElement>(RISE);
  const icon = option.icon === null ? null : resolveIconName(option.icon);
  const picture = useImageUrl(option.image);
  const [decoded, setDecoded] = useState<Decoded | null>(null);
  // Null for a picture that can't be read or drawn: there is nothing to open, so its place picks the option.
  const url =
    picture.status !== "ready" || (decoded?.url === picture.url && !decoded.ok)
      ? null
      : picture.url;
  const view = useGroupPicture(
    order,
    url !== null || (option.image !== null && picture.status === "loading")
      ? {
          url,
          alt: option.title,
          caption: option.detail === null ? option.title : `${option.title} · ${option.detail}`,
        }
      : null,
  );
  return (
    // The tile is the option's radio, so the picture is a button of its own over it: a press on the
    // picture opens it, one on the text or the mark picks the option.
    <div ref={rise} className="relative flex min-w-0 flex-col">
      <button
        type="button"
        role={multiple ? "checkbox" : "radio"}
        aria-checked={checked}
        tabIndex={tabIndex}
        onClick={onSelect}
        {...keepTyping}
        className={cn(
          "relative flex min-w-0 flex-1 cursor-pointer touch-manipulation flex-col overflow-hidden rounded-lg border bg-background text-left transition-[border-color,box-shadow,background-color] duration-150 motion-reduce:transition-none",
          TILE_FOCUS,
          checked
            ? "border-primary shadow-[0_0_0_1px_var(--primary)]"
            : "border-border hover:border-foreground/25 [@media(hover:hover)]:hover:bg-surface-recessed/50",
        )}
      >
        {option.image === null ? null : (
          <OptionPicture
            src={option.image}
            picture={picture}
            decoded={decoded}
            setDecoded={setDecoded}
          />
        )}
        <span className="flex min-w-0 flex-1 items-start gap-2 px-3 py-3">
          {icon === null ? null : (
            <span className="flex size-8 shrink-0 items-center justify-center rounded-md bg-surface-recessed text-foreground">
              <Icon name={icon} aria-hidden className="size-4" />
            </span>
          )}
          <span
            className={cn("flex min-w-0 flex-1 flex-col gap-1", icon !== null && "self-center")}
          >
            <span
              className="min-w-0 truncate text-sm font-medium leading-5 text-foreground"
              title={option.title}
            >
              {option.title}
            </span>
            {option.detail === null ? null : (
              <span
                data-slot="option-description"
                className="text-xs leading-4 text-muted-foreground [overflow-wrap:anywhere]"
              >
                {option.detail}
              </span>
            )}
          </span>
          {option.image === null ? (
            <SelectionMark checked={checked} multiple={multiple} onImage={false} />
          ) : null}
        </span>
        {option.image === null ? null : (
          <SelectionMark checked={checked} multiple={multiple} onImage />
        )}
      </button>
      {url === null ? null : (
        <button
          type="button"
          aria-label={`View ${option.title} full size`}
          onClick={(event) => view(event.currentTarget)}
          className={cn(
            "absolute inset-x-px top-px aspect-[4/3] cursor-pointer rounded-t-lg hover:backdrop-brightness-110",
            TILE_FOCUS,
          )}
        />
      )}
    </div>
  );
}

/**
 * A grid of option tiles bound to a state: a scalar state picks one (radio
 * semantics), a list state picks several (checkboxes). Picture options are
 * small tiles, two to a phone row; text options are wider, one to a phone row.
 */
export function OptionCards({ props }: { props: PropsOf<"OptionCards"> }) {
  const { setValue } = useUiRuntime();
  const labelId = useId();
  const binding = props.value;
  const validation = useFieldValidation(binding.value, props.checks, "OptionCards");
  const options = cardOptions(props.options);
  const values: Scalar[] = options.map((option) => option.value);
  const multiple = Array.isArray(binding.value);
  const picked = multiple ? list(binding.value) : [binding.value];
  const { group, onKeyDown } = useRovingRadios((index) => {
    validation.touch();
    if (!multiple) setValue(binding.name, values[index] ?? null);
  });
  if (options.length === 0) return null;
  const label = props.label ?? null;
  const selected = multiple ? -1 : values.findIndex((value) => value === binding.value);
  const pictured = options.some((option) => option.image !== null);
  const grid: CSSProperties = {
    gridTemplateColumns: pictured
      ? "repeat(auto-fill,minmax(min(9rem,100%),1fr))"
      : "repeat(auto-fit,minmax(min(12.5rem,100%),1fr))",
  };
  return (
    <div className="flex min-w-0 flex-col gap-1">
      {label === null ? null : (
        <span id={labelId} className={CAPTION}>
          {label}
        </span>
      )}
      <ViewerGroup>
        {/* oxlint-disable-next-line jsx-a11y/no-static-element-interactions -- arrow keys move between its radios */}
        <div
          ref={group}
          role={multiple ? "group" : "radiogroup"}
          aria-labelledby={label === null ? undefined : labelId}
          aria-label={label === null ? binding.name : undefined}
          aria-invalid={validation.showError || undefined}
          aria-describedby={validation.showError ? validation.errorId : undefined}
          onKeyDown={multiple ? undefined : onKeyDown}
          className="grid min-w-0 gap-2"
          style={grid}
        >
          {options.map((option, index) => (
            <OptionCard
              // Options are positional; the same value may repeat.
              key={index}
              option={option}
              order={index}
              checked={multiple ? picked.includes(option.value) : index === selected}
              multiple={multiple}
              // Roving focus for radios: Tab lands on the selected option, else the first.
              tabIndex={multiple || index === Math.max(0, selected) ? 0 : -1}
              onSelect={() => {
                validation.touch();
                setValue(
                  binding.name,
                  multiple ? togglePick(picked, option.value, values) : option.value,
                );
              }}
            />
          ))}
        </div>
      </ViewerGroup>
      <FieldValidationMessage
        id={validation.errorId}
        message={validation.showError ? validation.firstError : null}
      />
    </div>
  );
}

// ── Swatches ─────────────────────────────────────────────────────────────────

/** CSS-wide keywords pass CSS.supports but name no colour. */
const CSS_WIDE_KEYWORD = /^(inherit|initial|unset|revert|revert-layer)$/i;

function isCssColor(value: string): boolean {
  return CSS.supports("color", value) && !CSS_WIDE_KEYWORD.test(value);
}

/**
 * Colour chips with name and value. Without a state it is a palette: a tap
 * copies the value. With a state it is a single-choice colour picker.
 */
export function Swatches({ props }: { props: PropsOf<"Swatches"> }) {
  const { setValue, run } = useUiRuntime();
  const labelId = useId();
  const binding = props.value ?? null;
  const picker = binding !== null;
  const validation = useFieldValidation(
    binding?.value ?? null,
    picker ? props.checks : undefined,
    "Swatches",
  );
  const parsed = swatchColors(props.colors, isCssColor);
  const colors = parsed.colors;
  const { group, onKeyDown } = useRovingRadios((index) => {
    if (picker && colors[index] !== undefined) {
      validation.touch();
      setValue(binding.name, colors[index].value);
    }
  });
  const label = props.label ?? null;
  const selected = picker ? colors.findIndex((color) => sameColor(binding.value, color.value)) : -1;
  const invalid =
    parsed.invalid.length === 0 ? null : (
      <ErrorLine message={`Not CSS colors: ${parsed.invalid.join(", ")}`} />
    );
  if (colors.length === 0) return invalid;
  return (
    <div className="flex min-w-0 flex-col gap-1">
      {label === null ? null : (
        <span id={labelId} className={CAPTION}>
          {label}
        </span>
      )}
      {/* oxlint-disable-next-line jsx-a11y/no-static-element-interactions -- arrow keys move between its radios */}
      <div
        ref={group}
        role={picker ? "radiogroup" : "group"}
        aria-labelledby={label === null ? undefined : labelId}
        aria-label={label === null ? (picker ? binding.name : "Colors") : undefined}
        onKeyDown={picker ? onKeyDown : undefined}
        className="grid min-w-0 grid-cols-[repeat(auto-fill,minmax(min(10.5rem,100%),1fr))] gap-2"
      >
        {colors.map((color, index) => {
          const checked = index === selected;
          const shown = color.name === null ? color.value : `${color.name}, ${color.value}`;
          return (
            <SwatchChip
              // Colours are positional; the same value may repeat.
              key={index}
              value={color.value}
              name={color.name}
              checked={checked}
              role={picker ? "radio" : undefined}
              tabIndex={picker ? (index === Math.max(0, selected) ? 0 : -1) : 0}
              ariaLabel={picker ? shown : `Copy ${shown}`}
              onClick={() => {
                if (picker) {
                  validation.touch();
                  setValue(binding.name, color.value);
                } else {
                  void run([{ kind: "action", type: "copy", text: color.value }]);
                }
              }}
            />
          );
        })}
      </div>
      {invalid}
      <FieldValidationMessage
        id={validation.errorId}
        message={validation.showError ? validation.firstError : null}
      />
    </div>
  );
}

function SwatchChip({
  value,
  name,
  checked,
  role,
  tabIndex,
  ariaLabel,
  onClick,
}: {
  value: string;
  name: string | null;
  checked: boolean;
  role: "radio" | undefined;
  tabIndex: number;
  ariaLabel: string;
  onClick: () => void;
}) {
  const rise = useEntrance<HTMLButtonElement>(RISE);
  return (
    <button
      ref={rise}
      type="button"
      role={role}
      aria-checked={role === undefined ? undefined : checked}
      aria-label={ariaLabel}
      title={role === undefined ? `Copy ${value}` : value}
      tabIndex={tabIndex}
      onClick={onClick}
      {...keepTyping}
      className={cn(
        "group/swatch flex min-w-0 cursor-pointer touch-manipulation items-center gap-2 rounded-lg border bg-background p-1 pr-2 min-h-13 text-left transition-[border-color,box-shadow,background-color] duration-150 motion-reduce:transition-none",
        TILE_FOCUS,
        checked
          ? "border-primary shadow-[0_0_0_1px_var(--primary)]"
          : "border-border hover:border-foreground/25 [@media(hover:hover)]:hover:bg-surface-recessed/50",
      )}
    >
      <span
        aria-hidden
        className="relative flex size-9 shrink-0 items-center justify-center rounded-md ring-1 ring-inset ring-foreground/10"
        style={{ backgroundColor: value }}
      >
        {checked ? (
          <span className="flex size-5 items-center justify-center rounded-full bg-background text-foreground shadow-[0_1px_3px_rgb(0_0_0/0.25)]">
            <CheckMark className="size-3" />
          </span>
        ) : null}
      </span>
      <span className="flex min-w-0 flex-1 flex-col">
        {name === null ? null : (
          <span className="truncate text-[13px] font-medium leading-5 text-foreground" title={name}>
            {name}
          </span>
        )}
        <span
          className={cn(
            "truncate font-mono leading-4",
            name === null ? "text-xs text-foreground" : "text-[11px] text-muted-foreground",
          )}
        >
          {value}
        </span>
      </span>
      {role === undefined ? (
        <Icon
          name="Copy"
          aria-hidden
          className="size-3.5 shrink-0 text-muted-foreground opacity-0 transition-opacity duration-150 group-hover/swatch:opacity-100 group-focus-visible/swatch:opacity-100 motion-reduce:transition-none"
        />
      ) : null}
    </button>
  );
}

// ── FollowUps ────────────────────────────────────────────────────────────────

/**
 * Suggested next questions as quiet rows, and one question: a tap puts the
 * prompt in the user's message (single-select: tap again to take it out,
 * another to switch). Like a ButtonGroup's choices, they fold away once sent
 * (leaving a "sent" line) or once the thread moved on.
 */
export function FollowUps({ props }: { props: Props }) {
  const { staged, sent, target, stage } = useAnswers();
  const question = useContext(NodeKeyContext);
  const { closed, gone, waits } = useClosedChoices(question);
  const prompts = followUpPrompts(props.prompts);
  const answered = sentFor(sent, question, (text) => prompts.includes(text));
  if (gone) return answered === null ? null : <SentLine text={answered.text} />;
  if (prompts.length === 0) return null;
  const picked = staged.get(question)?.selection ?? null;
  return (
    <div data-genui-question={question} className="flex min-w-0 flex-col gap-2">
      <AnswerControls waits={waits} className="flex-1">
        <ul
          aria-label="Suggested follow-ups"
          inert={closed}
          className={cn(
            "m-0 flex min-w-0 flex-1 list-none flex-col p-0 transition-opacity duration-200 ease-out motion-reduce:transition-none",
            closed && "opacity-0",
          )}
        >
          {prompts.map((prompt) => (
            <FollowUpRow
              key={prompt}
              prompt={prompt}
              pressed={picked === prompt}
              effect={sendEffect(target, !closed, picked === prompt)}
              onPick={() =>
                void stage(question, picked === prompt ? null : { text: prompt, selection: prompt })
              }
            />
          ))}
        </ul>
      </AnswerControls>
      {picked !== null && !closed ? <InMessageLine /> : null}
    </div>
  );
}

function FollowUpRow({
  prompt,
  pressed,
  effect,
  onPick,
}: {
  prompt: string;
  pressed: boolean;
  effect: SendEffect;
  onPick: () => void;
}) {
  const rise = useEntrance<HTMLLIElement>(RISE);
  return (
    <li ref={rise} className="min-w-0 border-t border-border/70">
      <ActionHint
        hint={
          actionIntent([{ kind: "action", type: "send", text: prompt }], {
            send: effect,
            shown: prompt,
          }).hint
        }
        align="end"
      >
        <button
          type="button"
          aria-pressed={pressed}
          onClick={onPick}
          {...keepTyping}
          className={cn(
            "group/follow flex min-h-10 w-full min-w-0 cursor-pointer max-md:min-h-11 pointer-coarse:min-h-11 touch-manipulation touch-manipulation items-center gap-3 rounded-sm py-2 text-left text-sm leading-5 transition-colors duration-150 hover:text-foreground focus-visible:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:cursor-default motion-reduce:transition-none",
            pressed ? "font-medium text-foreground" : "text-muted-foreground",
          )}
        >
          <span className="min-w-0 flex-1 truncate" title={prompt}>
            {prompt}
          </span>
          {pressed ? (
            <CheckMark className="size-3.5 shrink-0 text-[var(--color-timeline-accent,var(--primary))]" />
          ) : (
            <Icon
              name="Sent"
              aria-hidden
              className="size-3.5 shrink-0 transition-transform duration-150 group-hover/follow:translate-x-0.5 motion-reduce:transition-none"
            />
          )}
        </button>
      </ActionHint>
    </li>
  );
}

// ── Carousel ─────────────────────────────────────────────────────────────────

/** The track's `gap-3`, which a scroll step adds to a slide's width. */
const SLIDE_GAP_PX = 12;

/** How far the hidden side of the row fades out. */
const EDGE_FADE = "1.75rem";

/**
 * A horizontal scroll-snap row of cards (each Card a tile), the next card
 * peeking. Swipe or trackpad on touch; arrow buttons where a pointer can
 * hover; ←/→, Home and End when the row has focus. Scrolling never renders:
 * only reaching or leaving an end does.
 */
export function Carousel({ props }: { props: Props }) {
  const depth = useContext(CardDepthContext);
  const scroller = useRef<HTMLDivElement>(null);
  const track = useRef<HTMLDivElement>(null);
  const [edges, setEdges] = useState({ start: true, end: true });
  const children = nodes(props.children);
  const empty = children.length === 0;

  useLayoutEffect(() => {
    const element = scroller.current;
    const row = track.current;
    if (element === null || row === null) return;
    let frame = 0;
    const measure = () => {
      frame = 0;
      const max = element.scrollWidth - element.clientWidth;
      const start = element.scrollLeft <= 1;
      const end = element.scrollLeft >= max - 1;
      setEdges((previous) =>
        previous.start === start && previous.end === end ? previous : { start, end },
      );
    };
    const schedule = () => {
      if (frame === 0) frame = requestAnimationFrame(measure);
    };
    measure();
    element.addEventListener("scroll", schedule, { passive: true });
    // The row grows as cards stream in; the pane can resize.
    const observer = new ResizeObserver(schedule);
    observer.observe(element);
    observer.observe(row);
    return () => {
      element.removeEventListener("scroll", schedule);
      observer.disconnect();
      cancelAnimationFrame(frame);
    };
    // Mounts with the first card: an empty carousel renders nothing to observe.
  }, [empty]);

  if (empty) return null;

  /** Scrolls by as many whole slides as fit (at least one); ±Infinity jumps to an end. */
  const page = (direction: number) => {
    const element = scroller.current;
    const slide = track.current?.firstElementChild;
    if (element === null || !(slide instanceof HTMLElement)) return;
    const behavior: ScrollBehavior = reducedMotion() ? "auto" : "smooth";
    if (!Number.isFinite(direction)) {
      element.scrollTo({ left: direction > 0 ? element.scrollWidth : 0, behavior });
      return;
    }
    const step = slide.offsetWidth + SLIDE_GAP_PX;
    const slides = Math.max(1, Math.floor((element.clientWidth + SLIDE_GAP_PX) / step));
    element.scrollBy({ left: direction * slides * step, behavior });
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    // Keys inside a card (a field, a button) stay theirs.
    if (event.target !== event.currentTarget) return;
    const direction =
      event.key === "ArrowRight"
        ? 1
        : event.key === "ArrowLeft"
          ? -1
          : event.key === "End"
            ? Infinity
            : event.key === "Home"
              ? -Infinity
              : 0;
    if (direction === 0) return;
    event.preventDefault();
    page(direction);
  };

  const fade =
    edges.start && edges.end
      ? undefined
      : `linear-gradient(to right, transparent, #000 ${edges.start ? "0px" : EDGE_FADE}, #000 calc(100% - ${edges.end ? "0px" : EDGE_FADE}), transparent)`;
  return (
    <div className="group/carousel relative min-w-0">
      {/* oxlint-disable-next-line jsx-a11y/no-noninteractive-element-interactions -- arrow keys scroll the cards */}
      <section
        ref={scroller}
        aria-roledescription="carousel"
        aria-label="Cards"
        // oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- arrow keys scroll the cards
        tabIndex={0}
        onKeyDown={onKeyDown}
        style={{ maskImage: fade, WebkitMaskImage: fade }}
        className={cn(
          "@container min-w-0 snap-x snap-mandatory overflow-x-auto overflow-y-hidden overscroll-x-contain rounded-lg py-1 [scrollbar-width:none] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring [&::-webkit-scrollbar]:hidden",
        )}
      >
        <div ref={track} className="flex w-max items-stretch gap-3">
          <CardDepthContext value={Math.max(depth, 1)}>
            {children.map((child, index) => (
              <Slide key={child.key} index={index} count={children.length}>
                <RenderNode node={child} />
              </Slide>
            ))}
          </CardDepthContext>
        </div>
      </section>
      <CarouselArrow side="previous" hidden={edges.start} onClick={() => page(-1)} />
      <CarouselArrow side="next" hidden={edges.end} onClick={() => page(1)} />
    </div>
  );
}

function Slide({ index, count, children }: { index: number; count: number; children: ReactNode }) {
  const rise = useEntrance<HTMLDivElement>(RISE);
  return (
    <div
      ref={rise}
      // oxlint-disable-next-line jsx-a11y/prefer-tag-over-role -- a fieldset brings a border, padding and a minimum width of its own
      role="group"
      aria-roledescription="slide"
      aria-label={`${index + 1} of ${count}`}
      className="flex w-[min(17rem,82cqw)] shrink-0 snap-start flex-col [&>section]:flex-1"
    >
      {children}
    </div>
  );
}

/** A round arrow over one end of the row; only where a pointer can hover, and only when that way has more. */
function CarouselArrow({
  side,
  hidden,
  onClick,
}: {
  side: "previous" | "next";
  hidden: boolean;
  onClick: () => void;
}) {
  return (
    <Button
      type="button"
      variant="outline"
      size="icon"
      // The focused row already scrolls with ← and →.
      tabIndex={-1}
      aria-label={side === "previous" ? "Previous cards" : "Next cards"}
      aria-hidden={hidden}
      onClick={onClick}
      className={cn(
        "absolute top-1/2 hidden size-8 -translate-y-1/2 rounded-full bg-background shadow-md transition-opacity duration-150 motion-reduce:transition-none [@media(hover:hover)]:flex",
        side === "previous" ? "left-1" : "right-1",
        hidden
          ? "pointer-events-none opacity-0"
          : "opacity-0 group-focus-within/carousel:opacity-100 group-hover/carousel:opacity-100",
      )}
    >
      <Icon
        name={side === "previous" ? "ChevronLeft" : "ChevronRight"}
        aria-hidden
        className="size-4"
      />
    </Button>
  );
}
