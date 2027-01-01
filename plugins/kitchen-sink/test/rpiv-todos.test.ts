import { expect, test } from "vite-plus/test";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { createTodoReader, todoArgsFromEvent } from "../src/server/lib/rpiv-todos.ts";
import { replayTodoArgs } from "../src/server/lib/rpiv-todo-replay.ts";

type Event = Parameters<typeof todoArgsFromEvent>[0];
function pageOf(
  rows: Event[],
  input: {
    afterSeq?: number | string;
    beforeSeq?: number | string;
    limit?: number | string;
    order?: "asc" | "desc";
  },
) {
  const selected = rows.filter(
    (row) => row.seq > Number(input.afterSeq ?? 0) && row.seq < Number(input.beforeSeq ?? Infinity),
  );
  return (input.order === "desc" ? selected.reverse() : selected).slice(
    0,
    Number(input.limit ?? 100),
  );
}
function event(seq: number, args: Record<string, unknown>, extra = {}): Event {
  return {
    id: String(seq),
    scope: { kind: "thread" },
    threadId: "t1",
    seq,
    createdAt: seq,
    type: "item/completed",
    data: {
      providerThreadId: "provider-t1",
      item: {
        id: String(seq),
        type: "toolCall",
        tool: "todo",
        status: "completed",
        arguments: args,
        ...extra,
      },
    },
  };
}

function clearEvent(seq: number, status = "completed"): Event {
  return {
    id: String(seq),
    scope: { kind: "thread" },
    threadId: "t1",
    seq,
    createdAt: seq,
    type: "system/operation",
    data: { operation: "context_clear", operationId: "clear1", status, message: "Clear context" },
  };
}

test("completed context clears reset task ids in both cold and incremental reads", async () => {
  const rows = [event(1, { action: "create", subject: "Old task" }), clearEvent(2, "failed")];
  const { bb, harness } = createFakePluginHost({
    pluginId: "kitchen-sink",
    sdk: {
      threads: { events: { list: async (input) => pageOf(rows, input) } },
    },
  });
  const warm = createTodoReader(bb);
  expect((await warm.read("t1")).items[0]?.text).toBe("Old task");
  rows.push(
    clearEvent(3),
    event(4, { action: "create", subject: "Fresh task" }),
    event(5, { action: "update", id: 1, status: "completed" }),
  );
  const expected = [{ id: "1", text: "Fresh task", status: "completed" }] satisfies Awaited<
    ReturnType<ReturnType<typeof createTodoReader>["read"]>
  >["items"];
  expect((await warm.read("t1")).items).toEqual(expected);
  expect((await createTodoReader(bb).read("t1")).items).toEqual(expected);
  await harness.lifecycle.dispose();
});

test("replays create, update, delete and clear without shifting ids for invalid calls", () => {
  const state = replayTodoArgs([
    { action: "create", subject: "First", activeForm: "Working" },
    { action: "create", subject: "Rejected", blockedBy: [99] },
    { action: "create", subject: "Second", blockedBy: [1] },
    { action: "update", id: 1, status: "in_progress" },
    { action: "update", id: 2, addBlockedBy: [2] },
    { action: "delete", id: 2 },
    { action: "update", id: 2, status: "pending" },
  ]);
  expect(state.tasks.map(({ id, status }) => ({ id, status }))).toEqual([
    { id: 1, status: "in_progress" },
    { id: 2, status: "deleted" },
  ]);
  expect(
    replayTodoArgs([{ action: "clear" }, { action: "create", subject: "New" }], state),
  ).toEqual({ tasks: [{ id: 1, subject: "New", status: "pending" }], nextId: 2 });
});

test("skips pending, failed and error results, including structured tool errors", () => {
  for (const extra of [
    { status: "pending" },
    { status: "failed" },
    { error: "failed" },
    { result: "Error: rejected" },
    { result: { isError: true } },
    { tool: "other" },
  ])
    expect(todoArgsFromEvent(event(1, { action: "create", subject: "Wrong" }, extra))).toBeNull();
});

test("reads completed events in ascending pages, coalesces requests and resumes from its cursor", async () => {
  const rows = Array.from({ length: 101 }, (_, i) =>
    event(i + 1, i === 0 ? { action: "create", subject: "First" } : { action: "list" }),
  );
  const { bb, harness } = createFakePluginHost({
    pluginId: "kitchen-sink",
    sdk: {
      threads: {
        events: {
          list: async (input) => {
            expect(input.types).toEqual(["item/completed", "system/operation"]);
            return pageOf(rows, input);
          },
        },
      },
    },
  });
  const reader = createTodoReader(bb);
  const [a, b] = await Promise.all([reader.read("t1"), reader.read("t1")]);
  expect(a).toEqual(b);
  expect(a).toEqual({ items: [{ id: "1", text: "First", status: "pending" }], truncated: false });
  // Two cold pages, then the coalesced re-read validates its anchor and reads
  // new events in one call.
  expect(harness.sdk.callsTo("threads.events.list")).toHaveLength(3);
  rows.push(event(102, { action: "update", id: 1, status: "completed" }));
  expect((await reader.read("t1")).items[0]?.status).toBe("completed");
  expect(harness.sdk.callsTo("threads.events.list")).toHaveLength(4);
  await harness.lifecycle.dispose();
});
