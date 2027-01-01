// Adapted from T3 Code's TraitsPicker.tsx: Codex's effort panel. Its header holds the speed bolt
// at the left and, on desktop, a reset button at the right; an agent option such as Daybreak is a
// switch row under the slider. The phone sheet has a larger slider.
import type { KeyboardEvent, RefObject } from "react";
import { DropdownMenuItem } from "@bb-plugins/ui/dropdown-menu";
import { Icon } from "@bb-plugins/ui/icon";
import { cn } from "@bb-plugins/ui/utils";
import type { AgentSwitchTrait, Traits } from "../../core/traits";
import { TooltipHint } from "../composer/LongPressHint";
import { AGENT_SWITCH, AgentSwitchRow } from "./AgentSwitchRow";
import { EffortSlider } from "./EffortSlider";
import { SpeedToggle } from "./SpeedToggle";

/** Keys that adjust the slider; Up and Down move between it and the header buttons. */
const SLIDER_KEYS = new Set(["ArrowLeft", "ArrowRight", "Home", "End"]);
const HEADER_ITEMS = '[role="menuitem"]:not([data-disabled])';

type Panel = HTMLElement | null;
const sliderIn = (panel: Panel) => panel?.querySelector<HTMLElement>('[role="slider"]');
const switchIn = (panel: Panel) => panel?.querySelector<HTMLElement>(AGENT_SWITCH);
const headerItemsIn = (panel: Panel) => [
  ...(panel?.querySelectorAll<HTMLElement>(HEADER_ITEMS) ?? []),
];

export function TraitsPanel({
  effort,
  speed,
  agentSwitch,
  sheet,
  panelRef,
  onEffortChange,
  onSpeedChange,
}: {
  effort: Traits["effort"];
  speed: Traits["speed"];
  agentSwitch: {
    option: AgentSwitchTrait;
    on: boolean | null;
    failed: boolean;
    pending: boolean;
    retry: () => void;
    toggle: () => void;
  } | null;
  sheet: boolean;
  /** The menu this is the contents of. */
  panelRef: RefObject<HTMLElement | null>;
  onEffortChange(level: string): void | Promise<unknown>;
  onSpeedChange(tier: string): void;
}) {
  const defaultEffort = effort?.options.find((option) => option.isDefault);
  const leading = speed ? (
    <SpeedToggle speed={speed} large={sheet} onChange={onSpeedChange} />
  ) : null;
  return (
    <>
      {effort ? (
        <EffortSlider
          options={effort.options}
          current={effort.current}
          large={sheet}
          focusFromKeyboard={!sheet}
          onChange={onEffortChange}
          leading={leading}
          trailing={
            !sheet && defaultEffort ? (
              <ResetButton
                label={`Reset effort to ${defaultEffort.label}`}
                // Hidden and disabled at the default rather than unmounted, so a hovered or
                // focused reset never vanishes from under the pointer or the keyboard.
                hidden={effort.current === defaultEffort.id}
                onSelect={() => {
                  // Keep focus in the panel once the default applies and the button hides.
                  sliderIn(panelRef.current)?.focus();
                  void onEffortChange(defaultEffort.id);
                }}
              />
            ) : null
          }
          onArrowUpDown={
            sheet
              ? undefined
              : (key) => {
                  const items = headerItemsIn(panelRef.current);
                  const target =
                    key === "ArrowUp" ? items.at(-1) : (switchIn(panelRef.current) ?? items[0]);
                  target?.focus();
                }
          }
        />
      ) : (
        <div className="flex items-center gap-1">{leading}</div>
      )}
      {agentSwitch ? (
        <AgentSwitchRow
          option={agentSwitch.option}
          on={agentSwitch.option.fixed ? agentSwitch.option.fixed.on : agentSwitch.on}
          failed={agentSwitch.failed}
          onRetry={agentSwitch.retry}
          pending={agentSwitch.pending}
          large={sheet}
          onToggle={agentSwitch.toggle}
        />
      ) : null}
    </>
  );
}

/** Moves focus for an arrow key in the desktop panel. */
export function movePanelFocus(event: KeyboardEvent<HTMLElement>): void {
  const panel = event.currentTarget;
  // Up from the agent switch, below the slider, returns to the slider.
  const target =
    event.target === switchIn(panel) && event.key === "ArrowUp"
      ? sliderIn(panel)
      : panelKeyTarget(event, headerItemsIn(panel), sliderIn(panel));
  if (!target) return;
  event.preventDefault();
  target.focus();
}

/**
 * Where an arrow key in the desktop panel moves focus. After a pointer open the menu itself has
 * focus: Left, Right, Home and End go to the slider, and Up and Down reach the header buttons
 * through Radix. In the header, Left and Right step along it, and Up from its first button or
 * Down from its last returns to the slider.
 */
function panelKeyTarget(
  event: KeyboardEvent<HTMLElement>,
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
