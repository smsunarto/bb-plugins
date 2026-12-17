import { useContext, useEffect, useMemo, useRef, useState } from "react";
import { useSettings } from "@get-bb/plugin-sdk/app";
import { ToggleGroup, ToggleGroupItem } from "@bb-plugins/ui/toggle-group";
import { Icon } from "@bb-plugins/ui/icon";
import { applySelection } from "../composer-settings/apply-selection";
import { PopupComposer } from "./overlay";
import { useCurrentPlaces } from "../machine-picker/machine-data";
import {
  destinationError,
  presetSelection,
  presetSetting,
  readPresets,
  remember,
  remembered,
  type Preset,
} from "./presets";

export function PresetPicker({ disabled, restoring }: { disabled: boolean; restoring: boolean }) {
  const composer = useContext(PopupComposer);
  const settings = useSettings();
  const raw = settings.values?.[presetSetting];
  const items = useMemo(() => readPresets(raw), [raw]);
  const { projects, hosts } = useCurrentPlaces();
  const [selected, setSelected] = useState("");
  const [error, setError] = useState<string | null>(null);
  const initialDestination = useRef<string>(undefined);
  function destination() {
    const selection = composer?.current?.selection;
    return JSON.stringify([selection?.projectId, selection?.environment]);
  }
  const [pending, setPending] = useState(false);
  const initialized = useRef(restoring);
  async function choose(item: Preset) {
    const handle = composer?.current;
    if (!handle || !projects || !hosts || pending || disabled) return;
    initialized.current = true;
    const selection = presetSelection(item, handle.selection ?? {}, {
      projects: projects.map((p) => p.id),
      hosts: hosts.map((h) => h.id),
    });
    if (!Object.keys(selection).length) return;
    setError(null);
    setPending(true);
    const { applied, error: refusal } = await applySelection(handle, selection);
    if (composer?.current !== handle) return;
    const failure = refusal ?? (applied && destinationError(selection, applied));
    if (failure) {
      setSelected("");
      setError(failure);
    } else if (applied) {
      remember(item);
      setSelected(item.id);
    }
    setPending(false);
  }
  // Wait for the embedded editor to publish its handle. Never replace a restored draft.
  useEffect(() => {
    if (initialized.current || !composer?.current) return;
    initialDestination.current ??= destination();
    if (settings.isLoading || !projects || !hosts) return;
    const last = remembered(items);
    if (!last) {
      initialized.current = true;
      return;
    }
    const timer = window.setTimeout(() => {
      if (initialized.current) return;
      initialized.current = true;
      if (initialDestination.current === destination()) void choose(last);
    }, 0);
    return () => {
      window.clearTimeout(timer);
    };
  });
  return (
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
}
