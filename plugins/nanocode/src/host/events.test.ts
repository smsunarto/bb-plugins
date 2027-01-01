import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import { threadDeltaSchema, type ThreadDelta } from "@get-bb/plugin-sdk/provider-bridge";
import { eventStream, usageMeter } from "./events.ts";

function decoder() {
  const deltas: ThreadDelta[] = [];
  const usage = usageMeter();
  const stream = eventStream({
    cwd: "/project",
    tools: new Map(),
    emit: (...items) => deltas.push(...items),
    onSession() {},
    onUsage: (counts) => deltas.push(usage(counts)),
  });
  return {
    deltas,
    send(type: string, payload: object) {
      stream.line(JSON.stringify({ protocol_version: 1, type, payload }));
    },
    end() {
      assert.equal(stream.failure(0), undefined);
      stream.close("completed");
      for (const delta of deltas) threadDeltaSchema.parse(delta);
    },
  };
}

test("nested Code Mode commands retain nonzero exit status and patches identify each file", () => {
  const { send, deltas, end } = decoder();
  send("tool.call", { tool: "exec", call_id: "c", arguments: "run()" });
  send("tool.call", { tool: "exec_command", call_id: "c/code-1", arguments: { cmd: "false" } });
  send("tool.result", {
    call_id: "c/code-1",
    status: "completed",
    structured_result: { exit_code: 1, output: "x".repeat(90000) },
  });
  send("tool.result", { call_id: "c", status: "completed", result: "done" });
  send("tool.call", {
    tool: "apply_patch",
    call_id: "patch",
    arguments: [
      "*** Begin Patch",
      "*** Add File: hello world.md",
      "+new",
      "*** Update File: before.txt",
      "*** Move to: after.txt",
      "@@",
      "-old",
      "+new",
      "*** Delete File: deleted.txt",
      "*** End Patch",
    ].join("\n"),
  });
  send("tool.result", { call_id: "patch", status: "completed" });
  send("run.completed", {});
  end();
  const closed = deltas.filter((d) => d.kind === "item.close");
  assert.deepEqual(
    closed.map((d) => [d.item.type, d.status]),
    [
      ["command", "failed"],
      ["tool", "completed"],
      ["fileChange", "completed"],
    ],
  );
  const command = closed[0]?.item;
  assert.ok(command?.type === "command");
  assert.match(command.aggregatedOutput ?? "", /truncated/);
  assert.ok((command.aggregatedOutput?.length ?? 0) < 33000);
  const patch = closed[2]?.item;
  assert.ok(patch?.type === "fileChange");
  assert.deepEqual(patch.changes, [
    { path: "hello world.md", kind: "add", diff: "+new" },
    { path: "before.txt", kind: "update", movePath: "after.txt", diff: "@@\n-old\n+new" },
    { path: "deleted.txt", kind: "delete" },
  ]);
});
