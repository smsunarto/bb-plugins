import { readFileSync } from "node:fs";
import { TOOL_INSTRUCTIONS_MAX_CHARS } from "@bb-plugins/instructions";
import { describe, expect, test } from "vite-plus/test";
import { start } from "./fake-bb.ts";

const read = (name: string) =>
  readFileSync(new URL(`../instructions/${name}.md`, import.meta.url), "utf8");

describe("the advisor tool", () => {
  test("is offered to agents that have an advisor", async () => {
    const bb = await start();
    for (const [providerId, offered] of [
      ["claude-code", ["advisor"]],
      ["codex", ["advisor"]],
      ["devin", []],
    ] as const) {
      const { tools, instructions } = await bb.configure(bb.add({ providerId }));
      expect(tools.map(({ name }) => name)).toEqual(offered);
      expect(instructions).toBeNull();
    }
  });

  test("follows the settings", async () => {
    const bb = await start();
    const model = { providerId: "codex", model: "gpt-6", reasoningLevel: "high" };
    await bb.harness.callRpc("setModel", { providerId: "devin", model });
    await bb.harness.callRpc("setModel", { providerId: "codex", model: null });
    expect((await bb.configure(bb.add({ providerId: "devin" }))).tools).toHaveLength(1);
    const codex = bb.add();
    expect((await bb.configure(codex)).tools).toEqual([]);
    expect(await bb.consult(codex.id)).toContain("this thread has no advisor");
  });

  test("is kept from the advisor, which gets its instructions instead", async () => {
    const bb = await start();
    const advisor = bb.add({ visibility: "hidden" });
    const { tools, instructions } = await bb.configure(advisor, { role: "advisor" } as never);
    expect(tools).toEqual([]);
    expect(instructions).toBe(read("advisor").trim());
  });

  test("is kept from hidden threads", async () => {
    const bb = await start();
    const hidden = bb.add({ visibility: "hidden" });
    await bb.harness.emitThreadEvent("thread.created", { thread: hidden });
    expect((await bb.configure(hidden)).tools).toEqual([]);
    // One created before the plugin loaded is refused when it calls.
    const older = bb.add({ visibility: "hidden" });
    expect(await bb.consult(older.id)).toContain("this thread has no advisor");
    expect(bb.calls("threads.spawn")).toEqual([]);
  });

  test("replaces Claude Code's own while Claude Code has an advisor", async () => {
    const bb = await start();
    const env = async () =>
      (await bb.harness.resolveProviderEnv("claude-code", {} as never)).map(({ name }) => name);
    expect(await env()).toEqual(["CLAUDE_CODE_DISABLE_ADVISOR_TOOL"]);
    await bb.harness.callRpc("setModel", { providerId: "claude-code", model: null });
    expect(await env()).toEqual([]);
  });
});

describe("the tool's text", () => {
  const description = read("tools/advisor");
  const instructions = read("tools/advisor.instructions");

  test("fits bb's limit and has nothing left to fill in", () => {
    expect(instructions.trim().length).toBeLessThanOrEqual(TOOL_INSTRUCTIONS_MAX_CHARS);
    expect(description + instructions).not.toContain("{{");
  });

  test("offers the same review rules in the tool description and thread instructions", async () => {
    const bb = await start();
    const { tools } = await bb.configure(bb.add());
    expect(tools[0]).toMatchObject({
      name: "advisor",
      description: description.trim(),
      instructions: instructions.trim(),
    });
    const guidance = (text: string) => {
      const offset = text.indexOf("WHEN TO CALL ADVISOR");
      expect(offset).toBeGreaterThanOrEqual(0);
      return text.slice(offset).trim();
    };
    const rules = guidance(description);
    expect(rules).toContain("Get a closing review for substantive work");
    expect(rules).toContain("skip the opening review");
    expect(guidance(instructions)).toBe(rules);
  });
});
