import { describe, expect, test } from "vite-plus/test";
import { start } from "./fake-bb.ts";

describe("the advisor tool", () => {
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

  test("replaces Claude Code's own while Claude Code has an advisor", async () => {
    const bb = await start();
    const env = async () =>
      (await bb.harness.resolveProviderEnv("claude-code", {} as never)).map(({ name }) => name);
    expect(await env()).toEqual(["CLAUDE_CODE_DISABLE_ADVISOR_TOOL"]);
    await bb.harness.callRpc("setModel", { providerId: "claude-code", model: null });
    expect(await env()).toEqual([]);
  });
});
