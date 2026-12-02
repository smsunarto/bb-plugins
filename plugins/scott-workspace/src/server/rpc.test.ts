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

  it("holds every write to the same task limit, however its ops are split", async () => {
    const fake = host();
    const ids = Array.from({ length: 401 }, (_, i) => `t_${String(i).padStart(20, "0")}`);
    await expect(
      fake.callRpc("run", { op: { kind: "setPriority", ids, priority: 1 } }),
    ).rejects.toThrow();
    await expect(
      fake.callRpc("batch", {
        ops: ids.map((id) => ({ kind: "updateTask", id, patch: { priority: 1 } })),
      }),
    ).rejects.toThrow();
    await expect(
      fake.callRpc("batch", {
        ops: ids.slice(0, 400).map((id) => ({ kind: "updateTask", id, patch: { priority: 1 } })),
      }),
    ).resolves.toMatchObject({ undo: [] });
  });

  it("keeps the id the page chose for a new task, and refuses one already used", async () => {
    const fake = host();
    const id = "t_0123456789abcdef0123";
    const made = (await fake.callRpc("run", { op: { kind: "createTask", task: newTask, id } })) as {
      taskId: string;
    };
    expect(made.taskId).toBe(id);
    await expect(
      fake.callRpc("run", { op: { kind: "createTask", task: newTask, id } }),
    ).rejects.toThrow();
    await expect(
      fake.callRpc("run", { op: { kind: "createTask", task: newTask, id: "../etc" } }),
    ).rejects.toThrow();
  });

  it("takes tag and project colours only from the palette, restores included", async () => {
    const fake = host();
    const image = "url(https://example.com/x.png)";
    await expect(
      fake.callRpc("tag", { call: { kind: "create", name: "leak", color: image } }),
    ).rejects.toThrow();
    await expect(
      fake.callRpc("project", { call: { kind: "create", name: "Leak", color: image } }),
    ).rejects.toThrow();
    const made = (await fake.callRpc("tag", {
      call: { kind: "create", name: "ok", color: "var(--ansi-1)" },
    })) as { id: string };
    await expect(
      fake.callRpc("tag", { call: { kind: "update", id: made.id, color: image } }),
    ).rejects.toThrow();
    await expect(
      fake.callRpc("restore", {
        entries: [
          {
            table: "tags",
            id: made.id,
            before: { name: "ok", color: image, order: 0 },
            after: { name: "ok", color: "var(--ansi-1)", order: 0 },
          },
        ],
      }),
    ).rejects.toThrow();
  });
});
