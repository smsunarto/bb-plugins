import type {
  ExperimentalBadgeTone,
  ExperimentalSidebarNavigationItem as Item,
} from "@get-bb/plugin-sdk/app";

export function navigationLabel(item: Item) {
  return [item.label, item.badge?.label, item.shortcut?.label].filter(Boolean).join(" · ");
}

// Both More buttons announce hidden badges. Only Capy List draws the strongest tone.
const urgency = { neutral: 0, warning: 1, critical: 2 };

export function moreSummary(items: readonly Item[]) {
  const names = ["More"];
  let tone: ExperimentalBadgeTone | undefined;
  for (const { label, badge } of items) {
    if (!badge) continue;
    names.push(label + ": " + badge.label);
    const next = badge.tone ?? "neutral";
    if (!tone || urgency[next] > urgency[tone]) tone = next;
  }
  return { title: names.join(", "), tone };
}
