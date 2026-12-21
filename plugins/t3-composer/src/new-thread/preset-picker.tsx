import { Button } from "@bb-plugins/ui/button";
import { ResponsiveDrawerShell } from "@bb-plugins/ui/responsive-overlay";
import type { PagePickerProps } from "./page-presets";
import {
  useId,
  useImperativeHandle,
  useCallback,
  useContext,
  useMemo,
  useRef,
  useState,
} from "react";
import { useSettings, type ComposerSelection } from "@get-bb/plugin-sdk/app";
import { ToggleGroup, ToggleGroupItem } from "@bb-plugins/ui/toggle-group";
import { Icon } from "@bb-plugins/ui/icon";
import { refusedSettingMessage, applySelection } from "../composer-settings/apply-selection";
import { requestEffort, type EffortRequest } from "./effort";
import { PopupComposer } from "./overlay";
import { useCurrentPlaces } from "../machine-picker/machine-data";
import {
  presetSetting,
  readPresets,
  destinationError,
  presetSelection,
  type Preset,
} from "./presets";

type ActivePreset = {
  id: string;
  selection: ComposerSelection;
  pending?: ComposerSelection | null;
};
export function usePresetPicker(
  disabled: boolean,
  request: EffortRequest,
  closeSheet?: () => void,
) {
  const { projects, hosts } = useCurrentPlaces();
  const { values, isLoading } = useSettings();
  const raw = values?.[presetSetting];
  const items = useMemo(() => readPresets(raw), [raw]);
  const [active, setActive] = useState<ActivePreset | null>(null);
  // Match only the automatic change for the request pending at click time.
  const restored = useRef<{ target: ComposerSelection; level: string } | null>(null);
  const onRestore = useCallback((target: ComposerSelection, level: string) => {
    const marker = { target, level };
    restored.current = marker;
    return () => {
      if (restored.current === marker) restored.current = null;
    };
  }, []);
  const track = useCallback((selection: ComposerSelection) => {
    const restore = restored.current;
    setActive((prev) => {
      if (!prev) return null;
      const match =
        restore && prev.pending === restore.target && selection.reasoningLevel === restore.level;
      const expected = match
        ? { ...prev.selection, reasoningLevel: restore.level }
        : prev.selection;
      // BB can briefly omit the environment while resolving the new project.
      // Validate the applied destination in choose, then compare concrete updates.
      if (
        refusedSettingMessage(expected, selection) ||
        (selection.environment && destinationError(expected, selection))
      )
        return null;
      return match ? { id: prev.id, selection: expected } : prev;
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
    // A destination-only preset inherits the provisional effort. Don't send
    // it back to bb or cancel the saved choice while the model resolves.
    if (
      item.reasoningLevel ||
      selection.providerId !== current.providerId ||
      selection.model !== current.model
    ) {
      requestEffort(request, selection);
    } else if (request.current) {
      delete selection.reasoningLevel;
    }
    const pendingEffort = request.current;
    setError(null);
    setPending(true);
    try {
      const { applied, error: refusal } = await applySelection(handle, selection);
      if (composer?.current !== handle) return;
      const failure = refusal ?? (applied && destinationError(selection, applied));
      if (failure) {
        setActive(null);
        setError(failure);
      } else if (applied) {
        closeSheet?.();
        setActive({ id: item.id, selection: applied, pending: pendingEffort });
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
    onRestore,
    error,
    alert,
    dismissError: () => setError(null),
    activeItem: items.find((item) => item.id === selected),
  };
}

export function PagePicker({
  compact,
  disabled,
  request,
  events,
  trigger,
  open,
  setOpen,
}: PagePickerProps) {
  const title = useId();
  const { track, picker, drawer, onRestore, activeItem, error, alert, dismissError } =
    usePresetPicker(disabled, request, () => setOpen(false));
  useImperativeHandle(events, () => ({ track, onRestore }), [track, onRestore]);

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
