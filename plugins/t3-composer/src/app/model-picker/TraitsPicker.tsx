// Adapted from T3 Code's TraitsPicker.tsx: the effort word that reads on from the model name,
// opening the effort panel. Daybreak has no SDK setter, so the panel drives BB's own picker for it.
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from "@bb-plugins/ui/dropdown-menu";
import { useRef, useState, type ReactNode } from "react";
import { Button } from "@bb-plugins/ui/button";
import { useIsCompactViewport } from "@bb-plugins/ui/hooks/use-compact-viewport";
import { Skeleton } from "@bb-plugins/ui/skeleton";
import { Tooltip, TooltipContent, TooltipTrigger } from "@bb-plugins/ui/tooltip";
import { cn } from "@bb-plugins/ui/utils";
import { DRIVING_ATTRIBUTE } from "../bb/model-picker-switch";
import { ChunkFailure } from "../composer/ChunkFailure";
import { loadTraitsPanel } from "../composer/chunks";
import { useChunk } from "../composer/useChunk";
import { DaybreakGlyph, FastBolt } from "./glyphs";
import { useAgentSwitch } from "./useAgentSwitch";
import { speedCycle, type Traits } from "../../core/traits";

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

/** Holds the panel's place while its contents load, or says that they could not. */
function Placeholder({ sheet, onRetry }: { sheet: boolean; onRetry: (() => void) | null }) {
  if (onRetry)
    return <ChunkFailure message="Could not show the effort" onRetry={onRetry} className="w-64" />;
  return (
    <div
      aria-hidden
      className={
        sheet ? "flex flex-col gap-4 px-2 pb-3 pt-2" : "flex w-64 flex-col gap-3 px-2 pb-2 pt-1"
      }
    >
      <div className={cn("flex items-center justify-center", sheet ? "h-11" : "h-8")}>
        <Skeleton className="h-4 w-20" />
      </div>
      <Skeleton className={cn("w-full rounded-full", sheet ? "h-15.5" : "h-8")} />
    </div>
  );
}

const isDriving = () => document.documentElement.hasAttribute(DRIVING_ATTRIBUTE);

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
  const { chunk, isFailed, retry } = useChunk(loadTraitsPanel, open);
  const { missing, mounted, attachHost, ...agent } = useAgentSwitch(
    daybreak && !daybreak.fixed && props.bbPicker ? daybreak.label : null,
    open && panel !== null,
    props,
  );
  // A missing switch keeps the pill, so a later open can find it again.
  // A fixed Daybreak alone gives the pill nothing to change.
  if (!effort && !speed && (!daybreak || daybreak.fixed)) return null;

  const effortWord = effort?.currentLabel;
  const activeSpeed = speed ? speedCycle(speed).active : null;
  // A fixed value is shown in the panel but, as before, does not mark the pill.
  const activeSwitch = daybreak && !daybreak.fixed && !missing && agent.on ? daybreak : null;
  // Without effort levels the pill names what the panel holds instead.
  const fallbackWord = speed ? "Speed" : (daybreak?.label ?? "");
  const triggerName = [
    effortWord ? `Effort: ${effortWord}` : fallbackWord,
    activeSpeed?.label,
    activeSwitch?.label,
  ]
    .filter(Boolean)
    .join(" · ");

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
                daybreakOn={activeSwitch !== null}
                word={effortWord ?? (activeSpeed || activeSwitch ? null : fallbackWord)}
              />
            </Button>
          </TooltipTrigger>
        </DropdownMenuTrigger>
        <TooltipContent side="top">{triggerName}</TooltipContent>
      </Tooltip>
      {/* Out of sight and inert between drives; see model-picker-driver.ts. */}
      {mounted ? (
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
          if (isDriving()) event.preventDefault();
        }}
        onInteractOutside={(event) => {
          if (isDriving()) event.preventDefault();
        }}
        onKeyDown={(event) => {
          if (!isSheet) chunk?.movePanelFocus(event);
        }}
      >
        {chunk ? (
          <chunk.TraitsPanel
            effort={effort}
            speed={speed}
            agentSwitch={daybreak && !missing ? { ...agent, option: daybreak } : null}
            sheet={isSheet}
            panelRef={contentRef}
            onEffortChange={props.onEffortChange}
            onSpeedChange={props.onSpeedChange}
          />
        ) : (
          <Placeholder sheet={isSheet} onRetry={isFailed ? retry : null} />
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
