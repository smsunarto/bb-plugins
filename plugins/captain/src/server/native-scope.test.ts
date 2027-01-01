import { expect, test } from "vite-plus/test";
import { v2Session } from "../../test/tasks-v2-fake.ts";

const children = Array.from({ length: 500 }, (_, i) => "thr_" + i);

test("crew snapshots deduplicate ids and retain the last of 501 distinct children", async () => {
  const { v2, tasks } = await v2Session();
  const read = tasks.nativeCrew!;
  expect(await read([...children, ...children])).toEqual({ rows: [], complete: true });
  expect(v2.callsOf("v2CrewSnapshot")).toHaveLength(1);
  expect(await read([...children, "thr_a", "thr_a"])).toMatchObject({
    rows: [{ threadId: "thr_a" }],
    complete: true,
  });
  expect(v2.callsOf("v2CrewSnapshot")).toHaveLength(3);
});
