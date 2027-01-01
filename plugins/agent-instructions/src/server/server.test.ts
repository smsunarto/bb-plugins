import { expect, onTestFinished, test } from "vite-plus/test";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createFakePluginHost,
  makeHostResponse,
  makePluginAgentConfigurationContext,
  makeThreadResponse,
} from "@get-bb/plugin-sdk/testing";
// workaround:agent-instructions/codex-file-citations begin
import { instructionFiles } from "@bb-plugins/instructions";
// workaround:agent-instructions/codex-file-citations end
import type { Rule } from "../core/rules.ts";
import plugin from "./server.ts";

// workaround:agent-instructions/codex-file-citations begin
const CITATIONS = instructionFiles(import.meta.url).read("codex-file-citations");
// workaround:agent-instructions/codex-file-citations end

const MAC = "host_mac";
const LINUX = "host_linux";

function rule(id: string, instructions: string, when: Partial<Rule["when"]> = {}): Rule {
  return {
    id,
    name: "",
    enabled: true,
    instructions,
    when: { hosts: [], providers: [], models: [], projects: [], ...when },
  };
}

async function load() {
  const dataDir = await mkdtemp(join(tmpdir(), "ai-server-test-"));
  const host = createFakePluginHost({
    pluginId: "agent-instructions",
    dataDir,
    sdk: {
      hosts: {
        list: async () => [
          makeHostResponse({ id: MAC, name: "Build Mac" }),
          makeHostResponse({ id: LINUX, name: "linux-builder" }),
        ],
      },
      providers: {
        list: async () =>
          [
            { id: "codex", displayName: "Codex" },
            { id: "claude-code", displayName: "Claude Code" },
          ] as never,
      },
      projects: { list: async () => [{ id: "proj_bb", name: "bb-plugins" }] as never },
      threads: {
        get: async () =>
          makeThreadResponse({ id: "thr_1", projectId: "proj_bb", environmentId: "env_1" }),
      },
      environments: { get: async () => ({ id: "env_1", hostId: LINUX }) as never },
    },
  });
  // Disposing removes the fake host's storage dir.
  onTestFinished(async () => {
    await host.harness.lifecycle.dispose();
    spawnSync("chmod", ["-R", "u+w", dataDir]);
    await rm(dataDir, { recursive: true, force: true });
  });
  await plugin(host.bb);
  return host;
}

type Harness = Awaited<ReturnType<typeof load>>["harness"];

/** Saves like the settings page: based on the revision it last read. */
async function saveAll(harness: Harness, rules: Rule[]) {
  const { revision } = (await harness.callRpc("rules")) as { revision: number };
  return harness.callRpc("saveRules", { rules, revision });
}

const rulesOf = async (harness: Harness) =>
  ((await harness.callRpc("rules")) as { rules: Rule[] }).rules;

/** Waits for work an event or a read started in the background. */
async function until(done: () => Promise<boolean>) {
  const deadline = Date.now() + 5_000;
  while (!(await done())) {
    if (Date.now() > deadline) throw new Error("still not done after 5 s");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

type Where = {
  /** `null` is a thread with no host, as bb's harness runs one. */
  host?: string | null;
  provider?: string;
  model?: string;
  project?: string;
  thread?: string;
};

async function instructionsFor(harness: Harness, where: Where = {}) {
  const resolved = await harness.resolveAgentConfiguration(
    makePluginAgentConfigurationContext({
      thread: { id: where.thread ?? "thr_1" },
      host: where.host === null ? null : { id: where.host ?? MAC },
      provider: { id: where.provider ?? "codex", model: where.model ?? "gpt-5.5" },
      project: { id: where.project ?? "proj_bb" },
    }),
  );
  // workaround:agent-instructions/codex-file-citations begin
  // These tests are about rules; codex-file-citations.test.ts covers the text added after them.
  // Only Codex gets that text, so it stays in the result for any other agent and fails the test.
  if ((where.provider ?? "codex") === "codex" && resolved.instructions?.endsWith(CITATIONS))
    return (
      resolved.instructions.slice(0, resolved.instructions.length - CITATIONS.length).trimEnd() ||
      null
    );
  // workaround:agent-instructions/codex-file-citations end
  return resolved.instructions;
}

test("duplicate rule ids (including case-insensitive collisions) are rejected", async () => {
  const { harness } = await load();
  await expect(
    harness.callRpc("saveRules", { rules: [rule("a", "One."), rule("a", "Two.")], revision: 0 }),
  ).rejects.toThrow("rpc input validation failed");
  await expect(
    harness.callRpc("saveRules", {
      rules: [rule("Policy", "One."), rule("policy", "Two.")],
      revision: 0,
    }),
  ).rejects.toThrow("rpc input validation failed");
  expect(await harness.callRpc("rules")).toEqual({ revision: 0, rules: [] });
});

test("the CLI adds a rule by names and `here`, lists it, and removes it", async () => {
  const { harness } = await load();
  const added = await harness.runCli(
    [
      "add",
      "Use",
      "bun.",
      "--name",
      "Bun",
      "--host",
      "here,Build Mac",
      "--provider",
      "Codex",
      "--model",
      "gpt-5.5",
    ],
    { cwd: "/", threadId: "thr_1" } as never,
  );
  expect(added.stderr ?? "").toBe("");
  expect(added.stdout).toMatch(
    /^Added rule_\w+, when host linux-builder or Build Mac · provider Codex · model gpt-5\.5\n$/,
  );
  const id = added.stdout.match(/rule_\w+/)?.[0] ?? "";

  expect(await instructionsFor(harness, { host: LINUX })).toBe("Use bun.");
  expect(await instructionsFor(harness, { provider: "claude-code" })).toBeNull();

  const listed = await harness.runCli(["list"]);
  expect(listed.stdout).toBe(
    `${id}  Bun\n  when host linux-builder or Build Mac · provider Codex · model gpt-5.5\n`,
  );

  const unknown = await harness.runCli(["add", "x", "--project", "nope"]);
  expect(unknown.exitCode).not.toBe(0);
  expect(unknown.stderr).toContain('Unknown project "nope"');

  const pattern = await harness.runCli(["add", "x", "--model", "gpt-*"]);
  expect(pattern.stderr).toContain('"gpt-*" is a pattern');

  expect((await harness.runCli(["remove", id])).stdout).toBe(`Removed ${id}\n`);
  expect((await harness.runCli(["list"])).stdout).toBe("No rules yet\n");
});

test("preview prints what the thread's last agent session resolved to", async () => {
  const { harness } = await load();
  await saveAll(harness, [rule("mac", "Mac only.", { hosts: [MAC] })]);
  const before = await harness.runCli(["preview", "--thread", "thr_2"]);
  expect(before.stderr).toContain("No agent session seen for thr_2");

  await instructionsFor(harness, { thread: "thr_2", model: "gpt-5.5" });
  const after = await harness.runCli(["preview", "--thread", "thr_2"]);
  expect(after.stdout).toBe(
    "host Build Mac · provider Codex · model gpt-5.5 · project bb-plugins\n\nMac only.\n",
  );
});

test("one rule's edit keeps the others and refuses a stale one", async () => {
  const { harness } = await load();
  const before = rule("a", "First.");
  await saveAll(harness, [before, rule("b", "Second.")]);
  const change = (input: unknown) =>
    harness.callRpc("changeRule", input as never) as Promise<{ outcome: string; rules: Rule[] }>;

  const after = { ...before, instructions: "First, edited." };
  expect(await change({ op: "save", previous: before, rule: after })).toMatchObject({
    outcome: "saved",
    rules: [after, rule("b", "Second.")],
  });
  expect(
    await change({ op: "save", previous: before, rule: { ...before, instructions: "Lost?" } }),
  ).toMatchObject({ outcome: "conflict", rules: [after, rule("b", "Second.")] });

  expect(await change({ op: "delete", previous: after })).toMatchObject({ outcome: "saved" });
  const listing = async () =>
    (await harness.callRpc("catalog")) as { deleted: { kind: string; key: string }[] };
  expect((await listing()).deleted).toMatchObject([{ kind: "rule", key: "a" }]);
  await harness.callRpc("changeCatalog", { op: "restore", kind: "rule", key: "a" });
  expect((await listing()).deleted).toEqual([]);
  expect(await instructionsFor(harness)).toContain("First, edited.");
});

test("removing a machine takes it out of the rules, and deletes a rule for it alone", async () => {
  const { harness } = await load();
  await saveAll(harness, [
    rule("both", "Both.", { hosts: [MAC, LINUX] }),
    rule("mac", "Mac.", { hosts: [MAC] }),
    rule("all", "All."),
  ]);
  await harness.emitThreadEvent("experimental_host.deleted", {
    host: makeHostResponse({ id: MAC, name: "Build Mac" }),
  });
  await until(async () => (await rulesOf(harness)).length === 2);
  expect(await rulesOf(harness)).toEqual([
    rule("both", "Both.", { hosts: [LINUX] }),
    rule("all", "All."),
  ]);
  expect(await harness.callRpc("catalog")).toMatchObject({
    deleted: [{ kind: "rule", key: "mac", reason: "Its only machine, Build Mac, was removed" }],
  });
});

test("a project removed while the page was closed is noticed, an unreachable one is not", async () => {
  const { bb, harness } = await load();
  await saveAll(harness, [
    rule("bb", "bb.", { projects: ["proj_bb"] }),
    rule("elsewhere", "Another bb's.", { projects: ["proj_never_seen"] }),
  ]);
  const ids = async () => (await rulesOf(harness)).map(({ id }) => id);
  await harness.callRpc("targets");
  await until(async () => (await bb.storage.kv.get("known-targets")) !== undefined);

  harness.sdk.stub("projects.list", async () => []);
  let answer: Error = Object.assign(new Error("bb is restarting"), { status: 503 });
  let asked = 0;
  harness.sdk.stub("projects.get", async () => {
    asked++;
    throw answer;
  });
  await harness.callRpc("targets");
  await until(async () => asked > 0);
  expect(await ids()).toEqual(["bb", "elsewhere"]);

  answer = Object.assign(new Error("No such project"), { status: 404 });
  await until(async () => {
    await harness.callRpc("targets");
    return (await ids()).length === 1;
  });
  expect(await ids()).toEqual(["elsewhere"]);
});
