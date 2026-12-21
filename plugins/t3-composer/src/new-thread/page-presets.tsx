import { Button } from "@bb-plugins/ui/button";
import { Icon } from "@bb-plugins/ui/icon";
import { useIsCompactViewport } from "@bb-plugins/ui/hooks/use-compact-viewport";
import { useCallback, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import type { PluginComposerApi, ComposerSelection } from "@get-bb/plugin-sdk/app";
import { useComposerHandle } from "../composer-handle";
import { CancelPageEffort, PopupSeed, type EffortRequest } from "./effort";
import { PopupComposer, PopupSelection } from "./overlay";
import type { Preset } from "./presets";

type PickerEvents = {
  track(selection: ComposerSelection): void;
  onRestore(target: ComposerSelection, level: string): () => void;
};
export type PagePickerProps = {
  compact: boolean;
  disabled: boolean;
  request: EffortRequest;
  events: RefObject<PickerEvents | null>;
  trigger(open: boolean, show: () => void, item?: Preset): ReactNode;
};

// Keep the editor and its providers mounted. Only the trigger slot changes on first open.
export function PagePresets({
  children,
  disabled,
}: {
  children: (trigger?: ReactNode) => ReactNode;
  disabled: boolean;
}) {
  const handle = useRef<PluginComposerApi>(null);
  const compact = useIsCompactViewport();
  // A fresh page can show a provisional effort until the catalog arrives.
  // Keep a resumed draft's effort and let explicit picks supersede this request.
  const page = useComposerHandle();
  const request = useRef<ComposerSelection | null>(
    page.isEmpty || !page.selection?.reasoningLevel ? {} : null,
  );
  const cancel = useCallback(() => {
    request.current = null;
  }, []);
  const events = useRef<PickerEvents>(null);
  const [Picker, setPicker] = useState<typeof import("./preset-picker").PagePicker>();
  const [failed, setFailed] = useState(false);
  const effort = useMemo(
    () => ({
      request,
      onRestore: (target: ComposerSelection, level: string) =>
        events.current?.onRestore(target, level) ?? (() => {}),
    }),
    [],
  );
  const track = useCallback((selection: ComposerSelection) => events.current?.track(selection), []);
  async function load() {
    setFailed(false);
    try {
      const { PagePicker } = await import("./preset-picker");
      setPicker(() => PagePicker);
    } catch {
      setFailed(true);
    }
  }
  function trigger(open: boolean, show: () => void, item?: Preset) {
    const label = item?.label ?? (failed ? "Retry presets" : "Preset");
    return (
      <Button
        type="button"
        variant="ghost"
        disabled={disabled}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={item ? "Preset: " + label : label}
        className="h-11 min-w-11 max-w-full rounded-full"
        onClick={show}
      >
        <Icon name={item?.icon ?? "SlidersHorizontal"} className="size-4 shrink-0" />
        <span title={label} className="truncate">
          {label}
        </span>
        <Icon name="ChevronDown" className="size-4 shrink-0" />
      </Button>
    );
  }
  const slot = (compact || Picker) && (
    <div className="flex min-w-0 items-center px-3 pt-1 empty:hidden">
      {Picker ? (
        <Picker
          compact={compact}
          disabled={disabled}
          request={request}
          events={events}
          trigger={trigger}
        />
      ) : (
        trigger(false, load)
      )}
    </div>
  );
  return (
    <PopupComposer.Provider value={handle}>
      <PopupSelection.Provider value={track}>
        <CancelPageEffort.Provider value={cancel}>
          <PopupSeed.Provider value={compact ? effort : null}>{children(slot)}</PopupSeed.Provider>
        </CancelPageEffort.Provider>
      </PopupSelection.Provider>
    </PopupComposer.Provider>
  );
}
