// BBP-250 round 9 review: the reviewer's repros, in real tabs (testing/windows.ts), as of round 10's Undo on settled
// state: however many documents an undo puts back, the steps below accept its versions, and an undo pressed while a
// write waits for its reply runs once it has it.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { resetServer, settle, window } from "./testing/windows";

const make = (title: string, tags: string[] = []) => ({
  title,
  tags,
  notes: "",
  link: "",
  status: "todo" as const,
  priority: 0,
  length: 60,
});

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

for (const n of [999, 1000])
  it(`round 9, finding 1: undoes two renames of a tag on ${n} tasks`, async () => {
    // The reviewer's repro.
    const ws = resetServer();
    const tag = ws.tag({ kind: "create", name: "alpha", color: "var(--ansi-4)" }).id!;
    for (let i = 0; i < n; i++) ws.run({ kind: "createTask", task: make(`Task ${i}`, ["alpha"]) });
    const w = await window("A");
    for (const name of ["beta", "gamma"])
      expect((await w.data.tagAct({ kind: "update", id: tag, name })).error).toBeNull();
    const label = () => ws.snapshot().tags.find((x) => x._id === tag)?.name;
    expect(label()).toBe("gamma");
    expect(await w.data.undo()).toBe(true);
    expect(label()).toBe("beta");
    expect(await w.data.undo()).toBe(true);
    expect(label()).toBe("alpha");
  });

it("round 9, finding 1, as of round 13: a press during a held write does nothing; then three 400-task undos and its own", async () => {
  const ws = resetServer();
  const id = ws.run({ kind: "createTask", task: make("Held") }).taskId!;
  const ids = Array.from(
    { length: 400 },
    (_, i) => ws.run({ kind: "createTask", task: make(`Other ${i}`) }).taskId!,
  );
  const w = await window("A");
  w.mode = "holdReply";
  const p = w.data.act({ kind: "setPriority", ids: [id], priority: 2 });
  await settle();
  w.mode = "online";
  await w.data.act({ kind: "setStatus", ids: [id], status: "done" });
  expect(await w.data.undo()).toBe(false);
  expect(ws.snapshot().tasks.find((x) => x._id === id)?.status).toBe("done");
  await w.release();
  await p;
  expect(await w.data.undo()).toBe(true);
  for (let i = 0; i < 3; i++) {
    await w.data.act({ kind: "setStatus", ids, status: "done" });
    expect(await w.data.undo()).toBe(true);
  }
  expect(await w.data.undo()).toBe(true);
  expect(ws.snapshot().tasks.find((x) => x._id === id)).toMatchObject({
    priority: 0,
    status: "todo",
  });
});
