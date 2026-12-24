/** The Plan tab as its opener sees it: which tab, for which ask, and whether it shows now. */
import {
  experimental_useAppPanel as useAppPanel,
  experimental_usePanelTabs as usePanelTabs,
  experimental_usePluginId as usePluginId,
  type JsonValue,
} from "@get-bb/plugin-sdk/app";

/** A plan ask's text beside its thread, one tab per ask. */
export const PLAN_TAB = {
  id: "plan",
  context: { kind: "thread" },
  availability: "action",
} as const;

/** The ask a Plan tab shows, from its persisted params; null when it names none. */
export const planAskId = (params: JsonValue | null): string | null =>
  params !== null && typeof params === "object" && !Array.isArray(params)
    ? typeof params["askId"] === "string"
      ? params["askId"]
      : null
    : null;

/**
 * Opens and closes one plan's tab. `open` returns false when the panel refuses. It reads the
 * panel's tabs, which change often, so only an opened plan uses it.
 */
export function usePlanTab(askId: string) {
  const pluginId = usePluginId();
  const panel = useAppPanel();
  const { open, selectedKey, tabs } = usePanelTabs();
  const tab = tabs.find(
    ({ detail }) =>
      detail.kind === "plugin" &&
      detail.pluginId === pluginId &&
      detail.tab.id === PLAN_TAB.id &&
      planAskId(detail.params) === askId,
  );
  return {
    showing: open && tab !== undefined && tab.key === selectedKey,
    open: () => panel.openTab({ tab: PLAN_TAB, params: { askId }, title: "Plan" }),
    close: () => tab !== undefined && panel.closeTab(tab.key),
  };
}
