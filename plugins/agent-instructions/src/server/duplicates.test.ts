import { expect, onTestFinished, test } from "vite-plus/test";
import {
  createFakePluginHost,
  makeHostResponse,
  makeThreadResponse,
} from "@get-bb/plugin-sdk/testing";
import { experimental_createHostEntryHarness } from "@get-bb/plugin-sdk/testing/host";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { hostContract } from "../contract/host.ts";
import hostEntry from "../host.ts";
import type { Preview } from "../contract/preview.ts";
import plugin from "./server.ts";
import type { DuplicateLine, DuplicateSkill } from "../contract/duplicates.ts";

const PNPM = "Use pnpm for every install in this repository.";
const SMALL = "Keep every pull request under four hundred lines.";
const sha = (text: string) => createHash("sha256").update(text).digest("hex");

/** One real checkout on one machine, with bb's file API reading and writing it. */
async function setup(files: Record<string, string>) {
  const root = await mkdtemp(join(tmpdir(), "ai-duplicates-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), content);
  }
  const dataDir = await mkdtemp(join(tmpdir(), "ai-duplicates-data-"));
  onTestFinished(async () => {
    // Published skills are read-only.
    spawnSync("chmod", ["-R", "u+w", dataDir]);
    await rm(dataDir, { recursive: true, force: true });
  });
  const machine = experimental_createHostEntryHarness(hostEntry);
  onTestFinished(() => machine.experimental_dispose());
  const project = {
    id: "proj",
    name: "Storefront",
    sources: [{ id: "src", projectId: "proj", hostId: "host", path: root, isDefault: true }],
  };
  const spawned: { prompt?: string; environment?: unknown }[] = [];
  let status = "active";
  const { bb, harness } = createFakePluginHost({
    pluginId: "agent-instructions",
    dataDir,
    experimental_callHostRpc: (call) =>
      machine.experimental_call(
        call.method as "inspectPath",
        hostContract.inspectPath.input.parse(call.input),
      ),
    sdk: {
      projects: { list: async () => [project], get: async () => project },
      providers: { list: async () => [{ id: "codex", displayName: "Codex" }] },
      hosts: {
        list: async () => [makeHostResponse({ id: "host" })],
        get: async () => makeHostResponse({ id: "host" }),
      },
      plugins: { list: async () => ({ plugins: [] }) },
      threads: {
        spawn: async (args: (typeof spawned)[number]) => {
          spawned.push(args);
          return makeThreadResponse({ id: "thr_merge" });
        },
        get: async () =>
          makeThreadResponse({ id: "thr_merge", status: status as never, archivedAt: null }),
      },
      files: {
        read: async ({ path }: { path: string }) => {
          const content = await readFile(path, "utf8");
          return {
            path,
            content,
            contentEncoding: "utf8",
            sha256: sha(content),
            sizeBytes: content.length,
          };
        },
        write: async ({ path, content }: { path: string; content: string }) => {
          await writeFile(path, content);
          return { outcome: "written", sha256: sha(content), path, sizeBytes: content.length };
        },
        mkdir: async ({ path }: { path: string }) => ({ path }),
        remove: async ({ path }: { path: string }) => {
          await rm(path, { recursive: true });
          return { path };
        },
        listPaths: async ({ path }: { path: string }) => {
          const { readdir } = await import("node:fs/promises");
          const entries = await readdir(path, { recursive: true, withFileTypes: true });
          return {
            truncated: false,
            paths: entries
              .filter((entry) => entry.isFile())
              .map((entry) => ({
                kind: "file",
                path: join(entry.parentPath, entry.name).slice(path.length + 1),
              })),
          };
        },
      },
    } as never,
  });
  onTestFinished(() => harness.lifecycle.dispose());
  await plugin(bb);
  const call = <T>(method: string, input: unknown = null) =>
    harness.callRpc(method, input) as Promise<T>;
  const source = {
    projectId: "proj",
    sourceId: "src",
    hostId: "host",
    rootPath: root,
  };
  return {
    call,
    source,
    spawned,
    finish: () => (status = "idle"),
    read: (path: string) => readFile(join(root, path), "utf8"),
    exists: (path: string) =>
      stat(join(root, path)).then(
        () => true,
        () => false,
      ),
  };
}

const rule = (id: string, name: string, instructions: string, when = {}) => ({
  id,
  name,
  enabled: true,
  instructions,
  when: { hosts: [], providers: [], models: [], projects: [], ...when },
});

test("a line kept in a rule and a project file is removed from the one you pick", async () => {
  const { call, source, read } = await setup({
    "AGENTS.md": `# Storefront\n\n- ${PNPM}\n- ${SMALL}\n`,
  });
  await call("saveRules", { revision: 0, rules: [rule("installs", "Installs", PNPM)] });

  const { lines } = await call<{ lines: DuplicateLine[] }>("projectDuplicates", source);
  expect(lines).toMatchObject([{ text: PNPM, keepName: "Installs", copyName: "AGENTS.md" }]);
  expect(await call("removeLine", { text: PNPM, from: lines[0]!.copy })).toEqual({
    outcome: "removed",
  });
  expect(await read("AGENTS.md")).toBe(`# Storefront\n\n- ${SMALL}\n`);
  expect(await call("removeLine", { text: PNPM, from: lines[0]!.copy })).toEqual({
    outcome: "missing",
  });

  // Keeping the other one instead empties the rule, so the rule goes to Recently deleted.
  expect(await call("removeLine", { text: PNPM, from: lines[0]!.keep })).toEqual({
    outcome: "removed",
  });
  expect(await call("rules")).toMatchObject({ rules: [] });
  expect(await call("catalog")).toMatchObject({ deleted: [{ kind: "rule", key: "installs" }] });
});

test("two rules that say the same thing are listed once, and a rule that is off is not", async () => {
  const { call } = await setup({});
  await call("saveRules", {
    revision: 0,
    rules: [
      rule("a", "First", `${PNPM}\n${SMALL}`),
      rule("b", "Second", `* ${PNPM.toUpperCase()}`),
      { ...rule("c", "Off", SMALL), enabled: false },
    ],
  });
  expect(await call("duplicateLines")).toMatchObject({
    lines: [{ keepName: "First", copyName: "Second", text: PNPM.toUpperCase() }],
  });
});

test("a project's copy of your skill is removed, and one you have no other copy of is not", async () => {
  const skill = (name: string, extra = "") =>
    `---\nname: ${name}\ndescription: Notes\n---\nWrite it.\n${extra}`;
  const { call, source, exists } = await setup({
    ".agents/skills/changelog/SKILL.md": skill("changelog", "Extra line.\n"),
    ".agents/skills/changelog/more.md": "More.",
    ".agents/skills/only-here/SKILL.md": skill("only-here"),
  });
  await call("changeCatalog", { op: "createSkill", name: "changelog", description: "Notes" });
  const { skills } = await call<{ skills: DuplicateSkill[] }>("projectDuplicates", source);
  expect(skills).toMatchObject([
    { name: "changelog", directory: ".agents/skills/changelog", files: 2 },
  ]);
  expect(skills[0]!.differing).toBeGreaterThan(0);

  await call("removeProjectSkill", { source, directory: ".agents/skills/changelog" });
  expect(await exists(".agents/skills/changelog")).toBe(false);
  await expect(
    call("removeProjectSkill", { source, directory: ".agents/skills/only-here" }),
  ).rejects.toThrow("You have no only-here skill");
  expect(await exists(".agents/skills/only-here/SKILL.md")).toBe(true);
});

test("one agent merges CLAUDE.md, and a second click opens the same thread", async () => {
  const { call, source, spawned, finish } = await setup({
    "AGENTS.md": `${PNPM}\n`,
    "CLAUDE.md": `@AGENTS.md\n${PNPM}\n${SMALL}\n`,
  });
  expect(await call("mergeState", source)).toEqual({ lines: 1, thread: null });
  const started = await Promise.all([call("startMerge", source), call("startMerge", source)]);
  expect(started).toEqual([{ threadId: "thr_merge" }, { threadId: "thr_merge" }]);
  await call("startMerge", source);
  expect(spawned).toHaveLength(1);
  expect(spawned[0]!.prompt).toContain(source.rootPath);
  expect(await call("mergeState", source)).toEqual({
    lines: 1,
    thread: { id: "thr_merge", state: "running" },
  });
  finish();
  expect(await call("mergeState", source)).toMatchObject({ thread: { state: "stopped" } });
});

test("preview gives each agent its own files, and says why the rest is not read", async () => {
  const { call, source } = await setup({
    "AGENTS.md": "## Installs\n\nUse pnpm.\n",
    "CLAUDE.md": "Claude only.\n",
    ".bb/AGENTS.md": "From bb.\n",
  });
  await call("saveRules", {
    revision: 0,
    rules: [
      rule("all", "Everyone", "Be brief."),
      rule("opus", "Opus", "Think.", { models: ["opus"] }),
      rule("mac", "Mac", "Mac.", { hosts: ["host_mac"] }),
    ],
  });
  const preview = (provider: string, model: string | null = null) =>
    call<Preview>("preview", { provider, model, hostId: "host", source });
  const titles = ({ sections }: Preview) => sections.map(({ title }) => title);

  const codex = await preview("codex");
  expect(titles(codex)).toEqual(["Tool notes", "Rules", ".bb/AGENTS.md", "AGENTS.md"]);
  expect(codex.sections[1]!.items.map(({ text }) => text)).toEqual(["Be brief."]);
  expect(codex.notRead.map(({ id, why }) => [id, why])).toEqual([
    ["opus", "model"],
    ["mac", "host"],
  ]);
  expect(titles(await preview("claude-code", "claude-opus-5-6"))).toEqual([
    "Tool notes",
    "Rules",
    ".bb/AGENTS.md",
    "CLAUDE.md",
  ]);
  expect((await preview("codex", "claude-opus-5-6")).sections[1]!.items).toHaveLength(2);
});

test("an unreadable checkout leaves the rest of the preview standing", async () => {
  const { call, source } = await setup({});
  await call("saveRules", { revision: 0, rules: [rule("all", "Everyone", "Be brief.")] });
  const { sections } = await call<Preview>("preview", {
    provider: "codex",
    model: null,
    hostId: "host",
    source: { ...source, rootPath: "/moved" },
  });
  expect(sections.map(({ id }) => id)).toEqual(["tools", "rules", "project"]);
  expect(sections[2]!.note).toContain("moved or was removed");
});
