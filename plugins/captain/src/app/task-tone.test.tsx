// @vitest-environment jsdom
/** What the colour of a task says, in the Overview and the banner's Running tab at once. */
import { cleanup, fireEvent, within } from "@testing-library/react";
import { afterEach, expect, test } from "vitest";
import { type CaptainTaskItem, CREW_STATES } from "../contract/rpc.ts";
import * as A from "../../test/app-fixtures.ts";
import { formatActiveTaskState } from "./task-status.tsx";

const { banner, overview } = await A.loadCaptainSlots();
afterEach(() => (cleanup(), A.cleanupBannerTest()));

const COLOUR = {
  "at work": "text-foreground",
  quiet: "text-muted-foreground",
  amber: "text-warning-text",
  red: "text-destructive",
  green: "text-success-foreground",
} as const;

/**
 * Every state a task can be in, by the words its tooltip has for it, and the colour decided for it.
 * A state that is not here fails below: amber waits for the user, red went wrong, green is ready
 * to ship, and all else has no colour.
 */
const DECIDED: Record<string, keyof typeof COLOUR> = {
  "Plan working": "at work",
  "Plan updating the change": "at work",
  "Review found something, Plan working on it": "at work",
  "Implement working": "at work",
  "Implement updating the change": "at work",
  "Review found something, Implement working on it": "at work",
  "Review running": "at work",
  "Implement waiting on Captain": "quiet",
  "Review waiting on Captain": "quiet",
  "Review found something, waiting on Captain": "quiet",
  "Review found something, Implement idle": "quiet",
  "Review found something, Review idle": "quiet",
  "Implement idle": "quiet",
  "Review idle": "quiet",
  "Implement stopped until you continue it": "quiet",
  "Review stopped until you continue it": "quiet",
  "In progress": "quiet",
  "In review": "quiet",
  "Implement needs input": "amber",
  "Review needs input": "amber",
  "Implement errored": "red",
  "Review errored": "red",
  "Waiting on ship": "green",
  "You answered Ship, Captain is merging": "green",
};

// The type check fails here when a review can end in another way.
const REVIEWS: Record<NonNullable<CaptainTaskItem["review"]>, true> = {
  findings: true,
  reopened: true,
  approved: true,
};
const NOW = Date.now();
const crewsAs = (role: string) => [
  A.makeCrew("idle", role, undefined, { since: NOW - 10, reportedAt: NOW }),
  ...CREW_STATES.map((state) => A.makeCrew(state, role)),
];
const CREWS = [null, A.makeCrew("working", "Plan"), ...crewsAs("Implement"), ...crewsAs("Review")];

/** One task for every combination of what a task's state is made from. */
function tasksIn(...statuses: string[]): CaptainTaskItem[] {
  const tasks: CaptainTaskItem[] = [];
  const reviews = [null, ...(Object.keys(REVIEWS) as (keyof typeof REVIEWS)[])];
  for (const status of statuses)
    for (const ready of [false, true])
      for (const review of reviews)
        for (const crew of CREWS) {
          const n = tasks.length;
          const task = A.makeTaskItem({ key: `T-${n}`, title: `Task ${n}.`, status, ready, crew });
          tasks.push(review === null ? task : Object.assign(task, { review }));
        }
  return tasks;
}

const inkOf = (el: Element | null | undefined) =>
  (el?.getAttribute("class") ?? "")
    .split(/\s+/u)
    .filter((name) => /^text-(?!start|end|xs|sm|2xs)/u.test(name));
const decided = (task: CaptainTaskItem) => {
  const { full } = formatActiveTaskState(task);
  expect(DECIDED, `no colour is decided for “${full}”`).toHaveProperty([full]);
  return COLOUR[DECIDED[full]!];
};

test("a task under way has the colour decided for its state, the same in the Overview and the Running tab", async () => {
  const tasks = tasksIn("in_progress", "in_review");
  const running = A.renderCaptainBanner(banner, { tasks }).slot;
  const listed = A.renderCaptainOverview(overview, {
    rpc: {
      ...A.EMPTY_OVERVIEW_RPC,
      tasks: () => ({ ...A.EMPTY_TASKS, tasks, total: tasks.length }),
    },
  });
  await running.findByText(tasks[0]!.title);
  await within(listed.container).findByText(tasks[0]!.title);
  const rowIn = (root: HTMLElement, { title }: CaptainTaskItem) =>
    within(root).getByText(title).closest("li")!;

  const met = new Set<string>();
  for (const task of tasks) {
    const ink = decided(task);
    const { full, label } = formatActiveTaskState(task);
    met.add(full);
    const said = `${task.key}: ${full}`;

    const inBanner = rowIn(running.container, task);
    expect(inkOf(inBanner.querySelector("svg, [data-icon]")), said).toEqual([ink]);
    const word = within(inBanner).getByText(label);
    expect(inkOf(word), said).toEqual([]);
    expect(inkOf(word.parentElement), said).toEqual([ink]);
    // The lit bar takes the word's colour.
    expect(word.parentElement!.querySelectorAll(".bg-current"), said).toHaveLength(1);

    const inOverview = rowIn(listed.container, task);
    expect(inkOf(inOverview.querySelector("svg, [data-icon]")), said).toEqual([ink]);
    const its = within(inOverview).queryByText(label);
    if (its !== null) expect(inkOf(its), said).toEqual([ink]);
  }
  // Nor does the table keep a state no task is in.
  expect([...met].sort()).toEqual(Object.keys(DECIDED).sort());
});

test("a task not started, or filed for later, is quiet", async () => {
  const tasks = [
    ...tasksIn("todo", "backlog").filter(({ ready, crew }) => !ready && crew === null),
    A.makeTaskItem({ key: "P-1", title: "Parked", status: "todo", crew: null, parked: true }),
  ];
  const { container } = A.renderCaptainOverview(overview, {
    rpc: {
      ...A.EMPTY_OVERVIEW_RPC,
      tasks: () => ({ ...A.EMPTY_TASKS, tasks, total: tasks.length }),
    },
  });
  // The Overview keeps these folded away.
  fireEvent.click(await within(container).findByRole("button", { name: /^Parked follow-ups/u }));
  for (const { title } of tasks)
    expect(
      inkOf(within(container).getByText(title).closest("li")!.querySelector("svg, [data-icon]")),
    ).toEqual([COLOUR.quiet]);
});
