// The plugin through bb's RPC semantics: strict JSON results, schema validation and refusals, as the page calls it.
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { describe, expect, it } from "vitest";
import type { WorkspaceSnapshot } from "./contract";
import { plain } from "../shared/plain";
import plugin from "./server";

function host() {
  const { bb, harness } = createFakePluginHost({ pluginId: "scott-workspace-test" });
  plugin(bb);
  return harness;
}

const newTask = {
  title: "Write the brief",
  status: "todo",
  priority: 0,
  tags: [],
  length: 60,
  notes: "",
  link: "",
};

describe("rpc", () => {
  it("answers an edit, which names no new task, as plain JSON", async () => {
    const fake = host();
    const created = (await fake.callRpc("run", { op: { kind: "createTask", task: newTask } })) as {
      taskId: string;
    };
    const edit = await fake.callRpc("run", {
      op: { kind: "updateTask", id: created.taskId, patch: { due: "2026-12-04" } },
    });
    expect(edit).toMatchObject({
      undo: [expect.objectContaining({ table: "tasks", id: created.taskId })],
    });
    expect(edit).not.toHaveProperty("taskId");
    const snap = (await fake.callRpc("snapshot", null)) as WorkspaceSnapshot;
    expect(snap.tasks.find((t) => t._id === created.taskId)?.due).toBe("2026-12-04");
  });

  it("takes the When picker's schedule once the page has made it plain JSON", async () => {
    const fake = host();
    const { taskId } = (await fake.callRpc("run", {
      op: { kind: "createTask", task: newTask },
    })) as {
      taskId: string;
    };
    // The picker leaves the length unset when the typed text names none. bb's server refuses that input
    // ("not a JSON value"); this fake host accepts it, so the test checks the plain form the page sends.
    const op = { kind: "schedule", id: taskId, day: "2026-12-04", time: null, length: undefined };
    const input = plain({ op });
    expect(Object.keys(input.op)).not.toContain("length");
    await fake.callRpc("run", input);
    const snap = (await fake.callRpc("snapshot", null)) as WorkspaceSnapshot;
    expect(snap.tasks.find((t) => t._id === taskId)?.day).toBe("2026-12-04");
  });

  it("undoes a bulk edit through restore", async () => {
    const fake = host();
    const { taskId } = (await fake.callRpc("run", {
      op: { kind: "createTask", task: newTask },
    })) as { taskId: string };
    const done = (await fake.callRpc("batch", {
      ops: [{ kind: "setStatus", ids: [taskId], status: "done" }],
    })) as {
      undo: unknown[];
    };
    await fake.callRpc("restore", { entries: done.undo });
    const snap = (await fake.callRpc("snapshot", null)) as WorkspaceSnapshot;
    expect(snap.tasks.find((t) => t._id === taskId)?.status).toBe("todo");
  });

  it("refuses a new task with a calendar time", async () => {
    const fake = host();
    await expect(
      fake.callRpc("run", {
        op: { kind: "createTask", task: newTask, day: "2026-12-04", time: 540 },
      }),
    ).rejects.toThrow();
  });
});
