import { useContext, useEffect, useMemo, useRef, useState } from "react";
import { experimental_useRpcQuery as useRpcQuery, useSettings } from "@get-bb/plugin-sdk/app";
import { ToggleGroup, ToggleGroupItem } from "@bb-plugins/ui/toggle-group";
import { Icon } from "@bb-plugins/ui/icon";
import { applySelection } from "../composer-settings/apply-selection";
import { PopupComposer } from "./overlay";
import { newThreadContract } from "./contract";
import {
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
  const { data } = useRpcQuery({ contract: newThreadContract, method: "presetTargets", input: {} });
  const [selected, setSelected] = useState(() => (restoring ? (remembered(items)?.id ?? "") : ""));
  const [pending, setPending] = useState(false);
  const initialized = useRef(restoring);
  async function choose(item: Preset) {
    const handle = composer?.current;
    if (!handle || !data || pending) return;
    initialized.current = true;
    const selection = presetSelection(item, handle.selection ?? {}, data);
    if (!Object.keys(selection).length) return;
    setPending(true);
    const { applied } = await applySelection(handle, selection);
    if (composer?.current !== handle) return;
    if (applied && (!selection.projectId || applied.projectId === selection.projectId)) {
      remember(item);
      setSelected(item.id);
    }
    setPending(false);
  }
  // Wait for the embedded editor to publish its handle. Never replace a restored draft.
  useEffect(() => {
    if (initialized.current || settings.isLoading || !data || !composer?.current) return;
    const last = remembered(items);
    if (!last) {
      initialized.current = true;
      return;
    }
    const timer = window.setTimeout(() => {
      if (!initialized.current) void choose(last);
    }, 0);
    return () => {
      window.clearTimeout(timer);
    };
  });
  return (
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
          disabled={disabled || !data}
          aria-disabled={pending}
          title={item.label}
          className="h-6 min-w-0 shrink rounded-full px-2 text-xs [&:hover]:bg-state-hover [&:hover]:text-foreground pointer-coarse:h-11 pointer-coarse:min-w-11"
        >
          <Icon name={item.icon} className="size-3.5" />
          <span className="truncate">{item.label}</span>
        </ToggleGroupItem>
      ))}
    </ToggleGroup>
  );
}
