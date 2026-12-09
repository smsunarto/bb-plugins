import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test, vi } from "vitest";
import { crewTag } from "../contract/rpc.ts";
import { captainHost, newCaptain, type CaptainHost } from "../../test/test-host.ts";

type Listing = { tasks: { key: string; status: string }[]; total: number };

/** Two Captains on one host that share the bb-plugins project. */
async function twoCaptains() {
  const host = await captainHost();
  const first = await newCaptain(host, ["--name", "Plugins", "--repo", "bb-plugins"]);
  const second = await newCaptain(host, ["--name", "Second", "--repo", "bb-plugins"]);
  const as = (captainId: string) => (argv: string[]) =>
    host.harness.behavior.runCli(argv, { threadId: captainId });
  const listed = async (captainId: string) =>
    ((await host.harness.behavior.callRpc("tasks", { captainId })) as Listing).tasks.map(
      (task) => task.key,
    );
  return { host, first, second, as, listed };
}

async function create(
  run: (argv: string[]) => ReturnType<CaptainHost["harness"]["behavior"]["runCli"]>,
  title: string,
  extra: string[] = [],
): Promise<string> {
  const result = await run([
    "create",
    "--project",
    "bbplugins",
    "--title",
    title,
    ...extra,
    "--json",
  ]);
  if (result.exitCode !== 0) throw new Error(`${result.stdout}${result.stderr}`);
  return (JSON.parse(result.stdout) as { results: { id: string }[] }).results[0]?.id ?? "";
}

describe("the Overview's tasks are the Captain's own", () => {
  test("two Captains sharing a project each list only the tasks they created or dispatched", async () => {
    const { host, first, second, as, listed } = await twoCaptains();
    const mine = await create(as(first), "First's task");
    const theirs = await create(as(second), "Second's task");
    // Made outside any Captain, then dispatched by the second: it becomes the second's.
    host.addTask("BBPLUGINS-9", { status: "todo" });
    const dispatched = await as(second)(["dispatch", "BBPLUGINS-9", "--role", "Implement"]);
    expect(dispatched.exitCode).toBe(0);
    // Made outside any Captain and never dispatched: nobody's.
    host.addTask("BBPLUGINS-10", { status: "todo" });

    expect(await listed(first)).toEqual([mine]);
    expect((await listed(second)).sort()).toEqual(["BBPLUGINS-9", theirs].sort());
  });

  test("a task created but not dispatched shows in backlog or todo", async () => {
    const { first, as, listed, host } = await twoCaptains();
    const backlog = await create(as(first), "Later");
    const todo = await create(as(first), "Next", ["--status", "todo", "--priority", "low"]);
    const listing = (await host.harness.behavior.callRpc("tasks", {
      captainId: first,
    })) as Listing;
    expect(listing.tasks).toEqual([
      expect.objectContaining({ key: todo, status: "todo" }),
      expect.objectContaining({ key: backlog, status: "backlog" }),
    ]);
    expect(listing.total).toBe(2);
    expect(await listed(first)).toEqual([todo, backlog]);
    expect(host.tasks.tasks.find((task) => task.key === todo)?.priority).toBe("low");
    expect(host.tasks.tasks.find((task) => task.key === backlog)?.priority).toBe("none");
  });

  test("create reads the brief from a file and refreshes the Captain's watched tasks read", async () => {
    const { host, first, as } = await twoCaptains();
    const dir = mkdtempSync(join(host.root, "brief-"));
    const brief = join(dir, "brief.md");
    writeFileSync(brief, "You are a crew thread for the Plugins Captain.\n\nDo the thing.\n");
    const before = host.harness.inspection.experimental_rpcInvalidations.flat().length;
    const key = await create(as(first), "From a file", ["--description-file", brief]);
    expect(host.tasks.tasks.find((task) => task.key === key)?.description).toMatch(/Do the thing/u);
    expect(host.harness.inspection.experimental_rpcInvalidations.flat().slice(before)).toContain(
      crewTag(first),
    );
  });

  test("create refuses a project outside the Captain's repos and creates nothing", async () => {
    const { host, first, as } = await twoCaptains();
    const count = host.tasks.tasks.length;
    const result = await as(first)(["create", "--project", "rampage", "--title", "x"]);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("RAMPAGE is not in this Captain's repos (BBPLUGINS)");
    expect(result.stderr).toContain("bb captain repo add <project> --tasks RAMPAGE");
    expect(host.tasks.tasks.length).toBe(count);
  });

  test("create refuses a crew thread", async () => {
    const { host, first, as } = await twoCaptains();
    host.addTask("BBPLUGINS-1", { status: "todo" });
    const dispatched = await as(first)([
      "dispatch",
      "BBPLUGINS-1",
      "--role",
      "Implement",
      "--json",
    ]);
    const crew = (JSON.parse(dispatched.stdout) as { results: { thread: string }[] }).results[0]
      ?.thread;
    const result = await host.harness.behavior.runCli(
      ["create", "--project", "BBPLUGINS", "--title", "x"],
      { threadId: crew ?? "" },
    );
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toMatch(/crew cannot create tasks/u);
  });

  test("a create Tasks answers after the deadline says to look for the task before a rerun", async () => {
    const { host, first, as, listed } = await twoCaptains();
    host.tasks.createTaskHangs = true;
    const result = await as(first)(["create", "--project", "BBPLUGINS", "--title", "Slow one"]);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("Tasks may still have created the task");
    expect(result.stderr).toContain('bb tasks list --search "Slow one"');
    expect(result.stderr).toContain("bb captain claim <key>");
    // Tasks made it, unowned; claim is the way back.
    expect(host.tasks.tasks.map((task) => task.title)).toContain("Slow one");
    expect(await listed(first)).toEqual([]);
  });

  test("a watched read refreshes for the Captain's own task, not for another Captain's", async () => {
    const { host, first, second, as } = await twoCaptains();
    const mine = await create(as(first), "Mine");
    const theirs = await create(as(second), "Theirs");
    const stop = host.harness.behavior.experimental_watchRpc("tasks", {
      input: { captainId: first },
    });
    const refreshes = () =>
      host.harness.inspection.experimental_rpcInvalidations
        .flat()
        .filter((tag) => tag === crewTag(first)).length;
    await new Promise((resolve) => setTimeout(resolve, 120));
    const before = refreshes();
    const edit = (key: string) => {
      const task = host.tasks.tasks.find((entry) => entry.key === key);
      if (task === undefined) throw new Error(`no ${key}`);
      task.status = "in_progress";
      task.updatedAt = new Date(Date.now() + 5_000).toISOString();
    };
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
    const result = await as(first)(["dispatch", "BBPLUGINS-1", "--role", "Implement"]);
    expect(result.exitCode).toBe(1);
    expect(await listed(first)).toEqual([]);
  });
});

describe("claim", () => {
  test("claims an existing task for the calling Captain only, and refuses an unknown key", async () => {
    const { host, first, second, as, listed } = await twoCaptains();
    host.addTask("BBPLUGINS-4", { status: "backlog" });
    expect(await listed(first)).toEqual([]);
    const claimed = await as(first)(["claim", "bbplugins-4"]);
    expect(claimed.exitCode).toBe(0);
    expect(claimed.stdout).toMatch(/^BBPLUGINS-4 {2}claimed/u);
    expect(await listed(first)).toEqual(["BBPLUGINS-4"]);
    expect(await listed(second)).toEqual([]);
    const refused = await as(first)(["claim", "BBPLUGINS-404"]);
    expect(refused.exitCode).toBe(1);
    expect(refused.stderr).toMatch(/no task BBPLUGINS-404/u);
  });

  test("dedupes keys after upper-casing, and prints a title on one line", async () => {
    const { host, first, as } = await twoCaptains();
    host.addTask("BBPLUGINS-4", { status: "backlog", title: "Two\nBBPLUGINS-9  claimed  lines" });
    const claimed = await as(first)(["claim", "bbplugins-4", "BBPLUGINS-4"]);
    expect(claimed.stdout).toBe("BBPLUGINS-4  claimed  Two BBPLUGINS-9  claimed  lines\n");
  });

  test("release drops only this Captain's ownership", async () => {
    const { host, first, second, as, listed } = await twoCaptains();
    host.addTask("BBPLUGINS-4", { status: "backlog" });
    await as(first)(["claim", "BBPLUGINS-4"]);
    await as(second)(["claim", "BBPLUGINS-4"]);
    const released = await as(first)(["release", "bbplugins-4"]);
    expect(released.stdout).toMatch(/^BBPLUGINS-4 {2}released/u);
    expect(await listed(first)).toEqual([]);
    expect(await listed(second)).toEqual(["BBPLUGINS-4"]);
    const again = await as(first)(["release", "BBPLUGINS-4"]);
    expect(again.stdout).toMatch(/^BBPLUGINS-4 {2}not owned/u);
  });
});

describe("crew attached outside dispatch", () => {
  test("a child the check adopts as crew makes its task the Captain's", async () => {
    const { host, first, listed } = await twoCaptains();
    const task = host.addTask("BBPLUGINS-77", { status: "in_progress" });
    host.addThread({ id: "thr_lost", parentThreadId: first, status: "idle", createdAt: 500 });
    host.attach(task.id, "thr_lost", "Review");
    await host.server.check.pass();
    expect(host.server.store.crewRole("thr_lost")).toMatchObject({ role: "review" });
    expect(await listed(first)).toEqual(["BBPLUGINS-77"]);
  });

  test("a child mid-adoption is left to the adoption, which records its task itself", async () => {
    const { host, first, listed } = await twoCaptains();
    const task = host.addTask("BBPLUGINS-78", { status: "in_progress" });
    host.addThread({ id: "thr_adopting", parentThreadId: first, status: "idle", createdAt: 500 });
    host.attach(task.id, "thr_adopting", "Review");
    host.server.store.beginAdoption("thr_adopting", first, task);
    await host.server.check.pass();
    expect(host.server.store.crewRole("thr_adopting")).toBeNull();
    expect(await listed(first)).toEqual([]);
  });

  test("telling a child attached outside dispatch backfills its role and makes its task the Captain's", async () => {
    const { host, first, as, listed } = await twoCaptains();
    const task = host.addTask("BBPLUGINS-79", { status: "in_progress" });
    host.addThread({ id: "thr_told", parentThreadId: first, status: "idle", createdAt: 500 });
    host.attach(task.id, "thr_told", "Implement");
    const told = await as(first)(["tell", "BBPLUGINS-79", "--message", "Please report status."]);
    expect(told.exitCode, told.stderr).toBe(0);
    expect(host.server.store.crewRole("thr_told")).toMatchObject({ role: "implement" });
    expect(await listed(first)).toEqual(["BBPLUGINS-79"]);
  });

  test("telling a child mid-adoption does not prematurely backfill its role or record task ownership", async () => {
    const { host, first, as, listed } = await twoCaptains();
    const task = host.addTask("BBPLUGINS-80", { status: "in_progress" });
    host.addThread({
      id: "thr_told_adopting",
      parentThreadId: first,
      status: "idle",
      createdAt: 500,
    });
    host.attach(task.id, "thr_told_adopting", "Implement");
    host.server.store.beginAdoption("thr_told_adopting", first, task);
    const told = await as(first)(["tell", "BBPLUGINS-80", "--message", "Hold on."]);
    expect(told.exitCode, told.stderr).toBe(0);
    expect(host.server.store.crewRole("thr_told_adopting")).toBeNull();
    expect(await listed(first)).toEqual([]);
  });
});
