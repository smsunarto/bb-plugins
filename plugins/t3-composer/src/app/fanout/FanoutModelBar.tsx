import { useCallback, useContext } from "react";
import type { ExperimentalComposerInput } from "@get-bb/plugin-sdk/app";
import { Button } from "@bb-plugins/ui/button";
import { Icon } from "@bb-plugins/ui/icon";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@bb-plugins/ui/tooltip";
import { useComposerHandle } from "../composer/composer-handle";
import { applyPick, PopupPicksContext } from "../bb/saved-picks";
import {
  clearFanoutTargets,
  removeFanoutTarget,
  useFanoutScopeKey,
  useFanoutTargets,
} from "./store";

function formatEffortSuffix(reasoningLevel: string): string | null {
  const trimmed = reasoningLevel.trim();
  if (!trimmed || trimmed === "default") return null;
  return trimmed.charAt(0).toUpperCase() + trimmed.slice(1);
}

/**
 * Renders compact removable model pills inside the new-thread composer whenever
 * 2 or more models are selected for parallel multi-model fan-out.
 */
export function FanoutModelBar({ surface }: { surface: ExperimentalComposerInput["surface"] }) {
  const composer = useComposerHandle();
  const scopeKey = useFanoutScopeKey(composer.key);
  const targets = useFanoutTargets(scopeKey);
  const popup = useContext(PopupPicksContext);

  const handleRemove = useCallback(
    (providerId: string, model: string) => {
      const { collapsedTo } = removeFanoutTarget(scopeKey, providerId, model);
      if (collapsedTo) {
        void applyPick(composer, popup, composer.selection, {
          providerId: collapsedTo.providerId,
          model: collapsedTo.model,
          reasoningLevel: collapsedTo.reasoningLevel,
        });
      }
    },
    [composer, popup, scopeKey],
  );

  const handleClear = useCallback(() => {
    clearFanoutTargets(scopeKey);
  }, [scopeKey]);

  if (surface !== "new-thread" || targets.length < 2) return null;

  return (
    <TooltipProvider delayDuration={300}>
      <div
        data-t3-fanout-bar=""
        aria-label="Selected fan-out models"
        className="flex min-w-0 flex-wrap items-center gap-1.5 px-3 pb-1 pt-1"
      >
        <Tooltip>
          <TooltipTrigger asChild>
            <span
              data-t3-fanout-summary=""
              className="inline-flex h-6 max-w-full shrink-0 items-center gap-1 text-xs text-muted-foreground"
            >
              <Icon name="GitBranch" aria-hidden className="size-3 shrink-0" />
              <span className="truncate">Fan-out ({targets.length})</span>
            </span>
          </TooltipTrigger>
          <TooltipContent side="top">
            Starts {targets.length} parallel threads (isolated git worktrees for Git projects).
          </TooltipContent>
        </Tooltip>

        {targets.map((target) => {
          const effort = formatEffortSuffix(target.reasoningLevel);
          const pillText = effort ? `${target.label} · ${effort}` : target.label;
          return (
            <span
              key={`${target.providerId}:${target.model}`}
              data-t3-fanout-pill={`${target.providerId}:${target.model}`}
              title={`${pillText} (${target.providerId})`}
              className="inline-flex min-w-0 max-w-48 items-center gap-1 rounded-md border border-border bg-secondary pl-2 pr-0.5 text-xs text-secondary-foreground"
            >
              <span className="min-w-0 truncate leading-6">{pillText}</span>
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                aria-label={`Remove ${target.label}`}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => handleRemove(target.providerId, target.model)}
                className="size-5 shrink-0 text-muted-foreground hover:text-foreground max-md:size-11 pointer-coarse:size-11"
              >
                <Icon name="X" className="size-3" />
              </Button>
            </span>
          );
        })}

        <Button
          type="button"
          variant="ghost"
          size="sm"
          data-t3-fanout-bar-clear=""
          onMouseDown={(event) => event.preventDefault()}
          onClick={handleClear}
          className="h-6 shrink-0 px-1.5 text-xs text-muted-foreground hover:text-foreground max-md:min-h-11 max-md:min-w-11 pointer-coarse:min-h-11 pointer-coarse:min-w-11"
        >
          Clear
        </Button>
      </div>
    </TooltipProvider>
  );
}
