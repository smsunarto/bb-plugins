import { test, expect } from "vitest";
import {
  clip,
  readPage,
  redact,
  sessionSummary,
  commandLabel,
  itemAction,
} from "../src/server/activities.ts";
import { formatLinear } from "../src/server/format-linear.ts";
const from = { turnState: "open" as const, turnMessage: null, turnId: null, cursorSeq: 0 };
test("strips bb blocks and directives only outside examples", () => {
  const example = "~~~~md\n```ui\n::source-control\n```\n~~~~";
  expect(
    formatLinear(
      " \nDone\n::source-control\n::source-control{}\n::source-control-landed{}\n::browser-preview{}\n\n\n````ui\n```\nprivate\n````\n~~~app\nprivate\n~~~\n" +
        example,
    ),
  ).toBe("Done\n\n" + example);
  expect(
    formatLinear(
      redact('```ui\nCard("Build",[Handoff("Fixed secretvalue")])\n```', ["secretvalue"]),
    ),
  ).toBe("Fixed [redacted]");
  expect(formatLinear('~~~app\nCard("Ready",[])')).toBe("Ready");
});
test("links and portable paths", () => {
  const url = "https://bb/projects/p/threads/thr_1";
  expect(
    formatLinear(
      "[a](file:///home/me/a) [b](https://x/home/me/a) @thread:thr_1 @thread:thr_2",
      url,
    ),
  ).toBe("`a` [b](https://x/home/me/a) [thr_1](" + url + ") `thr_2`");
  expect(
    formatLinear(
      "/home/me/git/r/src/a /Users/me/docs/b $BB_THREAD_STORAGE/c /home/me/.bb-machines/x/worktrees/y/r/src/d",
    ),
  ).toBe("src/a docs/b c src/d");
});
test("clipping closes fences inside the budget", () => {
  for (const fence of ["```", "~~~~"]) {
    const input = "Hi\n" + fence + "js\n" + "x".repeat(99);
    for (let max = 0; max < 100; max++) expect(clip(input, max).length).toBeLessThanOrEqual(max);
    expect(clip(input, 32).endsWith("\n" + fence + "\n…")).toBe(true);
  }
  expect(clip("one two three four", 16)).toBe("one two three…");
});
test("short labels, quiet reads and bounded reasoning", () => {
  const step = (item: unknown) =>
    readPage([{ type: "item/completed", data: { item }, seq: 1 }], from, ["known-secret"]).step;
  for (const type of ["fileRead", "search", "fileChange"]) {
    const path = "/tmp/repo/src/a",
      item = { type, path, changes: [{ path }], query: "test", workspaceRoot: "/tmp/repo" };
    expect(step(item)).toMatchObject({
      ephemeral: type !== "fileChange",
      content: { parameter: type === "search" ? "test in src/a" : "src/a" },
    });
    expect(step({ ...item, status: "failed" })?.ephemeral).toBe(false);
  }
  expect(step({ type: "commandExecution", command: "cd dir && bunx tsc --noEmit" })).toMatchObject({
    ephemeral: false,
    content: { parameter: "bunx tsc" },
  });
  expect(commandLabel("bb plugin list && gh pr list && sqlite3 db")).toBe(
    "bb plugin, gh pr, sqlite3",
  );
  expect(commandLabel("playwright test; agent-browser open")).toBe(
    "playwright test, agent-browser open",
  );
  const tool = { type: "toolCall", tool: "mcp_bb-bridge_bb_call_tool" };
  expect(itemAction(tool, true)?.parameter).toBe("bb bridge bb call tool");
  expect(itemAction({ ...tool, presentation: { label: "Checking CI" } }, true)?.parameter).toBe(
    "Checking CI",
  );
  const thought = step({
    type: "reasoning",
    summary: ["known-secret\n::source-control\n" + "word ".repeat(150)],
    content: ["hidden"],
  })?.content;
  expect(thought).toMatchObject({
    type: "thought",
    body: expect.stringMatching(/^\[redacted\]\n(word )*word…$/),
  });
  if (thought?.type === "thought") expect(thought.body.length).toBeLessThanOrEqual(600);
});
test("session summaries stay single-line and short", () => {
  const result = sessionSummary(
    { issueIdentifier: "ENG-1", issueTitle: "A\n" + "b".repeat(300) },
    [],
  );
  expect(result).toMatch(/^ENG-1: A b+…$/);
  expect(result.length).toBeLessThanOrEqual(255);
});
test("a visible note covers its own empty turn only", () => {
  const end = (seq: number) => ({ seq, type: "turn/completed", data: { status: "completed" } });
  expect(readPage([end(3)], { ...from, noteSeq: 2 }, []).final).toBeNull();
  expect(readPage([end(3), end(5)], { ...from, noteSeq: 2 }, []).final?.key).toBe("turn:5");
  expect(readPage([end(1)], { ...from, noteSeq: 2 }, []).final?.key).toBe("turn:1");
  expect(
    readPage([end(3)], { ...from, noteSeq: 2, turnMessage: "Done" }, []).final?.body,
  ).toContain("Done");
});
