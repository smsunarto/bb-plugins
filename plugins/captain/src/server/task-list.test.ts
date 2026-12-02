import { describe, expect, test } from "vitest";
import { captainHost, newCaptain, type CaptainHost } from "../../test/test-host.ts";

type Listed = {
  ok: boolean;
  tasks: { key: string; status: string; priority: string; title: string; updatedAt: string }[];
  owners: string;
};

/** Two Captains sharing the bb-plugins Tasks project; Both also has rampage. */
async function twoCaptains() {
  const host = await captainHost();
  const plugins = await newCaptain(host);
  const both = await newCaptain(host, [
    "--name",
    "Both",
    "--repo",
    "bb-plugins",
    "--repo",
    "rampage",
  ]);
  /** A task owned by `owners`, as `bb captain create` records it. */
  const own = (key: string, owners: string[], overrides: Parameters<CaptainHost["addTask"]>[1]) => {
    const task = host.addTask(key, overrides);
    for (const captainId of owners) {
      host.server.store.recordTaskOwner({
        captainId,
        taskId: task.id,
        taskKey: key,
        source: "created",
        at: 0,
      });
    }
    return task;
  };
  const list = async (captainId: string, ...args: string[]) =>
    host.harness.behavior.runCli(["task", "list", ...args], { threadId: captainId });
  const listJson = async (captainId: string, ...args: string[]) => {
    const result = await list(captainId, ...args, "--json");
    expect(result.exitCode).toBe(0);
    return JSON.parse(result.stdout ?? "") as Listed;
  };
  return { host, plugins, both, own, list, listJson };
}

describe("bb captain task list", () => {
  test("each Captain lists only its own open tasks, filtered by status", async () => {
    const { host, plugins, both, own, list, listJson } = await twoCaptains();
    own("BBPLUGINS-1", [plugins], { status: "backlog", priority: "low", title: "Mine, later" });
    own("BBPLUGINS-2", [plugins], { status: "todo", priority: "high", title: "Mine, next" });
    own("BBPLUGINS-3", [plugins], { status: "in_progress", priority: "urgent" });
    own("BBPLUGINS-4", [plugins], { status: "done" });
    own("BBPLUGINS-5", [both], { status: "todo", title: "Theirs" });
    own("BBPLUGINS-6", [plugins, both], { status: "backlog", title: "Shared" });
    own("RAMPAGE-1", [both], { status: "backlog", priority: "medium" });
    // In the shared project but owned by neither Captain.
    host.addTask("BBPLUGINS-7", { status: "todo" });

    const mine = await listJson(plugins, "--status", "backlog,todo");
    expect(mine.tasks.map((task) => task.key)).toEqual([
      "BBPLUGINS-2",
      "BBPLUGINS-1",
      "BBPLUGINS-6",
    ]);
    expect(mine.tasks[0]).toMatchObject({
      key: "BBPLUGINS-2",
      status: "todo",
      priority: "high",
      title: "Mine, next",
    });
    expect(mine).toMatchObject({ ok: true, owners: "ready" });

    const theirs = await listJson(both, "--status", "backlog,todo");
    expect(theirs.tasks.map((task) => task.key)).toEqual([
      "BBPLUGINS-5",
      "RAMPAGE-1",
      "BBPLUGINS-6",
    ]);

    // No --status lists every open status, still only its own.
    const open = await listJson(plugins);
    expect(open.tasks.map((task) => task.key)).toEqual([
      "BBPLUGINS-3",
      "BBPLUGINS-2",
      "BBPLUGINS-1",
      "BBPLUGINS-6",
    ]);

    const text = await list(plugins, "--status", "todo");
    expect(text.exitCode).toBe(0);
    expect(text.stdout).toBe("BBPLUGINS-2  todo  high  Mine, next\n");

    const none = await list(both, "--status", "in_review");
    expect(none.stdout).toBe("no in_review tasks\n");
  });

  test("an owned task past thousands of unowned ones in a shared project is listed", async () => {
    const { plugins, both, own, listJson } = await twoCaptains();
    for (let index = 1; index <= 2_000; index += 1) {
      own(`BBPLUGINS-${index}`, [both], { status: "todo" });
    }
    own("BBPLUGINS-2001", [plugins], { status: "todo" });
    const mine = await listJson(plugins, "--status", "todo");
    expect(mine.tasks.map((task) => task.key)).toEqual(["BBPLUGINS-2001"]);
    // More owned ids than one Tasks call takes are read in batches, none lost.
    const theirs = await listJson(both, "--status", "todo");
    expect(theirs.tasks).toHaveLength(2_000);
  });

  test("--json keeps the title exactly; text puts it on one line", async () => {
    const { plugins, own, list, listJson } = await twoCaptains();
    own("BBPLUGINS-1", [plugins], { status: "todo", title: "Fix\tspacing\nhere" });
    const listed = await listJson(plugins);
    expect(listed.tasks[0]?.title).toBe("Fix\tspacing\nhere");
    const text = await list(plugins);
    expect(text.stdout).toBe("BBPLUGINS-1  todo  none  Fix spacing here\n");
  });

  test("a failed Tasks read refuses rather than printing a partial list", async () => {
    const { host, plugins, own, list } = await twoCaptains();
    own("BBPLUGINS-1", [plugins], { status: "todo" });
    host.tasks.failing.add("listTasks");
    const result = await list(plugins, "--json");
    expect(result.exitCode).toBe(1);
    expect(JSON.parse(result.stdout ?? "")).toMatchObject({
      ok: false,
      error: { code: "refused" },
    });
  });

  test("refuses a status that is not open, and another Captain from a Captain thread", async () => {
    const { plugins, both, own, list } = await twoCaptains();
    own("BBPLUGINS-1", [both], { status: "todo" });
    const closed = await list(plugins, "--status", "todo,done");
    expect(closed.exitCode).toBe(1);
    expect(closed.stderr).toContain('"done" is not an open status');
    expect(closed.stderr).toContain("backlog,todo,in_progress,in_review");

    const other = await list(plugins, "--captain", both);
    expect(other.exitCode).toBe(1);
    expect(other.stderr).toContain(`${plugins} acts only for the Plugins Captain`);
    expect(other.stdout ?? "").not.toContain("BBPLUGINS-1");
  });
});
