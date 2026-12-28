import { usePointerCoarse } from "@bb-plugins/ui/hooks/use-pointer-coarse";
import { grid } from "../../lib/inbox-window";
import { requestNewThread, useNewThreadShortcut } from "../../lib/new-thread";
import { RailSubMenu } from "./rail-menu";
import { navigationLabel } from "./navigation-label";
import { useState } from "react";
import {
  experimental_useSidebarNavigation as useNavigation,
  experimental_useSidebarNavigationSplit as useSplit,
  useSettings,
  useBbContext,
  useSdk,
  type ExperimentalSidebarHeaderProps,
  type ExperimentalSidebarNavigationItem as Item,
} from "@get-bb/plugin-sdk/app";
import {
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
} from "@bb-plugins/ui/dropdown-menu";
import { Icon } from "../hugeicon";

export const SOURCE_CONTROL = "source-control/source-control";
export const defaults = [SOURCE_CONTROL, "__bb__/search-threads"];
const modes = ["Always show", "When badged", "More"] as const;
type Mode = (typeof modes)[number];
export function visibility(value: unknown, id: string): Mode {
  const entry =
    typeof value === "string"
      ? value.split(",").find((part) => part.startsWith(id + "="))
      : undefined;
  return (
    modes.find((mode) => entry === id + "=" + mode) ??
    (defaults.includes(id) ? "Always show" : "More")
  );
}
export function onRail(item: Item, value: unknown) {
  const mode = visibility(value, item.id);
  return mode === "Always show" || (mode === "When badged" && item.badge !== null);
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
          style={{ marginLeft: "calc(var(--gtd-content-start, 16px) - 8px)" }}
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

export function useRailOptions() {
  const { items } = useNavigation();
  const { values } = useSettings();
  const sdk = useSdk();
  const [error, setError] = useState(false);
  const [saving, setSaving] = useState(false);
  async function save(patch: Record<string, string | boolean>) {
    setSaving(true);
    try {
      await sdk.plugins.updateSettings({ pluginId: "gtd-sidebar", values: patch });
      setError(false);
    } catch {
      setError(true);
    } finally {
      setSaving(false);
    }
  }
  const raw = String(values?.railVisibility ?? "");
  const failure = error ? "Could not save settings. Try again." : null;
  const options = (
    <>
      {failure && <DropdownMenuItem disabled>{failure}</DropdownMenuItem>}
      <RailSubMenu label="Customize rail">
        {items
          .filter((i) => i.action.kind !== "new-thread")
          .map((i) => (
            <RailSubMenu key={i.id} label={i.label} disabled={!values || saving}>
              <DropdownMenuRadioGroup
                value={visibility(raw, i.id)}
                onValueChange={(mode) =>
                  void save({
                    railVisibility: [
                      ...raw.split(",").filter((part) => part && !part.startsWith(i.id + "=")),
                      i.id + "=" + mode,
                    ].join(","),
                  })
                }
              >
                {modes.map((mode) => (
                  <DropdownMenuRadioItem key={mode} value={mode}>
                    {mode}
                  </DropdownMenuRadioItem>
                ))}
              </DropdownMenuRadioGroup>
            </RailSubMenu>
          ))}
      </RailSubMenu>
      <RailSubMenu label="Display">
        <DropdownMenuRadioGroup
          value={values?.groupThreadsByProject === false ? "flat" : "group"}
          onValueChange={(v) => void save({ groupThreadsByProject: v === "group" })}
        >
          <DropdownMenuRadioItem disabled={!values || saving} value="group">
            Group by project
          </DropdownMenuRadioItem>
          <DropdownMenuRadioItem disabled={!values || saving} value="flat">
            Flat list
          </DropdownMenuRadioItem>
        </DropdownMenuRadioGroup>
      </RailSubMenu>
    </>
  );
  return { failure, options };
}
