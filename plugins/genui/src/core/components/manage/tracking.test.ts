import { readFileSync } from "node:fs";
import { describe, expect, it } from "vite-plus/test";
import {
  boardStatus,
  firstColumn,
  fullDay,
  initials,
  isoDay,
  parseDay,
  priority,
  readBoard,
  readRoadmap,
  readStatus,
  relativeDue,
  roadmapScale,
} from "./tracking";
import type { Value } from "../../language/types";

const fixture = (name: string): Value =>
  JSON.parse(
    readFileSync(new URL(`../../../../gallery/data/${name}`, import.meta.url), "utf8"),
  ) as Value;
/** Every date test runs on this day, never on the clock. */
const TODAY = parseDay("2026-10-10")!;

function ok<T>(read: { ok: true; value: T } | { ok: false; error: string }): T {
  if (!read.ok) throw new Error(read.error);
  return read.value;
}

describe("days", () => {
  it("refuses impossible and non-date values", () => {
    expect(parseDay("2026-02-30")).toBeNull();
    expect(parseDay("10/10/2026")).toBeNull();
    expect(parseDay("")).toBeNull();
    expect(parseDay(20261010)).toBeNull();
    expect(parseDay(undefined)).toBeNull();
  });

  it("says due dates relative to today", () => {
    expect(relativeDue(TODAY, TODAY)).toEqual({ text: "due today", late: false });
    expect(relativeDue(TODAY + 1, TODAY)).toEqual({ text: "due tomorrow", late: false });
    expect(relativeDue(TODAY + 5, TODAY).text).toBe("in 5 days");
    expect(relativeDue(TODAY + 21, TODAY).text).toBe("in 3 weeks");
    expect(relativeDue(TODAY + 90, TODAY).text).toBe("in 3 months");
    expect(relativeDue(TODAY - 1, TODAY)).toEqual({ text: "1 day late", late: true });
    expect(relativeDue(TODAY - 3, TODAY)).toEqual({ text: "3 days late", late: true });
    expect(relativeDue(TODAY - 15, TODAY).text).toBe("2 weeks late");
  });
});

describe("initials", () => {
  it("takes the first and last word, or the first letter of a login", () => {
    expect(initials("Ana Lima")).toBe("AL");
    expect(initials("Luke Sandberg")).toBe("LS");
    expect(initials("lukesandberg")).toBe("L");
    expect(initials("ana.lima@example.com")).toBe("AL");
    expect(initials("Élodie van der Berg")).toBe("ÉB");
    expect(initials("—")).toBe("?");
  });
});

describe("readBoard", () => {
  it("reads bb linear issue list --json: workflow order, keys, priorities, sub-tasks", () => {
    const board = ok(readBoard(fixture("bb-tasks-orb.json")));
    expect(board.source).toBe("tasks");
    expect(board.columns.map((column) => [column.label, column.cards.length])).toEqual([
      ["Backlog", 13],
      ["In progress", 6],
      ["Done", 4],
    ]);
    expect(board.total).toBe(23);
    expect(board.truncated).toBe(false);
    const card = board.columns[0]!.cards.find((item) => item.key === "ORB-9")!;
    expect(card.priority).toBe("high");
    expect(card.parent).toMatch(/^ORB-\d+$/);
    expect(card.detail).not.toBeNull();
    expect(firstColumn(board)).toBe(1);
  });

  it("reads gh pr list --json: drafts apart, merged, authors as owners when unassigned", () => {
    const board = ok(readBoard(fixture("gh-prs-nextjs.json")));
    expect(board.source).toBe("pulls");
    expect(board.columns.map((column) => column.status)).toEqual(["draft", "open", "merged"]);
    expect(board.columns[0]!.cards[0]!.owners).toEqual(["Luke Sandberg"]);
    expect(
      board.columns.every((column) =>
        column.cards.every((card) => card.closed === (column.status === "merged")),
      ),
    ).toBe(true);
  });

  it("reads a written list: aliases, unknown statuses after the workflow, no status last", () => {
    const board = ok(
      readBoard([
        { title: "Ship it", status: "Done" },
        { title: "QA pass", status: "QA" },
        {
          title: "Write docs",
          status: "in-progress",
          owner: "Ana Lima",
          priority: "P1",
          labels: ["docs"],
        },
        { title: "Spike" },
        "Bare title",
        { title: "Review API", status: "review", assignee: { login: "octocat" } },
        { status: "todo" },
      ]),
    );
    expect(board.columns.map((column) => column.label)).toEqual([
      "In progress",
      "In review",
      "Done",
      "QA",
      "No status",
    ]);
    expect(board.skipped).toBe(1);
    const docs = board.columns[0]!.cards[0]!;
    expect(docs).toMatchObject({
      owners: ["Ana Lima"],
      priority: "high",
      labels: [{ name: "docs", color: null }],
    });
    expect(board.columns[1]!.cards[0]!.owners).toEqual(["octocat"]);
  });

  it("normalises statuses and priorities", () => {
    expect(boardStatus("In Progress")).toBe("in_progress");
    expect(boardStatus("cancelled")).toBe("canceled");
    expect(boardStatus("Won't fix")).toBe("canceled");
    expect(boardStatus("   ")).toBe("no_status");
    expect(boardStatus("Ready for QA")).toBe("ready_for_qa");
    expect(priority(1)).toBe("urgent");
    expect(priority(0)).toBe("none");
    expect(priority("Critical")).toBe("urgent");
    expect(priority("whenever")).toBeNull();
  });
});

describe("readRoadmap", () => {
  const plan: Value = [
    { title: "Design", start: "2026-09-21", end: "2026-10-02", lane: "Product", status: "done" },
    {
      title: "Build",
      start: "2026-10-01",
      days: 20,
      lane: "Engineering",
      after: "Design",
      progress: 40,
    },
    { title: "Beta", milestone: "2026-10-23", lane: "Engineering" },
    { title: "Docs", start: "2026-09-28", end: "2026-10-08", lane: "Product", progress: 0.5 },
    { title: "Launch", start: "2026-10-28", end: "2026-10-28", milestone: true, after: "Beta" },
  ];

  it("picks the axis scale from the span and aligns the axis to it", () => {
    expect(roadmapScale(14)).toBe("days");
    expect(roadmapScale(60)).toBe("weeks");
    expect(roadmapScale(365)).toBe("months");
    const weeks = ok(readRoadmap(plan, TODAY));
    expect(weeks.scale).toBe("weeks");
    expect(fullDay(weeks.from)).toMatch(/^Mon, Sep 21/);
    expect(weeks.ticks[0]!.label).toBe("Sep 21");
    expect(weeks.ticks.find((tick) => tick.major)?.label).toBe("Oct 5");
    const months = ok(
      readRoadmap(
        [
          { title: "H1", start: "2026-11-15", end: "2027-03-01" },
          { title: "H2", start: "2027-03-02", end: "2027-08-30" },
        ],
        TODAY,
      ),
    );
    expect(months.scale).toBe("months");
    expect(isoDay(months.from)).toBe("2026-10-01");
    expect(months.ticks.map((tick) => tick.label).slice(0, 4)).toEqual([
      "Oct 2026",
      "Nov",
      "Dec",
      "Jan 2027",
    ]);
    const days = ok(
      readRoadmap([{ title: "Sprint", start: "2026-10-12", end: "2026-10-23" }], TODAY),
    );
    expect(days.scale).toBe("days");
    expect(days.from).toBeLessThanOrEqual(TODAY);
  });

  it("skips items without usable dates and says why", () => {
    const roadmap = ok(
      readRoadmap(
        [
          { title: "Fine", start: "2026-10-01", end: "2026-10-05" },
          { title: "Backwards", start: "2026-10-05", end: "2026-10-01" },
          { title: "Undated" },
          { start: "2026-10-01", end: "2026-10-02" },
        ],
        TODAY,
      ),
    );
    expect(roadmap.items.map((item) => item.title)).toEqual(["Fine"]);
    expect(roadmap.skipped.map((skip) => skip.title)).toEqual(["Backwards", "Undated", "Item 4"]);
    expect(readRoadmap([{ title: "Undated" }], TODAY)).toEqual({
      ok: false,
      error: "No roadmap item has usable dates: Undated has no start date (yyyy-mm-dd)",
    });
    expect(ok(readRoadmap([], TODAY)).items).toEqual([]);
    expect(readRoadmap({ title: "x" }, TODAY).ok).toBe(false);
  });
});

describe("readStatus", () => {
  const items: Value = [
    { name: "Website", status: "on-track", progress: 80, owner: "Ana", due: "2026-10-20" },
    {
      name: "Payments",
      status: "off-track",
      progress: 35,
      due: "2026-10-07",
      note: "Blocked on **PSP** review",
    },
    { name: "Docs", status: "done", due: "2026-10-01" },
    { name: "Mobile", status: "At Risk", progress: "55%" },
    { name: "Support", status: "green" },
    { name: "Legal", status: "pending legal" },
  ];

  it("flags late items against the injected today, never finished ones", () => {
    const report = ok(readStatus(items, TODAY));
    const byName = Object.fromEntries(report.items.map((item) => [item.name, item]));
    expect(byName.Payments!.late).toBe(true);
    expect(byName.Docs!.late).toBe(false);
    expect(byName.Website!.late).toBe(false);
    expect(byName.Mobile!.progress).toBe(55);
    expect(byName.Legal).toMatchObject({ status: null, given: "pending legal" });
  });

  it("skips nameless rows and refuses non-lists", () => {
    expect(ok(readStatus([{ status: "done" }, "x"], TODAY)).skipped).toBe(2);
    expect(readStatus(undefined, TODAY).ok).toBe(false);
  });
});
