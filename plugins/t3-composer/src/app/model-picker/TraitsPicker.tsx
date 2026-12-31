// Adapted from T3 Code's TraitsPicker.tsx: the effort word that reads on from the
// model name, opening Codex's effort panel. The panel's header holds the speed bolt at the
// left and, on desktop, a reset button at the right; Daybreak is a switch row under the
// slider. The phone sheet has a larger slider. Daybreak has no SDK setter, so the panel
// drives BB's own picker for it.
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@bb-plugins/ui/dropdown-menu";
import { useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { Button } from "@bb-plugins/ui/button";
import { useIsCompactViewport } from "@bb-plugins/ui/hooks/use-compact-viewport";
import { Icon } from "@bb-plugins/ui/icon";
import { Tooltip, TooltipContent, TooltipTrigger } from "@bb-plugins/ui/tooltip";
import { TooltipHint } from "../composer/LongPressHint";
import { cn } from "@bb-plugins/ui/utils";
import { AGENT_SWITCH, AgentSwitchRow } from "./AgentSwitchRow";
import { DRIVING_ATTRIBUTE } from "../bb/model-picker-switch";
import { EffortSlider } from "./EffortSlider";
import { DaybreakGlyph, FastBolt } from "./glyphs";
import { SpeedToggle, speedCycle } from "./SpeedToggle";
import { useAgentSwitch } from "./useAgentSwitch";
import type { Traits } from "../../core/traits";

/** Keys that adjust the slider; Up and Down move between it and the header buttons. */
const SLIDER_KEYS = new Set(["ArrowLeft", "ArrowRight", "Home", "End"]);
const HEADER_ITEMS = '[role="menuitem"]:not([data-disabled])';

/** The pill's glyphs and word. app.css truncates the word once the model name is at its floor. */
function TraitsPillContent(props: {
  speed: { ultra: boolean } | null;
  daybreakOn: boolean;
  word: string | null | undefined;
}) {
  return (
    <>
      {props.speed ? (
        <span data-t3-traits-speed="" className="flex shrink-0">
          <FastBolt ultra={props.speed.ultra} />
        </span>
      ) : null}
      {props.daybreakOn ? (
        <span data-t3-traits-agent-switch="" className="flex shrink-0">
          <DaybreakGlyph className="size-3" />
        </span>
      ) : null}
      {props.word ? (
        <span data-t3-traits-label="" className="min-w-0 truncate">
          {props.word}
        </span>
      ) : null}
    </>
  );
}

// oxlint-disable-next-line complexity/complexity -- one render function for the effort, speed and agent-option panels; splitting it is a large refactor.
export function TraitsPicker(props: {
  effort: Traits["effort"];
  speed: Traits["speed"];
  daybreak: Traits["daybreak"];
  /** BB's own picker, mounted out of sight while the panel is open, to reach Daybreak. */
  bbPicker: ReactNode;
  /** Names this composer and model, for `AgentSwitches`. */
  switchKey: string;
  disabled?: boolean;
  onEffortChange(level: string): void | Promise<unknown>;
  onSpeedChange(tier: string): void;
  /** The composer's message, which a pick outside this panel can raise too. */
  error: string | null;
  /** Reports a failed read or press; null clears it once one succeeds. */
  onError(message: string | null): void;
}) {
  const { effort, speed, daybreak } = props;
  // The same breakpoint at which DropdownMenuContent renders as a bottom sheet.
  const isSheet = useIsCompactViewport();
  const contentRef = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  // The panel's contents, once rendered; a phone's sheet renders them a frame or two late.
  const [panel, setPanel] = useState<HTMLDivElement | null>(null);
  const {
    missing: daybreakMissing,
    on: daybreakValue,
    failed: daybreakFailed,
    retry: retryDaybreak,
    pending: daybreakPending,
    mounted: bbPickerMounted,
    attachHost,
    toggle: toggleDaybreak,
  } = useAgentSwitch(
    daybreak && !daybreak.fixed && props.bbPicker ? daybreak.label : null,
    open && panel !== null,
    props,
  );
  // A fixed value is shown in the panel but, as before, does not mark the pill.
  const agentSwitch = daybreak && !daybreak.fixed && !daybreakMissing ? daybreak : null;
  const switchRow = daybreak && !daybreakMissing ? daybreak : null;
  // A missing switch keeps the pill, so a later open can find it again.
  // A fixed Daybreak alone gives the pill nothing to change.
  if (!effort && !speed && (!daybreak || daybreak.fixed)) return null;

  const effortWord = effort?.currentLabel;
  const activeSpeed = speed ? speedCycle(speed).active : null;
  const daybreakOn = agentSwitch !== null && daybreakValue === true;
  // Without effort levels the pill names what the panel holds instead.
  const fallbackWord = speed ? "Speed" : (daybreak?.label ?? "");
  const triggerName = [
    effortWord ? `Effort: ${effortWord}` : fallbackWord,
    activeSpeed?.label,
    daybreakOn ? agentSwitch?.label : undefined,
  ]
    .filter(Boolean)
    .join(" · ");
  const slider = () => contentRef.current?.querySelector<HTMLElement>('[role="slider"]');
  const headerItems = () => [
    ...(contentRef.current?.querySelectorAll<HTMLElement>(HEADER_ITEMS) ?? []),
  ];
  const defaultEffort = effort?.options.find((option) => option.isDefault);

  const leading = speed ? (
    <SpeedToggle speed={speed} large={isSheet} onChange={props.onSpeedChange} />
  ) : null;
  const agentRow = () => contentRef.current?.querySelector<HTMLElement>(AGENT_SWITCH);

  return (
    <DropdownMenu modal={false} open={open} onOpenChange={setOpen}>
      {/* The menu's trigger is outermost, so its data-state="open" reaches the pill. */}
      <Tooltip>
        <DropdownMenuTrigger asChild>
          <TooltipTrigger asChild>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={props.disabled}
              aria-label={triggerName}
              data-t3-traits-trigger=""
              data-t3-traits-word={effortWord ? "" : undefined}
              className="shrink-0 gap-1 whitespace-nowrap"
            >
              <TraitsPillContent
                speed={activeSpeed}
                daybreakOn={daybreakOn}
                word={effortWord ?? (activeSpeed || daybreakOn ? null : fallbackWord)}
              />
            </Button>
          </TooltipTrigger>
        </DropdownMenuTrigger>
        <TooltipContent side="top">{triggerName}</TooltipContent>
      </Tooltip>
      {/* Out of sight and inert between drives; see bb-picker-driver.ts. */}
      {bbPickerMounted ? (
        <span ref={attachHost} data-t3-bb-picker-host="" aria-hidden inert>
          {props.bbPicker}
        </span>
      ) : null}
      <DropdownMenuContent
        ref={(node) => {
          contentRef.current = node;
          setPanel(node);
        }}
        data-t3-composer-menu=""
        align="start"
        mobileTitle="Effort"
        className={isSheet ? undefined : "max-w-none"}
        // BB's picker takes focus while the panel drives it; the panel stays open.
        onFocusOutside={(event) => {
          if (document.documentElement.hasAttribute(DRIVING_ATTRIBUTE)) event.preventDefault();
        }}
        onInteractOutside={(event) => {
          if (document.documentElement.hasAttribute(DRIVING_ATTRIBUTE)) event.preventDefault();
        }}
        onKeyDown={(event) => {
          if (isSheet) return;
          // Up from the Daybreak switch, below the slider, returns to the slider.
          const target =
            event.target === agentRow() && event.key === "ArrowUp"
              ? slider()
              : panelKeyTarget(event, headerItems(), slider());
          if (!target) return;
          event.preventDefault();
          target.focus();
        }}
      >
        {effort ? (
          <EffortSlider
            options={effort.options}
            current={effort.current}
            large={isSheet}
            focusFromKeyboard={!isSheet}
            onChange={props.onEffortChange}
            leading={leading}
            trailing={
              !isSheet && defaultEffort ? (
                <ResetButton
                  label={`Reset effort to ${defaultEffort.label}`}
                  // Hidden and disabled at the default rather than unmounted, so a hovered or
                  // focused reset never vanishes from under the pointer or the keyboard.
                  hidden={effort.current === defaultEffort.id}
                  onSelect={() => {
                    // Keep focus in the panel once the default applies and the button hides.
                    slider()?.focus();
                    void props.onEffortChange(defaultEffort.id);
                  }}
                />
              ) : null
            }
            {...(isSheet
              ? {}
              : {
                  onArrowUpDown: (key: "ArrowUp" | "ArrowDown") => {
                    const items = headerItems();
                    (key === "ArrowUp" ? items.at(-1) : (agentRow() ?? items[0]))?.focus();
                  },
                })}
          />
        ) : (
          <div className="flex items-center gap-1">{leading}</div>
        )}
        {switchRow ? (
          <AgentSwitchRow
            option={switchRow}
            on={switchRow.fixed ? switchRow.fixed.on : daybreakValue}
            failed={daybreakFailed}
            onRetry={retryDaybreak}
            pending={daybreakPending}
            large={isSheet}
            onToggle={toggleDaybreak}
          />
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/**
 * Where an arrow key in the desktop panel moves focus. After a pointer open the menu itself has
 * focus: Left, Right, Home and End go to the slider, and Up and Down reach the header buttons
 * through Radix. In the header, Left and Right step along it, and Up from its first button or
 * Down from its last returns to the slider.
 */
function panelKeyTarget(
  event: KeyboardEvent<HTMLDivElement>,
  items: HTMLElement[],
  slider: HTMLElement | null | undefined,
) {
  if (event.target === event.currentTarget) {
    return SLIDER_KEYS.has(event.key) || (items.length === 0 && event.key.startsWith("Arrow"))
      ? slider
      : null;
  }
  const at = items.indexOf(event.target as HTMLElement);
  if (at === -1) return null;
  if (event.key === "ArrowRight") return items[at + 1] ?? null;
  if (event.key === "ArrowLeft") return items[at - 1] ?? null;
  if (event.key === "ArrowDown" && at === items.length - 1) return slider;
  if (event.key === "ArrowUp" && at === 0) return slider;
  return null;
}

/** The panel's reset button; a menu item so the menu's arrow keys reach it. */
function ResetButton(props: { label: string; hidden: boolean; onSelect(): void }) {
  return (
    <TooltipHint
      label={props.label}
      header={false}
      disabled={props.hidden}
      actions={[{ key: "reset", label: props.label, icon: "RotateCcw", onSelect: props.onSelect }]}
    >
      <DropdownMenuItem
        aria-label={props.label}
        // Typeahead matches this text; the icon gives the item none of its own.
        textValue={props.label}
        disabled={props.hidden}
        aria-hidden={props.hidden || undefined}
        // The panel stays open, as Codex's does.
        onSelect={(event) => {
          event.preventDefault();
          props.onSelect();
        }}
        className={cn(
          "size-8 justify-center rounded-md p-0 text-muted-foreground pointer-coarse:size-11 data-[highlighted]:text-foreground",
          props.hidden && "invisible",
        )}
      >
        <Icon name="RotateCcw" className="size-4" aria-hidden />
      </DropdownMenuItem>
    </TooltipHint>
  );
}
