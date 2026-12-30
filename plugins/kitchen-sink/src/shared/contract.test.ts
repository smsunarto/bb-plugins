import { expect, test } from "vite-plus/test";
import { z } from "zod";
import { workspaceChangedSignalSchema } from "./contract.ts";

test("the signal check without zod accepts what the zod schema of its shape accepts", () => {
  const schema = z.strictObject({
    threadId: z.string().min(1),
    parentThreadId: z.string().min(1).nullable(),
    reason: z.literal("idle"),
  });
  const good = { threadId: "thr_a", parentThreadId: null, reason: "idle" };
  const payloads: [unknown, boolean][] = [
    [good, true],
    [{ ...good, parentThreadId: "thr_b" }, true],
    [{ ...good, parentThreadId: "" }, false],
    [{ threadId: "thr_a", reason: "idle" }, false],
    [{ ...good, threadId: "" }, false],
    [{ ...good, threadId: 1 }, false],
    [{ ...good, reason: "active" }, false],
    [{ ...good, extra: true }, false],
    [[], false],
    [null, false],
    [undefined, false],
    ["idle", false],
  ];
  for (const [payload, accepted] of payloads) {
    const named = JSON.stringify(payload);
    expect([named, schema.safeParse(payload).success]).toEqual([named, accepted]);
    expect([named, workspaceChangedSignalSchema.safeParse(payload).success]).toEqual([
      named,
      accepted,
    ]);
  }
});
