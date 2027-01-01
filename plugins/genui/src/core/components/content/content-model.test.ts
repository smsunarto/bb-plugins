import { describe, expect, it } from "vite-plus/test";
import type { UiNode } from "../../language/types";
import {
  buildTree,
  defaultExpanded,
  keyValuePairs,
  timelineEntries,
  visibleRows,
  type TreeItem,
} from "./content-model";

/** label (folder marker) → children, for readable assertions. */
function shape(items: readonly TreeItem[]): unknown[] {
  return items.map((item) =>
    item.folder ? { [`${item.label}/`]: shape(item.children) } : item.label,
  );
}

function flatten(items: readonly TreeItem[]): TreeItem[] {
  return items.flatMap((item) => [item, ...flatten(item.children)]);
}

function find(items: readonly TreeItem[], label: string): TreeItem {
  const item = flatten(items).find((candidate) => candidate.label === label);
  if (item === undefined) throw new Error(`no ${label}`);
  return item;
}

const BADGE: UiNode = { kind: "node", type: "Badge", key: "b", props: { text: "new" } };

describe("buildTree", () => {
  it("drops empty and unreadable entries", () => {
    expect(
      buildTree(["", "/", " ./ ", 42, null, true, [], BADGE, { children: ["x"] }, { label: "  " }]),
    ).toEqual([]);
  });

  it("builds nested label items in their given order, with notes and string leaves", () => {
    const tree = buildTree([
      { label: "Launch", note: "done" },
      {
        label: "Backend",
        note: BADGE,
        children: ["api/routes.ts", { label: "Database" }, "api/db.ts"],
      },
    ]);
    expect(shape(tree)).toEqual([
      "Launch",
      { "Backend/": [{ "api/": ["routes.ts", "db.ts"] }, "Database"] },
    ]);
    expect(find(tree, "Launch").note).toBe("done");
    expect(find(tree, "Backend").note).toEqual(BADGE);
    // Inside a label item the location is unknown: no path to open.
    expect(find(tree, "routes.ts").path).toBeNull();
    expect(find(tree, "Launch").path).toBeNull();
  });
});

describe("defaultExpanded", () => {
  it("leaves a folder closed when opening it would pass the row budget", () => {
    const many = Array.from({ length: 60 }, (_, index) => `big/f${index}.ts`);
    const tree = buildTree(["small/a.ts", ...many]);
    const open = defaultExpanded(tree);
    expect(open.has(find(tree, "small").id)).toBe(true);
    expect(open.has(find(tree, "big").id)).toBe(false);
  });
});

describe("visibleRows", () => {
  it("lists open folders' children with depth and sibling positions", () => {
    const tree = buildTree(["src/a.ts", "src/b.ts", "README.md"]);
    const src = find(tree, "src").id;
    const rows = visibleRows(tree, (id) => id === src);
    expect(rows.map((row) => [row.item.label, row.depth, row.position, row.siblings])).toEqual([
      ["src", 0, 1, 2],
      ["a.ts", 1, 1, 2],
      ["b.ts", 1, 2, 2],
      ["README.md", 0, 2, 2],
    ]);
    expect(rows[1].parent).toBe(src);
    expect(visibleRows(tree, () => false)).toHaveLength(2);
  });
});

describe("keyValuePairs", () => {
  it("reads objects, [label, value] lists and {label, value} rows", () => {
    expect(keyValuePairs({ Owner: "Ana", Seats: 3 })).toEqual([
      ["Owner", "Ana"],
      ["Seats", 3],
    ]);
    expect(keyValuePairs([["Status", BADGE], ["Region"], { key: "Plan", value: "Pro" }])).toEqual([
      ["Status", BADGE],
      ["Region", null],
      ["Plan", "Pro"],
    ]);
  });

  it("is empty for nothing and null for shapes it cannot read", () => {
    expect(keyValuePairs(null)).toEqual([]);
    expect(keyValuePairs([])).toEqual([]);
    expect(keyValuePairs("Owner: Ana")).toBeNull();
    expect(keyValuePairs(BADGE)).toBeNull();
    expect(keyValuePairs([1, 2])).toBeNull();
  });
});

describe("timelineEntries", () => {
  it("reads items and bare titles, defaulting the tone and skipping blanks", () => {
    expect(
      timelineEntries([
        { time: "09:00", title: "Deploy", detail: "v2.1", tone: "good" },
        "Retro",
        { time: 2024, title: "Founded", tone: "loud" },
        { title: "" },
        null,
        BADGE,
      ]),
    ).toEqual([
      { time: "09:00", title: "Deploy", detail: "v2.1", tone: "good" },
      { time: null, title: "Retro", detail: null, tone: "neutral" },
      { time: "2024", title: "Founded", detail: null, tone: "neutral" },
    ]);
  });
});
