import type { Item } from "./server";
export const sources = ["Agents", "GitHub"] as const;
export type Provider = (typeof sources)[number];
export const tabs = ["Needs you", "In progress", "Later", "Closed"] as const;
export type Tab = (typeof tabs)[number];
export const levels = ["Urgent", "High", "Medium", "Low"];
export type Change = {
  tab?: Tab;
  hidden?: boolean;
  moved?: number;
  priority?: string;
  reason?: string;
  automation?: string;
};
export type State = Record<string, Change>;
export type Row = Item & { source: Provider; key: string; tab: Tab; priority: string } & Change;
export function effectiveTab(change: Change | undefined, now: number): Tab {
  if (change?.tab === "Later" && now >= (change.moved ?? 0) + 86400000) return "Needs you";
  return change?.tab ?? "Needs you";
}

export function rows(source: Provider, items: Item[], state: State, now: number): Row[] {
  return items.map((item) => {
    const key = source + ":" + item.id;
    const change = state[key];
    return {
      ...item,
      ...change,
      source,
      key,
      tab: effectiveTab(change, now),
      priority: change?.priority ?? "Medium",
    };
  });
}
export function age(time: number) {
  const min = Math.floor((Date.now() - time) / 60000);
  if (min < 1) return "now";
  if (min < 60) return min + "m";
  if (min < 1440) return Math.floor(min / 60) + "h";
  return Math.floor(min / 1440) + "d";
}

// An open detail never falls through to whichever row is first after refresh.
export function selectedRow(list: Row[], focus: string, detail: boolean) {
  return list.find((r) => r.key === focus) ?? (detail ? undefined : list[0]);
}
