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
import type { Rule } from "../shared/rules.ts";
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

test("rules apply only where every scope matches, in rule order", async () => {
  const { harness } = await load();
  await saveAll(harness, [
    rule("always", "Always."),
    rule("mac", "Mac only.", { hosts: [MAC] }),
    rule("opus-here", "Opus on Linux.", {
      hosts: [LINUX],
      providers: ["claude-code"],
      models: ["opus"],
    }),
    { ...rule("off", "Disabled."), enabled: false },
    rule("blank", "  \n "),
  ]);

  expect(await instructionsFor(harness)).toBe("Always.\n\nMac only.");
  expect(await instructionsFor(harness, { host: LINUX })).toBe("Always.");
  expect(
    await instructionsFor(harness, {
      host: LINUX,
      provider: "claude-code",
      model: "CLAUDE-OPUS-5-5[1m]",
    }),
  ).toBe("Always.\n\nOpus on Linux.");
  expect(
    await instructionsFor(harness, {
      host: LINUX,
      provider: "claude-code",
      model: "claude-sonnet-5-5",
    }),
  ).toBe("Always.");
});

test("no matching rule contributes nothing", async () => {
  const { harness } = await load();
  expect(await instructionsFor(harness)).toBeNull();
  await saveAll(harness, [rule("p", "Other project.", { projects: ["proj_x"] })]);
  expect(await instructionsFor(harness)).toBeNull();
});

test("saved rules survive a plugin reload and rulesRevision stays monotonic", async () => {
  const { harness } = await load();
  await saveAll(harness, [rule("a", "Persisted.", { providers: ["codex"] })]);
  await saveAll(harness, [rule("a", "Persisted v2.", { providers: ["codex"] })]);
  expect((await harness.callRpc("rules")) as { revision: number }).toMatchObject({ revision: 2 });

  const reloaded = await harness.reload(plugin);
  // The reload's instance owns the storage now, so it is the one to dispose.
  onTestFinished(() => reloaded.harness.lifecycle.dispose());
  expect(await reloaded.harness.callRpc("rules")).toEqual({
    revision: 2,
    rules: [rule("a", "Persisted v2.", { providers: ["codex"] })],
  });
  expect(await instructionsFor(reloaded.harness)).toBe("Persisted v2.");

  // A subsequent edit on disk advances revision strictly above 2 (to 3).
  const { writeFile } = await import("node:fs/promises");
  await writeFile(
    join(reloaded.bb.server.experimental_dataDir, "plugins/agent-instructions/source/rules/a.md"),
    "---\nname: ''\nenabled: true\norder: 0\nwhen:\n  providers:\n    - codex\n---\n\nPersisted v3.",
    "utf8",
  );
  expect(await reloaded.harness.callRpc("rules")).toEqual({
    revision: 3,
    rules: [rule("a", "Persisted v3.", { providers: ["codex"] })],
  });
});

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

test("a thread with no host gets only rules that name no host, and preview says so", async () => {
  const { harness } = await load();
  await saveAll(harness, [rule("always", "Always."), rule("mac", "Mac only.", { hosts: [MAC] })]);

  expect(await instructionsFor(harness, { thread: "thr_3", host: null })).toBe("Always.");
  const preview = await harness.runCli(["preview", "--thread", "thr_3"]);
  expect(preview.stdout).toBe(
    "no host · provider Codex · model gpt-5.5 · project bb-plugins\n\nAlways.\n",
  );
});

test("a save based on an old revision is refused and keeps rules added since", async () => {
  const { harness } = await load();
  await harness.runCli(["add", "From the CLI."]);
  const result = await harness.callRpc("saveRules", {
    rules: [rule("ui", "From a stale page.")],
    revision: 0,
  });
  expect(result).toMatchObject({ saved: false, revision: 1 });
  expect(await instructionsFor(harness)).toBe("From the CLI.");
});

test("concurrent CLI edits all land", async () => {
  const { harness } = await load();
  await Promise.all(["One.", "Two.", "Three."].map((text) => harness.runCli(["add", text])));
  expect(await instructionsFor(harness)).toBe("One.\n\nTwo.\n\nThree.");
});

test("a name shared by two projects must be given as an id", async () => {
  const { harness } = await load();
  harness.sdk.stub(
    "projects.list",
    async () =>
      [
        { id: "proj_a", name: "api" },
        { id: "proj_b", name: "API" },
      ] as never,
  );
  const result = await harness.runCli(["add", "x", "--project", "api"]);
  expect(result.exitCode).not.toBe(0);
  expect(result.stderr).toContain('2 projects are named "api"');
  expect(result.stderr).toContain("proj_a, proj_b");
  expect((await harness.runCli(["list"])).stdout).toBe("No rules yet\n");
});

test("a model condition is a family or one model, never a pattern", async () => {
  const { harness } = await load();
  await expect(saveAll(harness, [rule("g", "Never.", { models: ["claude-*"] })])).rejects.toThrow();
  await saveAll(harness, [
    rule("family", "Family.", { models: ["opus"] }),
    rule("exact", "Exact.", { models: ["claude-opus-5-6"] }),
  ]);
  const on = (model: string) => instructionsFor(harness, { model });
  expect(await on("claude-opus-5-6[1m]")).toBe("Family.\n\nExact.");
  expect(await on("claude-opus-5-5")).toBe("Family.");
  expect(await on("claude-opusculum-1")).toBeNull();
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

test("preview shows only what fits in bb's instruction limit", async () => {
  const { harness } = await load();
  await saveAll(harness, [rule("big", "a".repeat(32768)), rule("late", "Cut off.")]);
  await instructionsFor(harness, { thread: "thr_3" });
  const { stdout } = await harness.runCli(["preview", "--thread", "thr_3"]);
  expect(stdout).not.toContain("Cut off.");
  expect(
    stdout?.endsWith(
      `${"a".repeat(32768)}\n\n(truncated: the agent gets 32768 of 32778 characters)\n`,
    ),
  ).toBe(true);
});
