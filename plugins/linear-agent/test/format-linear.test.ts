import { test, expect } from "vite-plus/test";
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
test("redacts full paths before shortening all local actions", () => {
  const secret = "demo1/demo2/demo3/demo4";
  for (const type of ["fileRead", "fileChange", "search"]) {
    for (const suffix of ["", "/a"]) {
      const path = "/home/test/" + secret + suffix;
      const item = { type, path, changes: [{ path }], query: "find" };
      const read = readPage([{ seq: 1, type: "item/completed", data: { item } }], from, [secret]);
      expect(read.step?.content).toMatchObject({
        parameter: (type === "search" ? "find in " : "") + "[redacted]" + suffix,
      });
    }
  }
});
test("quoted UI blocks disappear and truncation leaves a valid closing line", () => {
  for (const marker of ["~~~", "```"]) {
    for (const quote of ["", "> ", "> > "]) {
      const fence = quote + marker;
      expect(formatLinear(fence + "ui\n" + quote + 'Card("Title", [])\n' + fence)).toBe("Title");
      const code = fence + "js\n" + quote + "x".repeat(100) + "\n" + fence;
      expect(clip(code, 32)).toMatch(new RegExp("\n" + fence + "\n…$"));
      const short = fence + "\n" + quote + "x\n" + fence;
      for (const n of [short.length - 1, short.length + 1, short.length + 2]) {
        const cut = clip(short + "\nmore words", n);
        expect(cut.length).toBeLessThanOrEqual(n);
        expect(cut === "…" || cut.endsWith("\n" + fence + "\n…")).toBe(true);
      }
    }
  }
});
test("balanced destinations stop before adjacent mentions and local paths", () => {
  expect(formatLinear("[file](file:///home/me/git/project/src/(group)/index.ts)")).toBe("`file`");
  expect(formatLinear("[site](https://x/docs)@thread:thr_123")).toBe(
    "[site](https://x/docs)`thr_123`",
  );
  expect(formatLinear("[docs](https://example.org)/home/me/git/r/src/a")).toBe(
    "[docs](https://example.org)src/a",
  );
  const nested = "[docs](https://example.org/a(b(c))/home/me)";
  expect(formatLinear(nested + "@thread:thr_1")).toBe(nested + "`thr_1`");
});
test("stripped final messages supersede progress, preferring a current note if available", () => {
  const message = (seq: number, text: string) => ({
    seq,
    type: "item/completed",
    data: { item: { type: "agentMessage", text } },
  });
  const result = (last: string, note: string | null) =>
    JSON.parse(
      readPage(
        [
          message(1, "Checking the build"),
          message(2, last),
          { seq: 3, type: "turn/completed", data: { status: "completed" } },
        ],
        { ...from, note: (start, end) => (start <= 1 && 1 < end ? note : null) },
        [],
      ).final!.body,
    );
  expect(result("::source-control", null)).toEqual({
    type: "response",
    body: "No further updates from bb.",
  });
  expect(result("::source-control", "Tests passed")).toEqual({
    type: "response",
    body: "Tests passed",
  });
  expect(result("Build passed", "Tests passed")).toEqual({
    type: "response",
    body: "Build passed",
  });
});

test.each(["~~~", "```"])("quote exits close %s fences before the next line", (marker) => {
  const content = '\n> Card("Example",[])';
  const tail =
    "\n\nTests failed.\n::source-control\n" + marker + 'ui\nCard("Private",[])\n' + marker;
  for (const closer of ["", "\n> " + marker]) {
    const example = "> " + marker + "js" + content + closer;
    expect(formatLinear("> " + marker + "ui" + content + closer + tail)).toBe("Tests failed.");
    expect(formatLinear(example + tail)).toBe(example + "\n\nTests failed.");
    const prose = example + "\n\nTests failed. ";
    expect(clip(prose + "x".repeat(100), 96)).toBe(prose + "x".repeat(95 - prose.length) + "…");
  }
  expect(formatLinear("> > " + marker + "ui\n> > hidden\n> Tests failed.")).toBe("> Tests failed.");
  expect(
    formatLinear("> > " + marker + "js\n> > example\n> " + marker + "ui\n> hidden\n> " + marker),
  ).toBe("> > " + marker + "js\n> > example");
  expect(
    formatLinear("> " + marker + "ui\n> hidden\n>\n> still hidden\n> " + marker + "\nVisible"),
  ).toBe("Visible");
});

test.each(["~~~", "```"])("clipping preserves or omits the entire %s opening line", (marker) => {
  for (const n of [589, 588, 587]) {
    const before = "x".repeat(n) + "\n";
    const clipped = clip(before + "  " + marker + "js\n" + "y".repeat(200), 600);
    expect(clipped).toBe(before + "…");
    expect(clipped.length).toBeLessThanOrEqual(600);
  }
  const fits = "x".repeat(586) + "\n  " + marker + "js\n";
  expect(clip(fits + "y".repeat(200), 600)).toBe(fits + marker + "\n…");
  const long = "Header\n  " + marker + "typescript title=example";
  expect(clip(long + "\ntext", 18)).toBe("Header\n…");
});

test("the latest usable root message or session note answers the turn", () => {
  const msg = (seq: number, text: string) => ({
    seq,
    type: "item/completed",
    data: { item: { type: "agentMessage", text } },
  });
  const end = { seq: 5, type: "turn/completed", data: { status: "completed" } };
  const note = (start: number, until: number) => (start <= 3 && 3 < until ? "Build passed" : null);
  const progress = msg(1, "Checking the build");
  for (const input of [
    [],
    [progress],
    [progress, msg(4, "::source-control")],
    [msg(4, "Final report")],
    [progress, msg(4, "Final report")],
  ]) {
    const page = readPage([...input, end], { ...from, note }, []);
    expect(JSON.parse(page.final!.body)).toEqual({
      type: "response",
      body: input.at(-1)?.data.item.text === "Final report" ? "Final report" : "Build passed",
    });
    expect(page.turnMessageSeq).toBeNull();
  }
});
