import { describe, expect, it } from "vite-plus/test";
import type { PluginSidebarThread } from "@get-bb/plugin-sdk";
import type { VisibleInboxRow } from "../lib/inbox-tree.ts";
import { groupCollapseKey, SHELVED_GROUP_ID, type ProjectGroup } from "../lib/project-groups.ts";
import {
  buildInboxWindow,
  encodeWindowedNav,
  estimateInboxItemSize,
  pinnedRowIndexes,
  windowSegments,
  type InboxWindowItem,
} from "../lib/inbox-window.ts";

function row(id: string, projectId = "p1"): VisibleInboxRow {
  const thread = { id, projectId } as PluginSidebarThread;
  return {
    node: {
      thread,
      lifecycle: "active",
      children: [],
      shelf: "nextAction",
      shelfEnteredAt: 0,
      pinOrderKey: null,
      statusThread: thread,
      hasUnread: false,
    },
    depth: 0,
    parentId: null,
    parentProjectId: null,
    expanded: true,
    guides: "",
    lastChild: false,
    statusThread: thread,
    isUnread: false,
  };
}

function group(projectId: string, ids: string[]): ProjectGroup {
  return {
    projectId,
    rows: ids.map((id) => row(id, projectId)),
    families: ids.length,
    attention: 0,
  };
}

describe("buildInboxWindow", () => {
  it("keeps the Shelved group's header whether or not the list groups by project", () => {
    const shelvedKey = groupCollapseKey("captains", SHELVED_GROUP_ID);
    const captains = (expanded: boolean, grouped: boolean) =>
      buildInboxWindow(
        [
          {
            shelf: "captains",
            expanded: true,
            groups: [
              { ...group("", ["c1"]), ungrouped: true },
              { ...group(SHELVED_GROUP_ID, ["c2", "c3"]), shelved: true },
            ],
          },
        ],
        grouped,
        (key) => key !== shelvedKey || expanded,
      );
    for (const grouped of [true, false]) {
      const folded = captains(false, grouped);
      expect(folded.items.map((item) => item.key)).toEqual([
        "shelf:captains",
        "row:c1",
        shelvedKey,
      ]);
      expect(folded.headerIndex.get(shelvedKey)).toBe(2);
      const open = captains(true, grouped);
      expect(open.items.map((item) => item.key)).toEqual([
        "shelf:captains",
        "row:c1",
        shelvedKey,
        "row:c2",
        "row:c3",
      ]);
      expect(open.rowsStart.get(shelvedKey)).toBe(3);
    }
  });

  it("flattens shelves, groups and rows in draw order, skipping folded ones", () => {
    const layout = buildInboxWindow(
      [
        {
          shelf: "nextAction",
          expanded: true,
          groups: [group("p1", ["a", "b"]), group("p2", ["c"])],
        },
        { shelf: "waiting", expanded: false, groups: [group("p1", ["d"])] },
        { shelf: "snoozed", expanded: true, groups: [] },
      ],
      true,
      (key) => key !== groupCollapseKey("nextAction", "p2"),
    );
    expect(layout.items.map((item) => item.key)).toEqual([
      "shelf:nextAction",
      groupCollapseKey("nextAction", "p1"),
      "row:a",
      "row:b",
      groupCollapseKey("nextAction", "p2"),
      "shelf:waiting",
    ]);
    expect([...layout.headerIndex]).toEqual([
      ["shelf:nextAction", 0],
      [groupCollapseKey("nextAction", "p1"), 1],
      [groupCollapseKey("nextAction", "p2"), 4],
      ["shelf:waiting", 5],
    ]);
    expect([...layout.rowsStart]).toEqual([[groupCollapseKey("nextAction", "p1"), 2]]);
  });

  it("hangs an ungrouped shelf's rows straight off its header", () => {
    const layout = buildInboxWindow(
      [{ shelf: "pinned", expanded: true, groups: [group("p1", ["a"]), group("p2", ["b"])] }],
      false,
      () => true,
    );
    expect(layout.items.map((item) => item.key)).toEqual(["shelf:pinned", "row:a", "row:b"]);
    expect([...layout.rowsStart]).toEqual([["shelf:pinned", 1]]);
  });

  it("draws ungrouped groups flat while neighbouring project groups keep headers", () => {
    const layout = buildInboxWindow(
      [
        {
          shelf: "captains",
          expanded: true,
          groups: [{ ...group("", ["c1", "c2"]), ungrouped: true }],
        },
        {
          shelf: "nextAction",
          expanded: true,
          groups: [
            { ...group("", ["c-asking"]), ungrouped: true },
            group("p1", ["a"]),
            group("p2", ["b"]),
          ],
        },
      ],
      true,
      () => true,
    );
    expect(layout.items.map((item) => item.key)).toEqual([
      "shelf:captains",
      "row:c1",
      "row:c2",
      "shelf:nextAction",
      "row:c-asking",
      groupCollapseKey("nextAction", "p1"),
      "row:a",
      groupCollapseKey("nextAction", "p2"),
      "row:b",
    ]);
    expect([...layout.rowsStart]).toEqual([
      ["shelf:captains", 1],
      ["shelf:nextAction", 4],
      [groupCollapseKey("nextAction", "p1"), 6],
      [groupCollapseKey("nextAction", "p2"), 8],
    ]);
  });
});

describe("windowSegments", () => {
  const none = () => false;

  it("mounts the given rows and folds each run between them into one placeholder", () => {
    expect(windowSegments(10, [0, 0, 0, 0, 0, 0], none, new Set([9, 12, 13, 16]))).toEqual([
      { kind: "placeholder", from: 0, to: 2 },
      { kind: "row", offset: 2, mounted: true, family: null },
      { kind: "row", offset: 3, mounted: true, family: null },
      { kind: "placeholder", from: 4, to: 6 },
    ]);
  });

  it("draws a family inside its parent and keeps placeholders within one level", () => {
    // a, a1, a2, a2x, b
    const depths = [0, 1, 1, 2, 0];
    const families = new Set([0, 2]);
    expect(windowSegments(0, depths, (offset) => families.has(offset), new Set([0, 3]))).toEqual([
      {
        kind: "row",
        offset: 0,
        mounted: true,
        family: [
          { kind: "placeholder", from: 1, to: 2 },
          {
            kind: "row",
            offset: 2,
            mounted: false,
            family: [{ kind: "row", offset: 3, mounted: true, family: null }],
          },
        ],
      },
      { kind: "placeholder", from: 4, to: 5 },
    ]);
  });

  it("folds a family with nothing mounted into its siblings' placeholder", () => {
    const depths = [0, 1, 1, 0, 0];
    expect(windowSegments(0, depths, (offset) => offset === 0, new Set([4]))).toEqual([
      { kind: "placeholder", from: 0, to: 4 },
      { kind: "row", offset: 4, mounted: true, family: null },
    ]);
  });

  it("keeps a folded family's empty panel on its row", () => {
    expect(windowSegments(0, [0, 0], (offset) => offset === 0, new Set([0, 1]))).toEqual([
      { kind: "row", offset: 0, mounted: true, family: [] },
      { kind: "row", offset: 1, mounted: true, family: null },
    ]);
  });
});

describe("pinnedRowIndexes", () => {
  it("pins the first nine rows and the named threads", () => {
    const ids = Array.from({ length: 12 }, (_, index) => `t${index}`);
    const { items } = buildInboxWindow(
      [{ shelf: "nextAction", expanded: true, groups: [group("p1", ids)] }],
      true,
      () => true,
    );
    expect(pinnedRowIndexes(items, ["t11", null, undefined, "gone"])).toEqual([
      2, 3, 4, 5, 6, 7, 8, 9, 10, 13,
    ]);
  });
});

describe("encodeWindowedNav", () => {
  it("writes bb's threadId:projectId pairs in list order", () => {
    expect(encodeWindowedNav([row("a", "p1"), row("b", "p2")])).toBe("a:p1 b:p2");
  });
});

describe("estimateInboxItemSize", () => {
  const card: InboxWindowItem = { kind: "row", key: "card", row: row("card"), shelf: "nextAction" };
  const slim: InboxWindowItem = { kind: "row", key: "slim", row: row("slim"), shelf: "snoozed" };
  const header: InboxWindowItem = { kind: "group", key: "group:p1" };

  it("sizes compact cards and project headers to 44px plus the gap on a coarse pointer", () => {
    const coarse = { isCompactViewport: true, isCoarsePointer: true };
    expect(estimateInboxItemSize(card, coarse)).toBe(48);
    expect(
      estimateInboxItemSize({ kind: "shelf", key: "shelf:waiting", shelf: "waiting" }, coarse),
    ).toBe(48);
    expect(estimateInboxItemSize(header, coarse)).toBe(48);
    expect(estimateInboxItemSize(slim, coarse)).toBe(48);
  });

  it("matches the compact 44px rows in a narrow mouse window", () => {
    const fine = { isCompactViewport: true, isCoarsePointer: false };
    expect(estimateInboxItemSize(card, fine)).toBe(48);
    expect(estimateInboxItemSize(header, fine)).toBe(48);
    expect(estimateInboxItemSize(slim, fine)).toBe(48);
  });

  it("keeps groups and threads on a 36px pitch with 8px above shelves", () => {
    const wide = { isCompactViewport: false, isCoarsePointer: false };
    expect(estimateInboxItemSize(card, wide)).toBe(36);
    expect(estimateInboxItemSize(header, wide)).toBe(36);
    expect(estimateInboxItemSize(slim, wide)).toBe(36);
    expect(
      estimateInboxItemSize({ kind: "shelf", key: "shelf:waiting", shelf: "waiting" }, wide),
    ).toBe(40);
    expect(
      estimateInboxItemSize({ kind: "shelf", key: "shelf:nextAction", shelf: "nextAction" }, wide),
    ).toBe(40);
  });

  it("keeps 44px targets in the desktop layout on a coarse pointer", () => {
    const wideTouch = { isCompactViewport: false, isCoarsePointer: true };
    expect(estimateInboxItemSize(card, wideTouch)).toBe(48);
    expect(estimateInboxItemSize(header, wideTouch)).toBe(48);
    expect(estimateInboxItemSize(slim, wideTouch)).toBe(48);
    // A folding shelf's toggle grows; Next Action's plain label does not.
    expect(
      estimateInboxItemSize({ kind: "shelf", key: "shelf:waiting", shelf: "waiting" }, wideTouch),
    ).toBe(52);
    expect(
      estimateInboxItemSize(
        { kind: "shelf", key: "shelf:nextAction", shelf: "nextAction" },
        wideTouch,
      ),
    ).toBe(40);
  });
});
