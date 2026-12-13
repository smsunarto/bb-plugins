import { requestNewThread } from "../../lib/new-thread";
import { RailMenuContent, RailSubContent } from "./rail-menu";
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
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuSub,
  DropdownMenuSubTrigger,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
} from "@bb-plugins/ui/dropdown-menu";
import { Icon } from "../hugeicon";

export const defaults = ["source-control/source-control", "__bb__/search-threads"];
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
  const { values } = useSettings();
  const sdk = useSdk();
  const [error, setError] = useState(false);
  const [saving, setSaving] = useState(false);
  // bb replaces this header together with the inbox for pages with a sidebar.
  if (isCompactViewport || width < controlSize) return null;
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
  const title = item && navigationLabel(item);
  return (
    <div className="flex w-full min-w-0 items-center justify-end gap-1.5">
      {width >= controlSize * 2 + 6 && (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              className="gtd-tile"
              aria-label={
                error ? "Threads options · Could not save settings. Try again." : "Threads options"
              }
              title={error ? "Could not save settings. Try again." : "Threads options"}
            >
              {error ? "!" : <Icon name="MoreHorizontal" className="size-3.5" />}
            </button>
          </DropdownMenuTrigger>
          <RailMenuContent align="start">
            <DropdownMenuSub>
              <DropdownMenuSubTrigger>Customize rail</DropdownMenuSubTrigger>
              <RailSubContent>
                {items
                  .filter((i) => i.action.kind !== "new-thread")
                  .map((i) => (
                    <DropdownMenuSub key={i.id}>
                      <DropdownMenuSubTrigger disabled={!values || saving}>
                        <span className="max-w-48 truncate" title={i.label}>
                          {i.label}
                        </span>
                      </DropdownMenuSubTrigger>
                      <RailSubContent>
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
                      </RailSubContent>
                    </DropdownMenuSub>
                  ))}
              </RailSubContent>
            </DropdownMenuSub>
            <DropdownMenuSub>
              <DropdownMenuSubTrigger>Display</DropdownMenuSubTrigger>
              <RailSubContent>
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
              </RailSubContent>
            </DropdownMenuSub>
          </RailMenuContent>
        </DropdownMenu>
      )}
      {item && (
        <button
          type="button"
          {...splitProps}
          className="gtd-tile gtd-round"
          data-sidebar-navigation-item={item.id}
          title={title}
          aria-label={title}
          aria-busy={item.isLoading || undefined}
          aria-keyshortcuts={item.shortcut?.ariaKeyShortcuts}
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
          <Icon name="Plus" className="size-3.5" />
        </button>
      )}
    </div>
  );
}
