import { useState } from "react";
import {
  experimental_useSidebarNavigation as useNavigation,
  experimental_useSidebarNavigationSplit as useSplit,
  useSettings,
  useSdk,
  type ExperimentalSidebarHeaderProps,
  type ExperimentalSidebarNavigationItem as Item,
} from "@get-bb/plugin-sdk/app";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuTrigger,
  DropdownMenuSub,
  DropdownMenuSubTrigger,
  DropdownMenuSubContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
} from "@bb-plugins/ui/dropdown-menu";
import { Icon } from "../hugeicon";

export const defaults = [
  "source-control/source-control",
  "scott-tasks/tasks",
  "__bb__/search-threads",
];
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
  const { items, actions, isHomeActive } = useNavigation();
  const item = items.find((i) => i.action.kind === "new-thread");
  const { splitProps } = useSplit("__bb__/new-thread");
  const { values } = useSettings();
  const sdk = useSdk();
  const [error, setError] = useState(false);
  const [saving, setSaving] = useState(false);
  if (!isHomeActive || isCompactViewport || width < controlSize) return null;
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
  const title = item?.shortcut ? "New thread (" + item.shortcut.label + ")" : "New thread";
  return (
    <div className="flex w-full min-w-0 items-center gap-1.5">
      {width >= controlSize * 2 + 12 && (
        <>
          <span className="min-w-0 flex-1 truncate text-[13px] font-medium" title="Threads">
            Threads
          </span>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <button
                type="button"
                className="gtd-tile"
                aria-label="Threads options"
                title={error ? "Could not save settings. Try again." : "Threads options"}
              >
                {error ? "!" : <Icon name="MoreHorizontal" className="size-3.5" />}
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start">
              <DropdownMenuSub>
                <DropdownMenuSubTrigger>Customize rail</DropdownMenuSubTrigger>
                <DropdownMenuSubContent>
                  {items
                    .filter((i) => i.action.kind !== "new-thread")
                    .map((i) => (
                      <DropdownMenuSub key={i.id}>
                        <DropdownMenuSubTrigger disabled={!values || saving}>
                          <span className="max-w-48 truncate" title={i.label}>
                            {i.label}
                          </span>
                        </DropdownMenuSubTrigger>
                        <DropdownMenuSubContent>
                          <DropdownMenuRadioGroup
                            value={visibility(raw, i.id)}
                            onValueChange={(mode) =>
                              void save({
                                railVisibility: [
                                  ...raw
                                    .split(",")
                                    .filter((part) => part && !part.startsWith(i.id + "=")),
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
                        </DropdownMenuSubContent>
                      </DropdownMenuSub>
                    ))}
                </DropdownMenuSubContent>
              </DropdownMenuSub>
              <DropdownMenuSub>
                <DropdownMenuSubTrigger>Display</DropdownMenuSubTrigger>
                <DropdownMenuSubContent>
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
                </DropdownMenuSubContent>
              </DropdownMenuSub>
            </DropdownMenuContent>
          </DropdownMenu>
        </>
      )}
      {item && (
        <button
          type="button"
          {...splitProps}
          className="gtd-tile gtd-round"
          title={title}
          aria-label="New thread"
          aria-keyshortcuts={item.shortcut?.ariaKeyShortcuts}
          disabled={item.isDisabled}
          onClick={(e) =>
            actions.activate(item.id, { target: e.metaKey || e.ctrlKey ? "tab" : "current" })
          }
        >
          <Icon name="Plus" className="size-3.5" />
        </button>
      )}
    </div>
  );
}
