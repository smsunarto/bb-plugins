import { useCallback, useContext, useMemo, useState } from "react";
import { useSettings, type ComposerSelection } from "@get-bb/plugin-sdk/app";
import { ToggleGroup, ToggleGroupItem } from "@bb-plugins/ui/toggle-group";
import { Icon } from "@bb-plugins/ui/icon";
import { refusedSettingMessage, applySelection } from "../composer-settings/apply-selection";
import { PopupComposer } from "./overlay";
import { useCurrentPlaces } from "../machine-picker/machine-data";
import {
  presetSetting,
  remembered,
  readPresets,
  destinationError,
  presetSelection,
  remember,
  type Preset,
} from "./presets";

type ActivePreset = { id: string; selection: ComposerSelection };
export function usePresets(fallback: ComposerSelection, skip: boolean, disabled: boolean) {
  const places = useCurrentPlaces();
  const raw = useSettings().values?.[presetSetting];
  const items = useMemo(() => readPresets(raw), [raw]);
  // Freeze all defaults together. BB re-seeds every picker if any default changes.
  const [{ seed, initial }] = useState(() => {
    const last = !skip && remembered(items);
    if (last) {
      const selection = presetSelection(last, fallback, places);
      if (Object.keys(selection).length)
        return { seed: { ...fallback, ...selection }, initial: { id: last.id, selection } };
    }
    return { seed: fallback, initial: null };
  });
  const [active, setActive] = useState<ActivePreset | null>(initial);
  const track = useCallback(
    (selection: ComposerSelection) =>
      setActive((prev) => {
        if (!prev || prev.selection === selection) return prev;
        // BB publishes execution choices before the environment is available.
        const next = { ...prev.selection, ...selection };
        if (refusedSettingMessage(prev.selection, next) || destinationError(prev.selection, next))
          return null;
        return { id: prev.id, selection: next };
      }),
    [],
  );
  const selected = active?.id ?? "";
  const composer = useContext(PopupComposer);
  const { projects, hosts } = places;
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  async function choose(item: Preset) {
    const handle = composer?.current;
    if (!handle || !projects || !hosts || pending || disabled) return;
    const selection = presetSelection(item, handle.selection ?? {}, places);
    if (!Object.keys(selection).length) return;
    setError(null);
    setPending(true);
    const { applied, error: refusal } = await applySelection(handle, selection);
    if (composer?.current !== handle) return;
    const failure = refusal ?? (applied && destinationError(selection, applied));
    if (failure) {
      setActive(null);
      setError(failure);
    } else if (applied) {
      remember(item, items);
      setActive({ id: item.id, selection: applied });
    }
    setPending(false);
  }
  const picker = (
    <>
      <ToggleGroup
        type="single"
        aria-label="Thread preset"
        spacing={1}
        className="min-w-0"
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
            disabled={disabled || !projects || !hosts}
            aria-disabled={pending}
            title={item.label}
            className="h-6 min-w-0 shrink rounded-full px-2 text-xs data-[state=on]:border-ring [&:hover]:bg-state-hover [&:hover]:text-foreground pointer-coarse:h-11 pointer-coarse:min-w-11"
          >
            <Icon name={item.icon} className="size-3.5" />
            <span className="truncate">{item.label}</span>
          </ToggleGroupItem>
        ))}
      </ToggleGroup>
      {error && (
        <span role="alert" title={error} className="min-w-0 truncate px-2 text-xs text-destructive">
          {error}
        </span>
      )}
    </>
  );
  return { seed, track, picker };
}
