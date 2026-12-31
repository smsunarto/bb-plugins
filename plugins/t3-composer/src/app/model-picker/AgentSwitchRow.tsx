// Codex's Daybreak, under the effort slider: a labelled switch that turns the agent option
// on or off. BB's own picker holds the value; see model-picker-driver.ts.
import { useId } from "react";
import { Button } from "@bb-plugins/ui/button";
import { Skeleton } from "@bb-plugins/ui/skeleton";
import { Switch } from "@bb-plugins/ui/switch";
import { cn } from "@bb-plugins/ui/utils";
import { LongPressHint } from "../composer/LongPressHint";
import { DaybreakGlyph } from "./glyphs";
import type { AgentSwitchTrait } from "../../core/traits";

/** The row's switch, for the panel's arrow keys; a disabled one cannot take focus, so they pass it by. */
export const AGENT_SWITCH = '[role="switch"][data-t3-agent-switch]:not(:disabled)';

interface AgentSwitchRowProps {
  option: AgentSwitchTrait;
  /** Null until BB's picker has been read. */
  on: boolean | null;
  /** Whether that read failed. */
  failed: boolean;
  pending: boolean;
  large: boolean;
  onToggle(): void;
  onRetry(): void;
}

/**
 * Whether a press can flip the switch, and why not. Unknown, a press could not say which
 * way it goes. In flight it stays enabled, so focus can return to it, and the panel ignores
 * a second press until the first lands.
 */
function switchState(option: AgentSwitchTrait, on: boolean | null) {
  if (option.fixed !== undefined) return { disabled: true, note: "Set by this model" };
  if (on === null) return { disabled: true, note: null };
  return { disabled: false, note: null };
}

/** Stands in for the switch until its value has been read. */
function Unknown(props: Pick<AgentSwitchRowProps, "failed" | "large" | "onRetry">) {
  if (!props.failed)
    return <Skeleton aria-hidden className={props.large ? "h-5 w-9" : "h-4 w-7"} />;
  return (
    <>
      <span className="shrink-0 text-xs text-muted-foreground">Couldn’t check</span>
      <Button
        type="button"
        variant="link"
        size="sm"
        className="h-auto p-0 max-md:size-11 pointer-coarse:size-11"
        onClick={props.onRetry}
      >
        Retry
      </Button>
    </>
  );
}

export function AgentSwitchRow(props: AgentSwitchRowProps) {
  const { option, on, failed, pending, large, onToggle } = props;
  const id = useId();
  const { disabled, note } = switchState(option, on);
  return (
    // The description is the row's title, which a touch screen never shows.
    <LongPressHint
      label={option.label}
      disabled={option.description === undefined}
      header={{ title: option.label, description: option.description }}
      actions={[
        {
          key: "toggle",
          label: on === null ? option.label : `${on ? "Turn off" : "Turn on"} ${option.label}`,
          disabled: disabled || pending,
          reason: note ?? undefined,
          onSelect: onToggle,
        },
      ]}
    >
      {/* The whole row is the switch's label, so a tap anywhere on it toggles. */}
      <label
        htmlFor={id}
        data-t3-agent-switch-row=""
        title={option.description}
        className={cn(
          "flex w-full min-w-0 items-center gap-3 rounded-lg",
          large ? "min-h-12 px-3" : "min-h-8 px-2",
          disabled || pending ? "cursor-default" : "cursor-pointer",
        )}
      >
        <DaybreakGlyph
          className={cn("shrink-0 text-muted-foreground", large ? "size-5" : "size-4")}
        />
        <span
          className={cn("min-w-0 flex-1 truncate text-foreground", large ? "text-base" : "text-sm")}
        >
          {option.label}
        </span>
        {/* One line either way, so the panel keeps its height once the value is read. */}
        {note ? (
          <span className={cn("shrink-0 text-muted-foreground", large ? "text-sm" : "text-xs")}>
            {note}
          </span>
        ) : null}
        {on === null ? (
          <Unknown failed={failed} large={large} onRetry={props.onRetry} />
        ) : (
          <Switch
            id={id}
            data-t3-agent-switch={option.id}
            size={large ? "default" : "sm"}
            checked={on}
            disabled={disabled}
            aria-busy={pending || undefined}
            onCheckedChange={() => onToggle()}
          />
        )}
      </label>
    </LongPressHint>
  );
}
