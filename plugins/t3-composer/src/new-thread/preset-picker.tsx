import { Button } from "@bb-plugins/ui/button";
import { ResponsiveDrawerShell } from "@bb-plugins/ui/responsive-overlay";
import type { PagePickerProps } from "./page-presets";
import { useId, useImperativeHandle, useCallback, useContext, useMemo, useState } from "react";
import { useSettings, type ComposerSelection } from "@get-bb/plugin-sdk/app";
import { ToggleGroup, ToggleGroupItem } from "@bb-plugins/ui/toggle-group";
import { Icon } from "@bb-plugins/ui/icon";
import { refusedSettingMessage } from "../composer-settings/apply-selection";
import { applyPick, type PopupPicks } from "./saved-picks";
import { PopupComposer } from "./overlay";
import { useCurrentPlaces } from "../machine-picker/machine-data";
import {
  presetSetting,
  readPresets,
  destinationError,
  presetSelection,
  type Preset,
} from "./presets";

type ActivePreset = { id: string; selection: ComposerSelection };
export function usePresetPicker(
  disabled: boolean,
  picks: PopupPicks | null,
  closeSheet?: () => void,
) {
  const { projects, hosts } = useCurrentPlaces();
  const { values, isLoading } = useSettings();
  const raw = values?.[presetSetting];
  const items = useMemo(() => readPresets(raw), [raw]);
  const [active, setActive] = useState<ActivePreset | null>(null);
  const track = useCallback((selection: ComposerSelection) => {
    setActive((prev) => {
      if (!prev) return null;
      // BB can briefly omit the environment while resolving the new project.
      // Validate the applied destination in choose, then compare concrete updates.
      if (
        refusedSettingMessage(prev.selection, selection) ||
        (selection.environment && destinationError(prev.selection, selection))
      )
        return null;
      return prev;
    });
  }, []);
  const selected = active?.id ?? "";
  const composer = useContext(PopupComposer);

  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  async function choose(item: Preset) {
    const handle = composer?.current;
    if (!handle || !projects || !hosts || pending || disabled) return;
    const current = handle.selection ?? {};
    const selection = presetSelection(item, current, { projects, hosts });
    if (!Object.keys(selection).length) return;
    setError(null);
    setPending(true);
    try {
      const { applied, error: refusal } = await applyPick(handle, picks, current, selection);
      if (composer?.current !== handle) return;
      const failure = refusal ?? (applied && destinationError(selection, applied));
      if (failure) {
        setActive(null);
        setError(failure);
      } else if (applied) {
        closeSheet?.();
        setActive({ id: item.id, selection: applied });
      }
    } finally {
      setPending(false);
    }
  }
  const alert = error && (
    <span
      role="alert"
      title={error}
      className="block min-w-0 truncate px-2 text-xs text-destructive"
    >
      {error}
    </span>
  );
  const group = (sheet: boolean) => (
    <ToggleGroup
      type="single"
      aria-label="Thread preset"
      spacing={1}
      orientation={sheet ? "vertical" : "horizontal"}
      className={sheet ? "w-full min-w-0" : "min-w-0"}
      value={selected}
      onValueChange={(id) => {
        const item = items.find((i) => i.id === (id || selected));
        if (item) void choose(item);
      }}
    >
      {items.map((item) => (
        <ToggleGroupItem
          key={item.id}
          value={item.id}
          disabled={disabled || isLoading || !projects || !hosts}
          aria-disabled={pending}
          title={item.label}
          className={
            sheet
              ? "h-11 w-full min-w-0 justify-start gap-2 px-3"
              : "h-6 min-w-0 shrink rounded-full px-2 text-xs data-[state=on]:border-ring [&:hover]:bg-state-hover [&:hover]:text-foreground pointer-coarse:h-11 pointer-coarse:min-w-11"
          }
        >
          <Icon name={item.icon} className="size-3.5" />
          <span className="truncate">{item.label}</span>
          {sheet && selected === item.id && <Icon name="Check" className="ml-auto size-4" />}
        </ToggleGroupItem>
      ))}
    </ToggleGroup>
  );
  return {
    track,
    picker: (
      <>
        {group(false)}
        {!closeSheet && alert}
      </>
    ),
    drawer: closeSheet && group(true),
    error,
    alert,
    dismissError: () => setError(null),
    activeItem: items.find((item) => item.id === selected),
  };
}

export function PagePicker({ compact, disabled, events, trigger, open, setOpen }: PagePickerProps) {
  const title = useId();
  const { track, picker, drawer, activeItem, error, alert, dismissError } = usePresetPicker(
    disabled,
    null,
    () => setOpen(false),
  );
  useImperativeHandle(events, () => ({ track }), [track]);

  // Keep one accessible result even if the sheet was dismissed or the phone rotated.
  return (
    <>
      {compact && !error && (
        <div
          aria-hidden={open || undefined}
          inert={open}
          className="min-w-0 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden [&_[data-slot=toggle-group]]:w-max [&_button]:h-11 [&_button]:min-w-11 [&_button]:max-w-[60vw] [&_button]:shrink-0"
        >
          {picker}
        </div>
      )}
      {compact && trigger(open, () => setOpen(true), activeItem)}
      {!open && error && (
        <>
          <p
            role="alert"
            title={error}
            className="min-w-0 line-clamp-2 text-xs leading-5 text-destructive"
          >
            {error}
          </p>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="size-11 shrink-0"
            aria-label="Dismiss preset error"
            onClick={dismissError}
          >
            <Icon name="X" className="size-4" />
          </Button>
        </>
      )}
      {compact && (
        <ResponsiveDrawerShell open={open} onOpenChange={setOpen} labelledBy={title}>
          <div className="min-w-0 px-3 pb-3">
            <h2 id={title} className="truncate px-3 py-2 text-sm font-medium">
              Thread preset
            </h2>
            {drawer}
            {open && alert}
          </div>
        </ResponsiveDrawerShell>
      )}
    </>
  );
}
