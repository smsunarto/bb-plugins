import { Button, CompactButton } from "@bb-plugins/ui/button";
import { ResponsiveDrawerShell } from "@bb-plugins/ui/responsive-overlay";
import { PresetPlaceholders, type PagePickerProps } from "./page-presets";
import {
  useCallback,
  useContext,
  useEffect,
  useId,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useSdk, useSettings, type ComposerSelection } from "@get-bb/plugin-sdk/app";
import { Icon } from "@bb-plugins/ui/icon";
import { cn } from "@bb-plugins/ui/utils";
import { applyPreset, type PresetRequest } from "./apply-preset";
import { inTurn, recordPicks } from "./hand-picks";
import { noHandPicks, takePicks, type HandPicks } from "./pick-by-hand";
import type { PopupPicks } from "./saved-picks";
import { watchPicks } from "./watch-picks";
import { PopupComposer, type TrackSelection } from "./overlay";
import {
  placesOnHand,
  readPlaces,
  useCurrentPlaces,
  usePlacesFailed,
} from "../machine-picker/machine-data";
import { chosenPreset, presetSelection, presetSetting, readPresets, type Preset } from "./presets";

export function usePresetPicker(
  disabled: boolean,
  hand: HandPicks,
  picks: PopupPicks | null,
  onReset?: (defaults: ComposerSelection) => void,
  closeSheet?: () => void,
) {
  const sdk = useSdk();
  // Set by a preset that could not do with the lists on hand.
  const [needsCurrent, setNeedsCurrent] = useState(false);
  const placesFailed = usePlacesFailed(needsCurrent);
  // Once both lists are read, a later failure leaves them usable.
  const current = useCurrentPlaces(needsCurrent);
  if (needsCurrent && current.projects && current.hosts) setNeedsCurrent(false);
  const { values, isLoading } = useSettings();
  const raw = values?.[presetSetting];
  const known = values !== undefined;
  const items = useMemo(() => (known ? readPresets(raw) : []), [known, raw]);
  const composer = useContext(PopupComposer);
  const [selection, setSelection] = useState(composer?.current?.selection ?? null);
  const [clicked, setClicked] = useState<string | null>(null);
  const activeItem = chosenPreset(items, clicked, selection);
  const selected = activeItem?.id ?? "";

  /** What bb is to show once a preset's project is on. */
  const target = useRef<ComposerSelection>(null);
  const watcher = useRef<ReturnType<typeof watchPicks>>(null);
  const track = useCallback<TrackSelection>(
    (handle, next) => {
      recordPicks(handle, hand);
      watcher.current?.see(next);
      setSelection(next);
      // Runs before the new project paints, so its defaults never show.
      if (target.current && target.current.projectId === next.projectId) {
        onReset?.(target.current);
        target.current = null;
      }
    },
    [hand, onReset],
  );
  useLayoutEffect(() => {
    const watching = watchPicks(hand);
    watcher.current = watching;
    // On the page the composer is there before this chunk.
    const handle = composer?.current;
    if (handle) recordPicks(handle, hand);
    if (handle?.selection) watching.see(handle.selection);
    return () => {
      watcher.current = null;
      watching.stop();
    };
  }, [composer, hand]);

  const [error, setError] = useState<string | null>(null);
  const latest = useRef(0);
  async function choose(item: Preset) {
    const handle = composer?.current;
    if (!handle || disabled) return;
    const turn = ++latest.current;
    setError(null);
    setNeedsCurrent(false);
    // A preset clicked since is the one to apply.
    const stale = () => turn !== latest.current || composer?.current !== handle;
    // The lists on hand will do while they are read again, unless one lacks the preset's place.
    let places = placesOnHand(
      (last) => presetSelection(item, handle.selection ?? {}, last) !== null,
    );
    if (!places) {
      const { idle } = hand;
      const project = idle.then(() => handle.selection?.projectId);
      try {
        places = await readPlaces(sdk);
      } catch {
        return stale() || setNeedsCurrent(true);
      }
      // A project chosen by hand while the lists loaded is the later pick.
      if ((await project) !== handle.selection?.projectId) return;
    }
    let failure: string | null;
    const request: PresetRequest = {
      sdk,
      composer: handle,
      hand,
      asked: 0,
      popup: picks,
      item,
      places,
      onProjectChange(next) {
        target.current = next;
      },
    };
    do {
      request.asked = hand.asked;
      // oxlint-disable-next-line no-await-in-loop -- a newer pick goes first, then this again.
      failure = await inTurn(hand, async () => {
        if (stale()) return null;
        const error = await applyPreset(request);
        // The project it was for is on by now, or never will be.
        target.current = null;
        return error;
      });
      if (stale()) return;
    } while (request.asked !== hand.asked);
    if (failure) return setError(failure);
    setClicked(item.id);
    closeSheet?.();
  }
  const retry = () => void readPlaces(sdk).catch(() => {});
  const problem = error
    ? { text: error, action: "Dismiss preset error", icon: "X" as const, act: () => setError(null) }
    : placesFailed
      ? {
          text: `Couldn't load your ${placesFailed}.`,
          action: "Retry",
          icon: "RefreshCw" as const,
          act: retry,
        }
      : null;
  const alert = problem && (
    <span
      role="alert"
      title={problem.text}
      className="block min-w-0 truncate px-2 text-xs text-destructive"
    >
      {problem.text}
    </span>
  );
  const group = (sheet: boolean) =>
    !items.length ? (
      isLoading && <PresetPlaceholders sheet={sheet} large={!!closeSheet} />
    ) : (
      <fieldset
        aria-label="Thread preset"
        data-t3-preset-tabs={sheet ? undefined : ""}
        className={cn("flex min-w-0 gap-1", sheet ? "w-full flex-col" : "w-fit items-center")}
      >
        {items.map((item) => (
          <CompactButton
            key={item.id}
            variant="ghost"
            tone="muted"
            aria-pressed={selected === item.id}
            disabled={disabled}
            title={item.label}
            onClick={() => void choose(item)}
            className={cn(
              "min-w-0 border bg-clip-border",
              sheet
                ? "h-11 w-full justify-start gap-2 px-3 text-sm"
                : "h-6 shrink gap-1 rounded-full px-2 text-xs aria-pressed:border-ring pointer-coarse:h-11 pointer-coarse:min-w-11",
            )}
          >
            <Icon name={item.icon} className="size-4" />
            <span className="truncate">{item.label}</span>
            {sheet && selected === item.id && <Icon name="Check" className="ml-auto size-4" />}
          </CompactButton>
        ))}
      </fieldset>
    );
  return {
    track,
    picker: group(false),
    /** The problem on a line of its own, for the popup. */
    notice: problem && (
      <div className="flex min-w-0 items-center gap-1 px-2.5 pb-2">
        {alert}
        {placesFailed && !error && (
          <Button type="button" variant="ghost" size="xs" onClick={retry}>
            Retry
          </Button>
        )}
      </div>
    ),
    drawer: closeSheet && group(true),
    offered: isLoading || items.length > 0,
    problem,
    alert,
    activeItem,
  };
}

/** The page has one draft, which outlives the visit. */
const pageHand = noHandPicks();

export function PagePicker({ compact, disabled, events, trigger, open, setOpen }: PagePickerProps) {
  const title = useId();
  const { track, picker, drawer, activeItem, offered, problem, alert } = usePresetPicker(
    disabled,
    pageHand,
    null,
    undefined,
    () => setOpen(false),
  );
  useImperativeHandle(events, () => ({ track }), [track]);
  const composer = useContext(PopupComposer);
  useEffect(() => {
    const handle = composer?.current;
    if (!handle) return;
    const clear = () => void takePicks(pageHand);
    const stop = handle.onSubmitted?.(clear);
    return () => {
      stop?.();
      // Leaving the page keeps the picks only with a draft to come back to.
      if (handle.isEmpty) clear();
    };
  }, [composer]);

  // Keep one accessible result even if the sheet was dismissed or the phone rotated.
  return (
    <>
      {compact && !problem && (
        <div
          aria-hidden={open || undefined}
          inert={open}
          className="min-w-0 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden [&_fieldset]:w-max [&_button]:h-11 [&_button]:min-w-11 [&_button]:max-w-[60vw] [&_button]:shrink-0"
        >
          {picker}
        </div>
      )}
      {compact && offered && trigger(open, () => setOpen(true), activeItem)}
      {!open && problem && (
        <>
          <p
            role="alert"
            title={problem.text}
            className="min-w-0 truncate text-xs leading-5 text-destructive"
          >
            {problem.text}
          </p>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="size-11 shrink-0"
            aria-label={problem.action}
            onClick={problem.act}
          >
            <Icon name={problem.icon} className="size-4" />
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

export { MachineSheet } from "../machine-picker/MachineSheet";
