import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test, vi } from "vitest";
import { crewTag } from "../contract/rpc.ts";
import { captainSession, newCaptain } from "../../test/test-host.ts";

type Listing = { tasks: { key: string; status: string }[]; total: number };

const ATTACHED_CASES = [
  ["check", false, "BBPLUGINS-77", "thr_lost", "Review", "review"],
  ["check", true, "BBPLUGINS-78", "thr_adopting", "Review", null],
  ["tell", false, "BBPLUGINS-79", "thr_told", "Implement", "implement"],
  ["tell", true, "BBPLUGINS-80", "thr_told_adopting", "Implement", null],
] as const;

/** Two Captains on one host that share the bb-plugins project. */
async function twoCaptains() {
  const s = await captainSession();
  const second = await newCaptain(s.host, ["--name", "Second", "--repo", "bb-plugins"]);
  const create = async (captainId: string, title: string, extra: string[] = []) => {
    const { result, json } = await s.asJson(
      ["create", "--project", "bbplugins", "--title", title, ...extra],
      captainId,
    );
    if (result.exitCode !== 0) throw new Error(`${result.stdout}${result.stderr}`);
    return String(json.results[0]?.["id"] ?? "");
  };
  return {
    ...s,
    first: s.captainId,
    second,
    as: (captainId: string, argv: string[]) => s.run(argv, captainId),
    task: (key: string) => s.host.tasks.tasks.find((t) => t.key === key),
    listed: async (captainId: string) =>
      (await s.rpc<Listing>("tasks", { captainId })).tasks.map((t) => t.key),
    create,
  };
}

describe("the Overview's tasks are the Captain's own", () => {
  test("two Captains sharing a project each list only the tasks they created or dispatched", async () => {
    const { host, first, second, as, listed, create } = await twoCaptains();
    const [mine, theirs] = [
      await create(first, "First's task"),
      await create(second, "Second's task"),
    ];
    // Made outside any Captain, then dispatched by the second: it becomes the second's.
    host.addTask("BBPLUGINS-9", { status: "todo" });
    expect((await as(second, ["dispatch", "BBPLUGINS-9", "--role", "Implement"])).exitCode).toBe(0);
    // Made outside any Captain and never dispatched: nobody's.
    host.addTask("BBPLUGINS-10", { status: "todo" });
    expect(await listed(first)).toEqual([mine]);
    expect((await listed(second)).sort()).toEqual(["BBPLUGINS-9", theirs].sort());
  });

  test("a task created but not dispatched shows in backlog or todo", async () => {
    const { first, rpc, listed, create, task } = await twoCaptains();
    const backlog = await create(first, "Later");
    const todo = await create(first, "Next", ["--status", "todo", "--priority", "low"]);
    const listing = await rpc<Listing>("tasks", { captainId: first });
    expect(listing.tasks).toEqual([
      expect.objectContaining({ key: todo, status: "todo" }),
      expect.objectContaining({ key: backlog, status: "backlog" }),
    ]);
    expect(listing.total).toBe(2);
    expect(await listed(first)).toEqual([todo, backlog]);
    expect(task(todo)?.priority).toBe("low");
    expect(task(backlog)?.priority).toBe("none");
  });

  test("create reads the brief from a file and refreshes the Captain's watched tasks read", async () => {
    const { host, first, create, invalidations, task } = await twoCaptains();
    const brief = join(mkdtempSync(join(host.root, "brief-")), "brief.md");
    writeFileSync(brief, "You are a crew thread for the Plugins Captain.\n\nDo the thing.\n");
    const before = invalidations().length;
    const key = await create(first, "From a file", ["--description-file", brief]);
    expect(task(key)?.description).toMatch(/Do the thing/u);
    expect(invalidations().slice(before)).toContain(crewTag(first));
  });

  test("create refuses a project outside the Captain's repos and creates nothing", async () => {
    const { host, first, as } = await twoCaptains();
    const count = host.tasks.tasks.length;
    const result = await as(first, ["create", "--project", "rampage", "--title", "x"]);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("RAMPAGE is not in this Captain's repos (BBPLUGINS)");
    expect(result.stderr).toContain("bb captain repo add <project> --tasks RAMPAGE");
    expect(host.tasks.tasks.length).toBe(count);
  });

  test("create refuses a crew thread", async () => {
    const { host, run, dispatch } = await twoCaptains();
    host.addTask("BBPLUGINS-1", { status: "todo" });
    const result = await run(
      ["create", "--project", "BBPLUGINS", "--title", "x"],
      await dispatch("BBPLUGINS-1"),
    );
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toMatch(/crew cannot create tasks/u);
  });

  test("a create Tasks answers after the deadline says to look for the task before a rerun", async () => {
    const { host, first, as, listed } = await twoCaptains();
    host.tasks.createTaskHangs = true;
    const result = await as(first, ["create", "--project", "BBPLUGINS", "--title", "Slow one"]);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("Tasks may still have created the task");
    expect(result.stderr).toContain('bb tasks list --search "Slow one"');
    expect(result.stderr).toContain("bb captain claim <key>");
    // Tasks made it, unowned; claim is the way back.
    expect(host.tasks.tasks.map((t) => t.title)).toContain("Slow one");
    expect(await listed(first)).toEqual([]);
  });

  test("a watched read refreshes for the Captain's own task, not for another Captain's", async () => {
    const { host, first, second, create, invalidations, task } = await twoCaptains();
    const [mine, theirs] = [await create(first, "Mine"), await create(second, "Theirs")];
    const stop = host.harness.behavior.experimental_watchRpc("tasks", {
      input: { captainId: first },
    });
    const refreshes = () => invalidations().filter((tag) => tag === crewTag(first)).length;
    const edit = (key: string) =>
      Object.assign(task(key)!, {
        status: "in_progress",
        updatedAt: new Date(Date.now() + 5_000).toISOString(),
      });
    await new Promise((resolve) => setTimeout(resolve, 120));
    const before = refreshes();
    edit(theirs);
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(refreshes()).toBe(before);
    edit(mine);
    await vi.waitFor(() => expect(refreshes()).toBeGreaterThan(before));
    stop();
  });
});

describe("dispatch", () => {
  test("a refused spawn leaves the task unowned", async () => {
    const { host, first, as, listed } = await twoCaptains();
    host.addTask("BBPLUGINS-1", { status: "todo" });
    host.spawn.mode = "refuse";
    expect((await as(first, ["dispatch", "BBPLUGINS-1", "--role", "Implement"])).exitCode).toBe(1);
    expect(await listed(first)).toEqual([]);
  });
});

describe("claim", () => {
  test("claims an existing task for the calling Captain only, and refuses an unknown key", async () => {
    const { host, first, second, as, listed } = await twoCaptains();
    host.addTask("BBPLUGINS-4", { status: "backlog" });
    expect(await listed(first)).toEqual([]);
    const claimed = await as(first, ["claim", "bbplugins-4"]);
    expect(claimed.exitCode).toBe(0);
    expect(claimed.stdout).toMatch(/^BBPLUGINS-4 {2}claimed/u);
    expect(await listed(first)).toEqual(["BBPLUGINS-4"]);
    expect(await listed(second)).toEqual([]);
    const refused = await as(first, ["claim", "BBPLUGINS-404"]);
    expect(refused.exitCode).toBe(1);
    expect(refused.stderr).toMatch(/no task BBPLUGINS-404/u);
  });

  test("dedupes keys after upper-casing, and prints a title on one line", async () => {
    const { host, first, as } = await twoCaptains();
    host.addTask("BBPLUGINS-4", { status: "backlog", title: "Two\nBBPLUGINS-9  claimed  lines" });
    expect((await as(first, ["claim", "bbplugins-4", "BBPLUGINS-4"])).stdout).toBe(
      "BBPLUGINS-4  claimed  Two BBPLUGINS-9  claimed  lines\n",
    );
  });

  test("release drops only this Captain's ownership", async () => {
    const { host, first, second, as, listed } = await twoCaptains();
    host.addTask("BBPLUGINS-4", { status: "backlog" });
    await as(first, ["claim", "BBPLUGINS-4"]);
    await as(second, ["claim", "BBPLUGINS-4"]);
    expect((await as(first, ["release", "bbplugins-4"])).stdout).toMatch(
      /^BBPLUGINS-4 {2}released/u,
    );
    expect(await listed(first)).toEqual([]);
    expect(await listed(second)).toEqual(["BBPLUGINS-4"]);
    expect((await as(first, ["release", "BBPLUGINS-4"])).stdout).toMatch(
      /^BBPLUGINS-4 {2}not owned/u,
    );
  });
});

describe("crew attached outside dispatch", () => {
  test.each(ATTACHED_CASES)(
    "%s (adopting=%s) on %s",
    async (trigger, adopting, key, threadId, preset, expectedRole) => {
      const { host, first, as, listed } = await twoCaptains();
      const task = host.addTask(key, { status: "in_progress" });
      host.addThread({ id: threadId, parentThreadId: first, status: "idle", createdAt: 500 });
      host.attach(task.id, threadId, preset);
      if (adopting) host.server.store.beginAdoption(threadId, first, task);
      if (trigger === "check") await host.server.check.pass();
      else {
        const told = await as(first, ["tell", key, "--message", "Hold on."]);
        expect(told.exitCode, told.stderr).toBe(0);
      }
      expect(host.server.store.crewRole(threadId)).toEqual(
        expectedRole === null ? null : expect.objectContaining({ role: expectedRole }),
      );
      expect(await listed(first)).toEqual(expectedRole === null ? [] : [key]);
    },
  );
});
