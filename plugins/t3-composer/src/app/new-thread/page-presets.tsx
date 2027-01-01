import { Button } from "@bb-plugins/ui/button";
import { Skeleton } from "@bb-plugins/ui/skeleton";
import { Icon } from "@bb-plugins/ui/icon";
import { useIsCompactViewport } from "@bb-plugins/ui/hooks/use-compact-viewport";
import { useEffect, useCallback, useRef, useState, type ReactNode, type RefObject } from "react";
import type { PluginComposerApi } from "@get-bb/plugin-sdk/app";
import { shared } from "../window";
import { HandPicksContext, PopupComposer, PopupSelection, type TrackSelection } from "./context";
import type { Preset } from "../../core/presets";

type PickerEvents = {
  track: TrackSelection;
};
export type PagePickerProps = {
  compact: boolean;
  disabled: boolean;
  events: RefObject<PickerEvents | null>;
  open: boolean;
  setOpen(open: boolean): void;
  trigger(open: boolean, show: () => void, item?: Preset): ReactNode;
};

/** The preset buttons, or the phone drawer's rows, while they load. */
export function PresetPlaceholders({ sheet, large }: { sheet?: boolean; large: boolean }) {
  return (
    <div className={sheet ? "flex flex-col gap-1" : "flex min-w-0 gap-1 overflow-hidden"}>
      {[0, 1, 2].map((index) => (
        <Skeleton
          key={index}
          className={
            sheet
              ? "h-11"
              : large
                ? "h-11 w-20 shrink-0 rounded-full"
                : "h-6 w-16 rounded-full pointer-coarse:h-11"
          }
        />
      ))}
    </div>
  );
}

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
  const events = useRef<PickerEvents>(null);
  const [Picker, setPicker] = useState<typeof import("./preset-picker").PagePicker | null>();
  const failed = Picker === null;
  const track = useCallback<TrackSelection>(
    (composer, selection) => events.current?.track(composer, selection),
    [],
  );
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
          events={events}
          trigger={trigger}
        />
      ) : (
        <>
          {!failed && <PresetPlaceholders large />}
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
        <HandPicksContext.Provider value={shared.pagePicks}>
          {children(slot)}
        </HandPicksContext.Provider>
      </PopupSelection.Provider>
    </PopupComposer.Provider>
  );
}
