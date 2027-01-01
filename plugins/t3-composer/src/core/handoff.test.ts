import type { ComposerMention } from "@get-bb/plugin-sdk/app";
import { describe, expect, it } from "vite-plus/test";
import { leadWithHandoff, restoreFollowUp } from "./handoff";
import { commandMentionTarget, mentionInRange } from "./mentions";

const command = commandMentionTarget(
  { name: "handoff", source: "command", origin: "builtin", argumentHint: null },
  "/",
);
const file = (from: number, to: number): ComposerMention => ({
  kind: "path",
  label: "a.ts",
  path: "a.ts",
  source: "workspace",
  entryKind: "file",
  from,
  to,
});
const thread = (to: number): ComposerMention => ({
  kind: "thread",
  label: "Source",
  threadId: "thr_1",
  from: 0,
  to,
});

describe("leadWithHandoff", () => {
  it("leaves a draft without the command alone", () => {
    expect(leadWithHandoff({ text: "ship it", mentions: [] })).toBeNull();
    expect(leadWithHandoff({ text: "run /handoff later", mentions: [] })).toBeNull();
    expect(leadWithHandoff({ text: "/handoffs", mentions: [] })).toBeNull();
  });

  it("makes a typed command that leads the draft bb's own", () => {
    expect(leadWithHandoff({ text: " /handoff go", mentions: [] })).toEqual({
      draft: { text: " /handoff go", mentions: [mentionInRange(command, 1, 9)] },
      followUp: null,
    });
  });

  it("moves a picked command to the front, and every other mention with its text", () => {
    const text = "fix @a.ts /handoff and @a.ts";
    const mentions = [file(4, 9), mentionInRange(command, 10, 18), file(23, 28)];
    const led = leadWithHandoff({ text, mentions })!;
    expect(led.draft.text).toBe("/handoff fix @a.ts  and @a.ts");
    expect(led.draft.mentions.map(({ from, to }) => led.draft.text.slice(from, to))).toEqual([
      "/handoff",
      "@a.ts",
      "@a.ts",
    ]);
    expect(led.followUp).toBeNull();
  });

  it("reports a follow-up whose leading whitespace bb would trim", () => {
    const mentions = [mentionInRange(command, 0, 8)];
    expect(leadWithHandoff({ text: "/handoff\n  go", mentions })?.followUp).toBe("\n  go");
  });
});

describe("restoreFollowUp", () => {
  it("puts the whitespace back in the draft bb opened for the thread", () => {
    const seeded = { text: "@Source\n\ngo @a.ts", mentions: [thread(7), file(12, 17)] };
    const restored = restoreFollowUp(seeded, "thr_1", "\n  go @a.ts")!;
    expect(restored.text).toBe("@Source\n\n\n  go @a.ts");
    expect(restored.mentions[1]).toMatchObject({ from: 15, to: 20 });
  });

  it("leaves any other draft alone", () => {
    const seeded = { text: "@Source\n\ngo", mentions: [thread(7)] };
    expect(restoreFollowUp(seeded, "thr_2", " go")).toBeNull();
    expect(restoreFollowUp({ ...seeded, text: "@Source\n\nelse" }, "thr_1", " go")).toBeNull();
    expect(restoreFollowUp({ text: "go", mentions: [] }, "thr_1", " go")).toBeNull();
  });
});
