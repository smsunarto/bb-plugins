import { usePointerCoarse } from "@bb-plugins/ui/hooks/use-pointer-coarse";
import { grid } from "../../lib/inbox-window";
import { requestNewThread, useNewThreadShortcut } from "../../lib/new-thread";
import { RailSubMenu } from "./rail-menu";
import { navigationLabel } from "./navigation-label";
import { useMemo, useState } from "react";
import {
  experimental_useSidebarNavigation as useNavigation,
  experimental_useSidebarNavigationSplit as useSplit,
  useBbContext,
  useSdk,
  type ExperimentalSidebarHeaderProps,
} from "@get-bb/plugin-sdk/app";
import { DropdownMenuRadioGroup, DropdownMenuRadioItem } from "@bb-plugins/ui/dropdown-menu";
import { useSidebarSettings } from "../../hooks/use-sidebar-settings";
import { Icon } from "../hugeicon";

export const SOURCE_CONTROL = "source-control/source-control";
export const defaults = [SOURCE_CONTROL, "__bb__/search-threads"];
const ALWAYS = "Always show";
/**
 * Saved beside the pins once the user has moved an icon: the rail then follows
 * bb's order. No item has this id, since theirs all hold a slash.
 */
const CUSTOM_ORDER = "custom-order";
/** Whether the saved setting puts an item on the rail. */
function savedPin(value: unknown, id: string) {
  const mode = String(value ?? "")
    .split(",")
    .find((part) => part.startsWith(id + "="))
    ?.slice(id.length + 1);
  // "When badged" is an older choice. It now means More.
  if (mode === "More" || mode === "When badged") return false;
  return mode === ALWAYS || defaults.includes(id);
}

export function RailHeader({
  width,
  controlSize,
  isCompactViewport,
}: ExperimentalSidebarHeaderProps) {
  const { projectId } = useBbContext();
  const { items, actions } = useNavigation();
  const item = items.find((i) => i.action.kind === "new-thread");
  const { splitProps } = useSplit("__bb__/new-thread");
  const shortcut = useNewThreadShortcut(item?.shortcut ?? null);
  const tile = usePointerCoarse() || isCompactViewport ? 44 : 28;
  const logoWidth = tile + controlSize + 3 * grid;
  // bb replaces this header together with the inbox for pages with a sidebar.
  if (isCompactViewport || width < tile) return null;
  const title = item && navigationLabel({ ...item, shortcut });
  return (
    <div className="flex w-full min-w-0 items-center justify-end gap-1">
      {/* get-bb/bb apps/web/public/brand/bb-logo-flat-black.svg, tinted by the theme. */}
      {width >= logoWidth && (
        <svg
          className="pointer-events-none mr-auto shrink-0 text-muted-foreground"
          style={{ marginLeft: "calc(var(--sidebar-content-start, 16px) - 8px)" }}
          width={controlSize}
          height={controlSize}
          viewBox="-8 -8 507 405"
          aria-hidden="true"
        >
          <path
            fill="currentColor"
            fillRule="evenodd"
            d="M243.173 132.901C209.16 110.325 161.732 109.355 117.39 127.537L138.53 49.419C143.962 29.344 132.062 8.673 111.974 3.291 91.943-2.077 71.348 9.793 65.95 29.816L8.449 243.115 8.431 243.11C-5.35 287.398 2.824 332.057 34.741 360.27 81.38 401.497 162.048 392.94 221.66 343.061 226.111 349.8 231.053 354.963 237.39 360.565 287.404 404.775 376.886 391.327 437.242 330.885 497.598 270.443 506.288 185.578 456.275 141.368 422.463 111.479 370.582 107.952 321.904 127.469L342.81 49.115C348.113 29.238 336.312 8.822 316.441 3.498 296.555-1.831 276.113 9.971 270.785 29.857L243.173 132.901ZM279.815 258.612C282.467 247.201 289.832 224.61 297.282 213.521 323.555 175.201 369.028 158.632 398.847 176.515 428.666 194.398 431.54 239.961 405.266 278.281L404.647 279.174C378.283 316.857 333.288 333.029 303.702 315.286 285.262 304.227 277.126 282.582 279.815 258.612ZM219.168 226.258C218.73 242.98 212.813 261.289 201.226 278.189L200.608 279.083C174.244 316.766 129.249 332.936 99.663 315.193 70.077 297.449 67.626 251.559 93.243 213.428 119.516 175.108 164.988 158.541 194.807 176.423 210.476 185.82 218.698 206.643 219.168 226.258Z"
          />
        </svg>
      )}
      {item && (
        <button
          type="button"
          {...splitProps}
          className="gtd-tile gtd-compose"
          data-sidebar-navigation-item={item.id}
          title={title}
          aria-label={title}
          aria-busy={item.isLoading || undefined}
          aria-keyshortcuts={shortcut?.ariaKeyShortcuts}
          disabled={item.isDisabled}
          onClick={(e) =>
            e.metaKey || e.ctrlKey
              ? actions.activate(item.id, { target: "tab" })
              : requestNewThread(
                  projectId,
                  () => actions.activate(item.id, { target: "current" }),
                  e.currentTarget,
                )
          }
        >
          <span className="gtd-compose-disc">
            <Icon name="Edit" className="size-4" />
          </span>
        </button>
      )}
    </div>
  );
}

/** A pressed pin, shown until the saved setting agrees with it. */
interface PressedPin {
  on: boolean;
  saved?: boolean;
}

// All pins share one saved string, so writes run one at a time. This lives
// outside the component so a remounted rail still waits for earlier writes.
let writes: Promise<unknown> = Promise.resolve();

export function useRailOptions() {
  const {
    values,
    read: { state, retry },
  } = useSidebarSettings();
  const sdk = useSdk();
  /** By pin or setting: whether its last save failed. */
  const [failed, setFailed] = useState<Record<string, boolean>>({});
  const [saving, setSaving] = useState(false);
  const [pressed, setPressed] = useState<Record<string, PressedPin>>({});
  const saved = values?.railVisibility;
  const waiting = Object.entries(pressed).filter(
    ([id, pin]) => !pin.saved || pin.on !== savedPin(saved, id),
  );
  if (waiting.length < Object.keys(pressed).length) setPressed(Object.fromEntries(waiting));
  return useMemo(() => {
    const pluginId = "gtd-sidebar";
    /** `settled` runs in the step that sets the failure, so no draw shows one without the other. */
    function save(
      key: string,
      patch: () => Promise<Record<string, string | boolean>>,
      settled: (ok: boolean) => void,
    ) {
      writes = writes.then(async () => {
        let ok = true;
        try {
          await sdk.plugins.updateSettings({ pluginId, values: await patch() });
        } catch {
          ok = false;
          // A reload ends the request here, though it may still land. The page
          // it closes runs no more timers, so it won't send bb the old order.
          if (key === CUSTOM_ORDER) await new Promise((resolve) => setTimeout(resolve));
        }
        setFailed((keys) => ({ ...keys, [key]: !ok }));
        settled(ok);
      });
    }
    async function withEntry(id: string, on: boolean) {
      // `saved` can trail a write that has just landed.
      const { railVisibility } = (await sdk.plugins.getSettings({ pluginId })).values;
      const others = String(railVisibility ?? "")
        .split(",")
        .filter((part) => part && !part.startsWith(id + "="));
      return { railVisibility: [...others, id + "=" + (on ? ALWAYS : "More")].join(",") };
    }
    const pinned = (id: string) => pressed[id]?.on ?? savedPin(saved, id);
    /** Shows at once, then saves. A failed save takes it back along with `undo`. */
    function setPin(id: string, on: boolean, undo?: () => void) {
      const pin: PressedPin = { on };
      setPressed((pins) => ({ ...pins, [id]: pin }));
      const patch = () => withEntry(id, on);
      save(id, patch, (ok) => {
        setPressed((pins) => {
          // A later press of the same pin replaced this one.
          if (pins[id] !== pin) return pins;
          const { [id]: _, ...rest } = pins;
          return ok ? { ...rest, [id]: { ...pin, saved: true } } : rest;
        });
        if (!ok) undo?.();
      });
    }
    const failure = Object.values(failed).includes(true)
      ? "Could not save settings. Try again."
      : state === "failed"
        ? "Could not load settings."
        : null;
    const ready = state === "ready";
    const options = (
      <RailSubMenu label="Display">
        <DropdownMenuRadioGroup
          // No choice is ticked until the saved one is known.
          value={!ready ? "" : values?.groupThreadsByProject === false ? "flat" : "group"}
          onValueChange={(v) => {
            setSaving(true);
            save(
              "display",
              async () => ({ groupThreadsByProject: v === "group" }),
              () => setSaving(false),
            );
          }}
        >
          <DropdownMenuRadioItem disabled={!ready || saving} value="group">
            Group by project
          </DropdownMenuRadioItem>
          <DropdownMenuRadioItem disabled={!ready || saving} value="flat">
            Flat list
          </DropdownMenuRadioItem>
        </DropdownMenuRadioGroup>
      </RailSubMenu>
    );
    return {
      failure,
      options,
      pinned,
      togglePin: (id: string) => setPin(id, !pinned(id)),
      customOrder: pinned(CUSTOM_ORDER),
      saveCustomOrder: (undo: () => void) => setPin(CUSTOM_ORDER, true, undo),
      state,
      retry,
      blank: !values,
    };
  }, [values, state, retry, saved, pressed, failed, saving, sdk]);
}
