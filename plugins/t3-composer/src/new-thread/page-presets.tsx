import { Button } from "@bb-plugins/ui/button";
import { Icon } from "@bb-plugins/ui/icon";
import { useIsCompactViewport } from "@bb-plugins/ui/hooks/use-compact-viewport";
import {
  useEffect,
  useCallback,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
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
  open: boolean;
  setOpen(open: boolean): void;
  trigger(open: boolean, show: () => void, item?: Preset): ReactNode;
};

// Keep the editor and its providers mounted. Load the picker only on compact pages.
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
  const [Picker, setPicker] = useState<typeof import("./preset-picker").PagePicker | null>();
  const failed = Picker === null;
  const effort = useMemo(
    () => ({
      request,
      onRestore: (target: ComposerSelection, level: string) =>
        events.current?.onRestore(target, level) ?? (() => {}),
    }),
    [],
  );
  const track = useCallback((selection: ComposerSelection) => events.current?.track(selection), []);
  const [open, setOpen] = useState(false);
  if (!compact && open) setOpen(false);
  useEffect(() => {
    if (!compact || Picker !== undefined) return;
    let current = true;
    void import("./preset-picker").then(
      ({ PagePicker }) => current && setPicker(() => PagePicker),
      () => current && setPicker(null),
    );
    return () => {
      current = false;
    };
  }, [compact, Picker]);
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
        className={failed ? "h-11 min-w-0 rounded-full" : "size-11 shrink-0 rounded-full"}
        onClick={show}
      >
        <Icon name={failed ? "RefreshCw" : "ChevronDown"} className="size-4" />
        {failed && (
          <span className="truncate" title={label}>
            {label}
          </span>
        )}
      </Button>
    );
  }
  const slot = (compact || Picker) && (
    <div className="flex w-full min-w-0 items-center empty:hidden">
      {Picker ? (
        <Picker
          open={open}
          setOpen={setOpen}
          compact={compact}
          disabled={disabled}
          request={request}
          events={events}
          trigger={trigger}
        />
      ) : (
        <>
          {!failed && <div className="h-11 flex-1 animate-pulse rounded-full bg-muted" />}
          {trigger(false, () => {
            setOpen(true);
            if (failed) setPicker(undefined);
          })}
        </>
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
