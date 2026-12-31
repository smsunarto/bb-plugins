// Adapted from T3 Code's ProviderModelPicker.tsx. On a phone the picker opens as a bottom sheet,
// like the effort panel, without the search box, whose keyboard would cover the list.
import { useEffect, useEffectEvent, useState } from "react";
import { experimental_ProviderIcon as ProviderIcon } from "@get-bb/plugin-sdk/app";
import { useIsCompactViewport } from "@bb-plugins/ui/hooks/use-compact-viewport";
import { useCloseWhenAnchorDetaches } from "@bb-plugins/ui/overlay-anchor";
import { Popover, PopoverContent, PopoverTrigger } from "@bb-plugins/ui/popover";
import { MobileTrigger, ResponsiveDrawerShell } from "@bb-plugins/ui/responsive-overlay";
import { Skeleton } from "@bb-plugins/ui/skeleton";
import { Tooltip, TooltipContent, TooltipTrigger } from "@bb-plugins/ui/tooltip";
import { cn } from "@bb-plugins/ui/utils";
import { findCatalogModel } from "../../core/catalog";
import type { ModelPickerFanoutProps } from "../../core/fanout";
import { modelLabel } from "../../core/model-label";
import { ChunkFailure } from "../composer/ChunkFailure";
import { loadModelPicker } from "../composer/chunks";
import { TooltipHint } from "../composer/LongPressHint";
import { useChunk } from "../composer/useChunk";
import { shared } from "../window";
import type { ModelCatalog } from "./catalog";
import { PICKER_SIZE } from "./picker-size";

/** Holds the picker's place while its contents load, or says that they could not. */
function Placeholder({ sheet, onRetry }: { sheet: boolean; onRetry: (() => void) | null }) {
  const size = sheet ? PICKER_SIZE.sheet : cn("h-[344px]", PICKER_SIZE.popover);
  if (onRetry)
    return (
      <div className={size}>
        <ChunkFailure message="Could not show the models" onRetry={onRetry} className="p-3" />
      </div>
    );
  return (
    <div aria-hidden className={cn("flex flex-col gap-1 p-2", size)}>
      {Array.from({ length: 8 }, (_, index) => (
        <div key={index} className="flex h-8 shrink-0 items-center px-2">
          <Skeleton className="h-3 w-2/5" />
        </div>
      ))}
    </div>
  );
}

export function ModelPicker(props: {
  catalog: ModelCatalog;
  providerId: string | undefined;
  model: string | undefined;
  disabled?: boolean;
  fanout?: ModelPickerFanoutProps;
  onSelect(providerId: string, model: string): void;
}) {
  const { catalog } = props;
  // The same breakpoint at which the effort panel renders as a bottom sheet.
  const isSheet = useIsCompactViewport();
  const [open, setOpen] = useState(false);
  // The sheet keeps its contents mounted after it first opens; a new key per opening starts
  // each one on the current provider's tab, as the popover does.
  const [openings, setOpenings] = useState(0);
  const { chunk, isFailed, retry } = useChunk(loadModelPicker, open);
  const [isLate, setIsLate] = useState(false);
  const setOpenUnlessDisabled = (next: boolean) => {
    const opening = next && !props.disabled;
    if (opening && !open) {
      setOpenings((count) => count + 1);
      setIsLate(chunk === null);
    }
    setOpen(opening);
  };
  // Close when BB hides the composer, as it does while the agent waits on a question.
  const triggerRef = useCloseWhenAnchorDetaches<HTMLButtonElement>(null, open, setOpen);
  // Named from the directory too: a provider disabled in Settings keeps the thread's trigger.
  const activeProvider = catalog.describe(props.providerId);
  const activeModel = props.providerId
    ? findCatalogModel(catalog.catalogFor(props.providerId).models, props.model)
    : undefined;
  // A disabled provider lists no models, so its last listed name, or else the model's id.
  const baseTriggerLabel = modelLabel(
    props.providerId,
    activeModel?.displayName ??
      (props.model
        ? ((props.providerId && shared.catalog.listedName(props.providerId, props.model)) ??
          props.model)
        : "Choose model"),
  );
  const fanoutCount = props.fanout?.targets.length ?? 0;
  const triggerLabel =
    fanoutCount >= 2 ? `${baseTriggerLabel} +${fanoutCount - 1}` : baseTriggerLabel;
  // Load while open, and again once a late routing or provider list arrives.
  const loadAll = useEffectEvent(() => catalog.loadAll());
  useEffect(() => {
    if (open) loadAll();
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- revision reloads once a late list arrives.
  }, [open, catalog.revision]);

  const trigger = (
    <button
      ref={triggerRef}
      type="button"
      disabled={props.disabled}
      aria-label={triggerLabel}
      data-t3-model-picker-trigger=""
      className="min-w-0 max-w-48 shrink justify-between whitespace-nowrap sm:max-w-56"
    >
      <span className="flex min-w-0 flex-1 items-center gap-1">
        {activeProvider ? (
          <ProviderIcon
            providerKind="agent"
            provider={activeProvider}
            className="size-4 shrink-0"
            aria-hidden
          />
        ) : null}
        <span className="min-w-0 flex-1 truncate" data-t3-model-picker-label="">
          {triggerLabel}
        </span>
      </span>
    </button>
  );
  const content = chunk ? (
    <chunk.ModelPickerContent
      key={isSheet ? openings : undefined}
      takesFocus={isLate && !isSheet}
      catalog={catalog}
      providerId={props.providerId}
      model={activeModel?.model ?? props.model}
      sheet={isSheet}
      fanout={props.fanout}
      onSelect={(providerId, model) => {
        props.onSelect(providerId, model);
        setOpen(false);
      }}
    />
  ) : (
    <Placeholder sheet={isSheet} onRetry={isFailed ? retry : null} />
  );

  if (isSheet) {
    return (
      <>
        <TooltipHint label={triggerLabel} header={{ title: "Model", description: triggerLabel }}>
          <MobileTrigger asChild open={open} onOpenChange={setOpenUnlessDisabled} haspopup="dialog">
            {trigger}
          </MobileTrigger>
        </TooltipHint>
        <ResponsiveDrawerShell open={open} onOpenChange={setOpen} srLabel="Model">
          {content}
        </ResponsiveDrawerShell>
      </>
    );
  }

  return (
    <Popover open={open} onOpenChange={setOpenUnlessDisabled}>
      <Tooltip>
        <TooltipTrigger asChild>
          <PopoverTrigger asChild>{trigger}</PopoverTrigger>
        </TooltipTrigger>
        <TooltipContent side="top">{triggerLabel}</TooltipContent>
      </Tooltip>
      <PopoverContent
        data-t3-model-picker-popover=""
        aria-label="Model"
        align="start"
        sideOffset={6}
        collisionPadding={8}
        className="flex w-auto max-w-[calc(100vw-1rem)]"
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          (event.currentTarget as HTMLElement | null)
            ?.querySelector<HTMLInputElement>("[data-t3-model-search]")
            ?.focus({ preventScroll: true });
        }}
      >
        {content}
      </PopoverContent>
    </Popover>
  );
}
