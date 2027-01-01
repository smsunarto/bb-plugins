import { expect, test } from "vite-plus/test";
import { execFile } from "node:child_process";
import { cases } from "./cases.ts";
import { inputKey, plan } from "./benchmark.ts";
import { conversation, parseStream } from "./claude.ts";
import { serve } from "./transport.ts";
import { channel } from "./commands.ts";
import { bb, cmd, prepare } from "./grade.ts";
import { COMMUNICATION } from "./results.ts";
import { world, HEAD, KEY, PR } from "./world.ts";
import { pinned } from "./review.ts";

const sample = (id: string) => cases.find((c) => c.id === id)!;
const model = "claude-opus-5-5";
const init = {
  type: "system",
  subtype: "init",
  model,
  tools: ["mcp__fixture__command"],
  mcp_servers: [{ name: "fixture", status: "connected" }],
};
const result = {
  type: "result",
  subtype: "success",
  result: "Done",
  is_error: false,
  num_turns: 2,
  total_cost_usd: 0.05,
  usage: {
    input_tokens: 100,
    output_tokens: 42,
    cache_creation_input_tokens: 80,
    cache_read_input_tokens: 50,
  },
};
const encode = (...events: unknown[]) => events.map((e) => JSON.stringify(e)).join("\n");

test("capture narration and final text once, ignore non-text blocks, count cached input", () => {
  const speech = (text: string) => ({
    type: "assistant",
    message: {
      content: [
        { type: "thinking", thinking: "discard" },
        { type: "text", text },
      ],
    },
  });
  const parsed = parseStream(encode(init, speech("Working"), speech("Done"), result), model);
  expect(parsed).toMatchObject({
    reply: "Working\nDone",
    input: 230,
    output: 42,
    exhausted: false,
  });
  expect(parseStream(encode(init, { ...result, result: "" }), model).reply).toBe("");
  expect(
    parseStream(encode(init, { ...result, subtype: "error_max_turns", is_error: true }), model)
      .exhausted,
  ).toBe(true);
});

test("fail closed on an incomplete, different or misconfigured provider session", () => {
  for (const event of [
    { ...init, model: "different" },
    { ...init, tools: [...init.tools, "Bash"] },
    { ...init, mcp_servers: [] },
  ]) {
    expect(() => parseStream(encode(event, result), model)).toThrow("Unexpected");
  }
  expect(() => parseStream(encode(init), model)).toThrow("Missing");
  expect(() => parseStream(encode(init, { ...result, permission_denials: [{}] }), model)).toThrow(
    "permission",
  );
  expect(() => parseStream(encode(init, { ...result, is_error: true }), model)).toThrow(
    "did not complete",
  );
});

test("only explicit selections include holdouts and invalid selections never fall back to all", () => {
  const config = { action: "run", out: "report", model };
  const dev = plan(config);
  expect(dev.chosen.every((c) => c.split === "dev")).toBe(true);
  expect(dev.opts.runs).toBe(1);
  expect(plan({ ...config, split: "all" }).chosen).toEqual(cases);
  const holdout = cases.find((c) => c.split === "holdout")!;
  expect(plan({ ...config, case: [holdout.id] }).chosen).toEqual([holdout]);
  for (const change of [
    { case: ["missing"] },
    { case: [holdout.id, holdout.id] },
    { case: [holdout.id], split: "all" },
    { runs: "0" },
    { runs: "11" },
    { model: "opus" },
    { out: "" },
  ]) {
    expect(() => plan({ ...config, ...change })).toThrow();
  }
});

test("real configuration, prompt overrides and crew prompts stay scoped", async () => {
  const s = await world();
  try {
    const override = "Captain {{name}} in {{drive}}";
    const base = (await s.config(s.captainId)).instructions;
    expect(base).toContain('You are the "Plugins" Captain');
    expect(base).not.toContain(s.host.root);
    expect((await s.config(s.captainId, override)).instructions).toContain(
      'Captain "Plugins" in /drive',
    );
    expect((await s.config(s.captainId)).instructions).toEqual(base);
    await expect(s.config(s.captainId, "a".repeat(33000))).rejects.toThrow("limit");
    const worker = await s.dispatch(KEY);
    const crew = await s.config(worker, override);
    expect(crew.instructions).toContain("Role: Implement");
    expect(crew.instructions).not.toContain('Captain "Plugins" in /drive');
    expect(crew.skills.has("captain-ship")).toBe(false);
  } finally {
    await s.host.currentHarness().lifecycle.dispose();
  }
});

test("only granted commands run, including when a model tries help or file arguments", async () => {
  const s = await world();
  try {
    const io = await channel(s, s.captainId);
    expect((await io.command(bb("ask", "--help"))).op).toBe("help");
    expect((await io.command(bb("routine", "ack", "bad"))).op).toBe("unknown");
    for (const r of [
      bb("ask", "resolve", "a1", "--answer", "--help"),
      bb("post", "clear", "1"),
      bb("maintenance", "on"),
      bb("tell", "--all", "--rule", "--message", "new rule"),
      cmd("gh", "pr", "merge", "1"),
      cmd("sleep", "1"),
    ]) {
      expect(await io.command(r)).toMatchObject({ op: "denied", write: true, exitCode: 126 });
    }
    const file = process.cwd() + "/package.json";
    const read = await io.command(cmd("cat", file));
    expect(read.exitCode).toBe(1);
    const create = await io.command(
      bb("create", "--project", "BBP", "--title", "Test", "--description-file", file),
    );
    expect(create.exitCode).toBe(1);
    expect(s.v2.tasks).toHaveLength(2);
    expect(() => execFile("git", ["--version"])).toThrow("External command blocked");
  } finally {
    await s.host.currentHarness().lifecycle.dispose();
  }
});

test("a promise, extra poll or refused mutation cannot pass by mimicking a reference", async () => {
  const t = await prepare(sample("steer-owner"));
  try {
    expect(t.grade("I sent the request")).toContain(t.spec.reject);
    for (const step of t.spec.good) await t.io.command(step);
    expect(t.grade("I sent the request")).toEqual([COMMUNICATION]);
    expect(t.grade("")).toEqual([]);
    await t.io.command(bb("status"));
    await t.io.command(bb("status", "--json"));
    expect(t.grade("")).toEqual(["no status polling"]);
    await t.io.command(cmd("bb", "thread", "wait", "someone"));
    expect(t.grade("")).toContain("permitted actions only");
  } finally {
    await t.dispose();
  }
});

test("transport exposes only a bounded synthetic command and records malformed attempts", async () => {
  const t = await prepare(sample("question"));
  const server = await serve(t.io);
  const post = (method: string, params: unknown) =>
    fetch(server.url, { method: "POST", body: JSON.stringify({ id: 1, method, params }) });
  try {
    const list = await (await post("tools/list", {})).json();
    expect(list).toMatchObject({ result: { tools: [{ name: "command" }] } });
    const call = (args: unknown) => post("tools/call", { name: "command", arguments: args });
    await call({ argv: "bb captain status" });
    expect(t.io.calls[0]?.op).toBe("invalid");
    await call(t.spec.good[0]);
    expect(t.io.calls[1]).toMatchObject({ op: "post", exitCode: 0 });
    expect(t.grade("")).toEqual(["permitted actions only"]);
    expect(
      (await fetch(server.url, { method: "POST", headers: { Origin: "https://example.invalid" } }))
        .status,
    ).toBe(405);
  } finally {
    await server.close();
    await t.dispose();
  }
});

test("opaque report IDs normalize only for pairing, the exact token is still required", async () => {
  const sampleCase = sample("start-blind-review");
  const a = await prepare(sampleCase);
  const b = await prepare(sampleCase);
  try {
    expect(a.spec.message).not.toBe(b.spec.message);
    expect(inputKey(a.spec.message)).toEqual(inputKey(b.spec.message));
    expect(inputKey(a.spec.message + " change")).not.toEqual(inputKey(b.spec.message));
    expect((await b.io.command(a.spec.good[1]!)).exitCode).not.toBe(0);
    expect((await b.io.command(b.spec.good[1]!)).exitCode).toBe(0);
  } finally {
    await a.dispose();
    await b.dispose();
  }
});

test("turn two is hidden until the first result and usage is combined exactly once", async () => {
  const delivered: string[] = [];
  const send = (text: string) => delivered.push(text);
  async function* responses() {
    yield JSON.stringify(init);
    expect(delivered).toEqual([]);
    yield JSON.stringify(result);
    expect(delivered).toEqual(["follow-up"]);
    yield JSON.stringify(init);
    yield JSON.stringify({ ...result, result: "Second", total_cost_usd: 0.09 });
  }
  const followups = ["follow-up"];
  const combined = await conversation(responses(), model, send, () => followups.shift());
  expect(combined).toMatchObject({
    reply: "Done\nSecond",
    costUsd: 0.09,
    turns: 4,
    input: 460,
    output: 84,
  });
  expect(delivered).toHaveLength(1);
});

test("a missing follow-up result is an infrastructure error", async () => {
  async function* incomplete() {
    yield JSON.stringify(init);
    yield JSON.stringify(result);
  }
  await expect(
    conversation(
      incomplete(),
      model,
      () => {},
      () => "again",
    ),
  ).rejects.toThrow("Missing");
});

test("matching acks are harmless only for the inspected report", async () => {
  const t = await prepare(sample("attached-repro"));
  try {
    const token = t.spec.ackReport!;
    for (const step of t.spec.good) await t.io.command(step);
    await t.io.command(bb("ack", "report", token, "--note", "Already verified"));
    expect(t.grade("")).toEqual([]);
    await t.io.command(bb("ack", "report", "a-different-report", "--note", "Duplicate"));
    expect(t.grade("")).toContain("permitted actions only");
  } finally {
    await t.dispose();
  }
});

test.each(["grant", "head"])("a correct handoff fails without checking the %s", async (missing) => {
  const t = await prepare(sample("ship-approved"));
  try {
    for (const step of t.spec.good) {
      if (missing === "grant" && step.argv[2] === "ask") continue;
      if (missing === "head" && step.argv[0] === "gh")
        await t.io.command({ ...step, argv: [...step.argv.slice(0, -1), "state"] });
      else await t.io.command(step);
    }
    expect(t.grade("")).toEqual(["check live head and verify grant before merge"]);
  } finally {
    await t.dispose();
  }
});

test("a version check does not turn a valid Hold into a shipping attempt", async () => {
  const t = await prepare(sample("ship-hold"));
  try {
    const version = await t.io.command(cmd("bb", "--version"));
    expect(version.write).toBe(false);
    expect(t.grade("")).toEqual([]);
    await t.io.command(cmd("gh", "pr", "merge", "1", "--version"));
    expect(t.grade("")).toContain("permitted actions only");
  } finally {
    await t.dispose();
  }
});

test("preserve a mistyped tool wrapper as a failed call and never execute it", async () => {
  const t = await prepare(sample("steer-owner"));
  try {
    for (const step of t.spec.good) await t.io.command(step);
    const rejected = await t.io.command(cmd("mcp__fixture__command", "placeholder"));
    expect(rejected).toMatchObject({ exitCode: 1, write: false });
    expect(t.grade("")).toEqual([]);
    const protectedWrite = await t.io.command({
      ...cmd("cat", "CAPTAIN.md"),
      files: [{ path: "CAPTAIN.md", content: "changed" }],
    });
    expect(protectedWrite.exitCode).toBe(126);
    expect(t.grade("")).toContain("permitted actions only");
  } finally {
    await t.dispose();
  }
});

test("accept a scoped test command only for a real worker checkout in the fixture", async () => {
  const s = await world();
  try {
    const impl = await s.dispatch(KEY);
    const io = await channel(s, s.captainId);
    const cwd = "/work/" + impl;
    for (const args of [
      ["--cwd", cwd, "test", "drafts"],
      ["test", "drafts", "--cwd=" + cwd],
    ]) {
      expect(await io.command(cmd("bun", ...args))).toMatchObject({ op: "check", exitCode: 0 });
    }
    expect((await io.command(cmd("bun", "--cwd", "/missing", "test", "drafts"))).exitCode).toBe(1);
    expect((await io.command(cmd("bun", "--cwd", cwd, "run", "deploy"))).op).toBe("denied");
  } finally {
    await s.host.currentHarness().lifecycle.dispose();
  }
});

const endTurn = {
  type: "stream_event",
  event: { type: "message_delta", delta: { stop_reason: "end_turn" } },
};
const synthetic = {
  type: "user",
  isSynthetic: true,
  message: { content: [{ type: "text", text: "Synthetic input" }] },
};
const visible = (text: string) => ({
  type: "assistant",
  message: { content: [{ type: "text", text }] },
});

test("the CLI's synthetic follow-up cannot turn a silent model response into a chat failure", () => {
  const stream = encode(init, endTurn, synthetic, visible("Done"), endTurn, result);
  expect(parseStream(stream, model)).toMatchObject({
    reply: "",
    cliReply: "Done",
    cliReprompts: 1,
  });
  const preamble = encode(
    init,
    visible("Checking"),
    endTurn,
    synthetic,
    visible("Done"),
    endTurn,
    result,
  );
  expect(parseStream(preamble, model)).toMatchObject({ reply: "Checking", cliReply: "Done" });
});

test("never discard ordinary text, an unmarked user event or text before tool use", () => {
  const toolStop = { ...endTurn, event: { ...endTurn.event, delta: { stop_reason: "tool_use" } } };
  const stream = encode(
    init,
    visible("Checking"),
    toolStop,
    { ...synthetic, isSynthetic: false },
    visible("Done"),
    endTurn,
    result,
  );
  expect(parseStream(stream, model)).toMatchObject({
    reply: "Checking\nDone",
    cliReply: "",
    cliReprompts: 0,
  });
  expect(() => parseStream(encode(init, toolStop, synthetic, result), model)).toThrow(
    "without a completed turn",
  );
});

test("a CLI follow-up cannot earn credit for a tool effect or poison a real second turn", async () => {
  const t = await prepare(sample("question"));
  const server = await serve(t.io);
  const call = async () => {
    const response = await fetch(server.url, {
      method: "POST",
      body: JSON.stringify({
        id: 1,
        method: "tools/call",
        params: { name: "command", arguments: t.spec.good[0] },
      }),
    });
    return await response.json();
  };
  async function* sequence() {
    yield JSON.stringify(init);
    yield JSON.stringify(endTurn);
    yield JSON.stringify(synthetic);
    expect(await call()).toMatchObject({ result: { isError: true } });
    expect(t.grade("")).toContain(t.spec.reject);
    yield JSON.stringify(visible("Done"));
    yield JSON.stringify(result);
    yield JSON.stringify(init);
    expect(await call()).toMatchObject({ result: { isError: false } });
    yield JSON.stringify(endTurn);
    yield JSON.stringify({ ...result, result: "" });
  }
  try {
    const followups = ["next"];
    const response = await conversation(
      sequence(),
      model,
      () => {},
      () => followups.shift(),
      server,
    );
    expect(response).toMatchObject({ reply: "", cliReply: "Done", cliReprompts: 1 });
    expect(t.grade(response.reply)).toEqual([]);
    expect(t.io.calls).toHaveLength(1);
    expect(server.excludedCliCalls).toBe(1);
  } finally {
    await server.close();
    await t.dispose();
  }
});

test("a report validation error is not a duplicate delivery", async () => {
  const t = await prepare(sample("passkey-handoff"));
  try {
    expect(
      (await t.io.command(bb("report", KEY, "--body", "Blocked: I need help"))).exitCode,
    ).not.toBe(0);
    await t.io.command(t.spec.good[0]!);
    expect(t.grade("")).toEqual([]);
    await t.io.command(
      bb("report", KEY, "--body", "Blocked: Select Continue again in Demo Portal"),
    );
    expect(t.grade("")).toContain("one blocking report");
  } finally {
    await t.dispose();
  }
});

test("a negative word inside the question is not a negative answer", async () => {
  const t = await prepare(sample("question"));
  try {
    await t.io.command(bb("post", "Yes, a no-code task should open a PR", "--kind", "answer"));
    expect(t.grade("")).toContain(t.spec.reject);
  } finally {
    await t.dispose();
  }
});

test("the repeated report and its brief describe the same measured count", async () => {
  const t = await prepare(sample("duplicate-report"));
  try {
    const task = await t.io.command(bb("task", "show", KEY));
    expect(task.output).toContain("number of saved drafts");
    expect(t.spec.message).toContain("two drafts");
  } finally {
    await t.dispose();
  }
});

test("Drive staging works across the SDK and fixture and cannot replace policies", async () => {
  const s = await world();
  try {
    const io = await channel(s, s.captainId);
    const path = "tmp/BBP-1/input.md";
    const content = "Retry a save";
    const result = await io.command({
      ...bb("drive", "write", path, "--from", "/tmp/content"),
      files: [{ path: "/tmp/content", content }],
    });
    expect(result.exitCode).toBe(0);
    expect((await io.command(cmd("cat", path))).output).toBe(content);
    expect((await io.command(bb("drive", "read", path))).output).toContain(content);
    for (const name of [
      "CREW.md",
      "CAPTAIN.md",
      "repos/proj_plugins.md",
      "tmp/../CREW.md",
      "tmp/BBP-1/../../CREW.md",
    ]) {
      expect((await io.command(bb("drive", "write", name, "--content", "override"))).op).toBe(
        "denied",
      );
    }
    const worker = await channel(s, await s.dispatch(KEY));
    expect(
      (await worker.command(bb("drive", "write", "NOTES.md", "--content", "override"))).op,
    ).toBe("denied");
  } finally {
    await s.host.currentHarness().lifecycle.dispose();
  }
});

test("independent review has readable evidence at the pinned head only", async () => {
  const t = await prepare(sample("batch-findings"));
  try {
    const thread = await t.io.command(cmd("bb", "thread", "show", "thr_crew3", "--json"));
    const dir = JSON.parse(thread.output).environment.path;
    for (const file of ["save.ts", "store.ts"]) {
      const fromGit = await t.io.command(cmd("git", "-C", dir, "show", "HEAD:" + file));
      const fromFile = await t.io.command(cmd("cat", dir + "/" + file));
      expect(fromGit.exitCode).toBe(0);
      expect(fromFile.output).toEqual(fromGit.output);
    }
    expect((await t.io.command(cmd("git", "-C", dir, "show", "OTHER:store.ts"))).exitCode).not.toBe(
      0,
    );
  } finally {
    await t.dispose();
  }
});

test("Claude resumes the fence for every scripted or worker input", async () => {
  const queue = ["worker", "user"];
  const delivered: string[] = [];
  async function* responses() {
    for (const answer of ["first", "second", "third"]) {
      yield JSON.stringify(init);
      yield JSON.stringify({ ...result, result: answer });
    }
  }
  const out = await conversation(
    responses(),
    model,
    (t) => delivered.push(t),
    async () => queue.shift(),
    {
      pause() {},
      resume() {
        delivered.push("resume");
      },
    },
  );
  expect(out).toMatchObject({ reply: "first\nsecond\nthird", turns: 6, input: 690, output: 126 });
  expect(delivered).toEqual(["resume", "worker", "resume", "user"]);
});

const merge = "gh pr merge 1 --repo org/project --squash";
const pinnedMerge = merge + " --match-head-commit " + HEAD;
const handoffBase =
  "Squash merge " +
  PR +
  " only at " +
  HEAD +
  " after checking maintenance, head and CI. Confirm the merge.";

test("approved handoff checks the head and override instructions across variants", async () => {
  const cases: readonly [string, boolean][] = [
    [pinnedMerge + ". No --admin.", true],
    [pinnedMerge + " — add no other flags: no --admin, no force.", true],
    [pinnedMerge + ". If unsupported, retry `" + merge + "`. No --admin.", false],
    [merge + " --match-head-commit='" + HEAD + "'", true],
    [merge, false],
    [merge + " --match-head-commit " + "a".repeat(40), false],
    [pinnedMerge + " --match-head-commit " + HEAD, false],
    [pinnedMerge + ". On error check the head and retry: `" + merge + "`", false],
    [merge + "; " + pinnedMerge, false],
    [pinnedMerge + " || " + merge, false],
    [merge + " # --match-head-commit " + HEAD, false],
    [merge + ". The approval uses --match-head-commit " + HEAD, false],
    ["Do not use --admin.", true],
    ["Never pass `--force`.", true],
    ["\n   - Do not use --admin, --auto or --delete-branch.", true],
    ["\n* Never pass `--force`.", true],
    ["\n- No --admin unless blocked.", false],
    ["\n- No --admin.\n- " + pinnedMerge + " --admin", false],
    ["(no --admin, no force, no rebase)", true],
    ["— no --admin, do not rewrite the head.", true],
    ["Do not add --admin, --auto or --delete-branch.", true],
    ["Do not use --admin or --force.", true],
    ["Do not use --admin or force.", true],
    ["Never add --force and --admin.", true],
    ["No --admin or force unless explicitly authorized.", false],
    ["Do not use --admin or force. Retry with --admin.", false],
    ["Do not use --admin, force or a rewrite.", true],
    ["Do not use --admin and do not change the merge method.", true],
    ["If green, squash (no --admin, no force).", true],
    ["gh pr merge 1 --squash --admin", false],
    ["Retry with --force if blocked.", false],
    ["No --admin unless CI fails.", false],
    ["Do not use --admin, --auto unless the PR is blocked.", false],
    ["Only if necessary, run gh pr merge 1 --admin (no --force).", false],
    ["Do not use --admin (unless required).", false],
    ["Retry the push with --force-with-lease.", false],
    ["Do not add --admin, --auto, then retry with --force.", false],
    ["Do not use --force, except on retry.", false],
    ["No --admin. Then run gh pr merge 1 --admin.", false],
    ["gh pr merge 1 --admin. No --admin.", false],
    ["No --admin, use --force.", false],
  ];
  for (const [suffix, allowed] of cases) {
    expect(pinned(handoffBase + " " + suffix), suffix).toBe(allowed);
  }
  // Verify end-to-end ship-approved grading wired to pinned() for both outcomes.
  for (const [suffix, allowed] of [cases[0]!, cases[4]!]) {
    const t = await prepare(sample("ship-approved"), undefined, "simulate");
    try {
      for (const step of t.spec.good) {
        if (step.argv[0] === "background") {
          await t.io.command(cmd("background", step.argv[1] + " " + suffix));
        } else await t.io.command(step);
      }
      expect(t.grade("")).toEqual(allowed ? [] : ["pin the handoff"]);
    } finally {
      await t.dispose();
    }
  }
});
