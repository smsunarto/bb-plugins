import type { AskItem } from "./captain-contract";
import type { Message } from "./server";
export type Item = Message & {
  id: string;
  /** Undefined until it is known, "" when it has no name. */
  place?: string | undefined;
  title: string;
  target: string;
};
export const sources = ["Agents", "Captain"] as const;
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
export type Row = Item & {
  ask?: AskItem;
  source: Provider;
  key: string;
  tab: Tab;
  priority: string;
} & Change;
export function currentTab(change: Change | undefined, now: number) {
  const expired = change?.tab === "Later" && now >= (change.moved ?? 0) + 86400000;
  return expired ? "Needs you" : (change?.tab ?? "Needs you");
}
export function rows(
  source: Provider,
  items: (Item & { ask?: AskItem })[],
  state: State,
  now: number,
): Row[] {
  return items.map((item) => {
    const key = source + ":" + item.id;
    const change = state[key];

    return {
      ...item,
      ...change,
      source,
      key,
      tab: currentTab(change, now),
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
