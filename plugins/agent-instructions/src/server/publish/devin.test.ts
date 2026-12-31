import { afterEach, expect, test } from "vite-plus/test";
import { spawnSync } from "node:child_process";
import {
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  readlink,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { createFakePluginHost, makeHostResponse } from "@get-bb/plugin-sdk/testing";
import { experimental_createHostEntryHarness } from "@get-bb/plugin-sdk/testing/host";
import type { Rule } from "../../core/rules.ts";
import { createHostEntry } from "../../host.ts";
import { createPlugin } from "../server.ts";
import { composeDevinAgentsMd } from "../../core/devin-text.ts";
import { devinPublishesSettled, publishDevin, resolveDevinDir } from "../../files/devin-links.ts";

const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

async function makeTemp(prefix: string) {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  cleanup.push(async () => {
    spawnSync("chmod", ["-R", "u+w", dir]);
    await rm(dir, { recursive: true, force: true });
  });
  return dir;
}

function rule(id: string, instructions: string, when: Partial<Rule["when"]> = {}): Rule {
  return {
    id,
    name: "",
    enabled: true,
    instructions,
    when: { hosts: [], providers: [], models: [], projects: [], ...when },
  };
}

const skillMd = (name: string, body = "") =>
  `---\nname: ${name}\ndescription: The ${name} skill.\n---\n\n${body}`;

async function writeText(filePath: string, content: string) {
  await mkdir(dirname(filePath), { recursive: true });
  await writeFile(filePath, content, "utf8");
}

async function makePublishDirs() {
  const root = await makeTemp("devin-publish-");
  const sourceSkillsDir = join(root, "source/skills");
  const ownDir = join(root, "own");
  const devinDir = join(root, "devin");
  await mkdir(join(devinDir, "skills"), { recursive: true });
  return { root, sourceSkillsDir, ownDir, devinDir };
}

async function writeSkill(sourceSkillsDir: string, name: string, body = "") {
  await writeText(join(sourceSkillsDir, name, "SKILL.md"), skillMd(name, body));
}

function publishInput(
  dirs: { sourceSkillsDir: string; ownDir: string; devinDir: string },
  overrides: Partial<Parameters<typeof publishDevin>[0]> = {},
) {
  return {
    sourceSkillsDir: dirs.sourceSkillsDir,
    ownDir: dirs.ownDir,
    devinDir: dirs.devinDir,
    agentsMd: "Composed text.\n",
    skills: [],
    ...overrides,
  };
}

// --- resolveDevinDir ---

test("resolveDevinDir: explicit devinDir wins and null disables", () => {
  expect(resolveDevinDir({ devinDir: "x/../x/devin" })).toBe(resolve("x/devin"));
  expect(resolveDevinDir({ devinDir: null })).toBeNull();
});

test("resolveDevinDir: BB_DEVIN_CONFIG_DIR sets the path or disables", () => {
  expect(resolveDevinDir({ env: { BB_DEVIN_CONFIG_DIR: "/custom/devin" } })).toBe(
    resolve("/custom/devin"),
  );
  for (const off of ["", "  ", "0", "off", "OFF"]) {
    expect(resolveDevinDir({ env: { BB_DEVIN_CONFIG_DIR: off } })).toBeNull();
  }
});

test("resolveDevinDir: BB_TEST_TMP_ROOT guards tests from real config unless overridden", () => {
  expect(resolveDevinDir({ env: { BB_TEST_TMP_ROOT: "/tmp/x" }, homeDir: "/home/u" })).toBeNull();
  expect(resolveDevinDir({ env: { BB_TEST_TMP_ROOT: "/tmp/x", BB_DEVIN_CONFIG_DIR: "/c" } })).toBe(
    resolve("/c"),
  );
});

test("resolveDevinDir: XDG_CONFIG_HOME and POSIX default", () => {
  expect(resolveDevinDir({ env: { XDG_CONFIG_HOME: "/xdg" }, homeDir: "/home/u" })).toBe(
    join("/xdg", "devin"),
  );
  expect(resolveDevinDir({ env: {}, homeDir: "/home/u" })).toBe(
    join("/home/u", ".config", "devin"),
  );
});

test("resolveDevinDir: Windows APPDATA and its fallback", () => {
  expect(
    resolveDevinDir({ env: { APPDATA: "C:\\AppData" }, platform: "win32", homeDir: "C:\\u" }),
  ).toBe(join("C:\\AppData", "devin"));
  expect(resolveDevinDir({ env: {}, platform: "win32", homeDir: "C:\\u" })).toBe(
    join("C:\\u", "AppData", "Roaming", "devin"),
  );
});

// --- composeDevinAgentsMd ---

test("composeDevinAgentsMd joins enabled docs then matching rules, in order", () => {
  const text = composeDevinAgentsMd(
    [
      { body: "Doc one.", enabled: true },
      { body: "Doc off.", enabled: false },
      { body: "   ", enabled: true },
      { body: "Doc two.", enabled: true },
    ],
    [rule("a", "Rule A."), rule("b", "Rule B.")],
    "host_x",
  );
  expect(text).toBe("Doc one.\n\nDoc two.\n\nRule A.\n\nRule B.\n");
});

test("composeDevinAgentsMd matches only this host and the devin provider", () => {
  const rules = [
    rule("anywhere", "Anywhere."),
    rule("here", "Here.", { hosts: ["host_x"] }),
    rule("there", "There.", { hosts: ["host_y"] }),
    rule("devin", "Devin.", { providers: ["devin"] }),
    rule("devin-and-codex", "Both.", { providers: ["devin", "codex"] }),
    rule("codex", "Codex.", { providers: ["codex"] }),
    rule("claude", "Claude.", { providers: ["claude-code"] }),
    rule("model", "Model.", { models: ["devin"] }),
    rule("project", "Project.", { projects: ["proj_1"] }),
    { ...rule("off", "Off."), enabled: false },
    rule("blank", "  \n "),
  ];
  expect(composeDevinAgentsMd([], rules, "host_x")).toBe("Anywhere.\n\nHere.\n\nDevin.\n\nBoth.\n");
  expect(composeDevinAgentsMd([], rules, "host_y")).toBe(
    "Anywhere.\n\nThere.\n\nDevin.\n\nBoth.\n",
  );
  // A null host still matches host-scoped rules only when they are unscoped.
  expect(composeDevinAgentsMd([], rules, null)).toBe("Anywhere.\n\nDevin.\n\nBoth.\n");
});

test("composeDevinAgentsMd returns null when nothing applies", () => {
  expect(composeDevinAgentsMd([], [], "host_x")).toBeNull();
  expect(composeDevinAgentsMd([{ body: "", enabled: true }], [], "host_x")).toBeNull();
});

// --- publishDevin ---

test("skips when devinDir is null or missing, without creating it", async () => {
  const dirs = await makePublishDirs();
  expect(await publishDevin(publishInput(dirs, { devinDir: null }))).toEqual({
    status: "skipped",
    reason: "disabled",
    devinDir: null,
  });

  const missing = join(dirs.root, "no-such-devin");
  const report = await publishDevin(publishInput(dirs, { devinDir: missing }));
  expect(report).toEqual({ status: "skipped", reason: "no-devin-dir", devinDir: resolve(missing) });
  await expect(lstat(missing)).rejects.toMatchObject({ code: "ENOENT" });
});

test("links AGENTS.md to a read-only content copy and links enabled skills, preserving foreign entries", async () => {
  const dirs = await makePublishDirs();
  await writeSkill(dirs.sourceSkillsDir, "alpha");
  await writeSkill(dirs.sourceSkillsDir, "beta");
  // beta is disabled on disk: it must not become a link even though it was requested.
  await writeText(join(dirs.sourceSkillsDir, "beta", ".disabled"), "");
  // gamma does not exist on disk at all.
  await mkdir(join(dirs.devinDir, "skills", "gitbutler"), { recursive: true });

  const report = await publishDevin(
    publishInput(dirs, { agentsMd: "Hello Devin.\n", skills: ["alpha", "beta", "gamma"] }),
  );
  expect(report.status).toBe("synced");
  if (report.status !== "synced") return;
  expect(report.agentsMd).toBe("linked");
  expect(report.linked).toEqual(["alpha"]);
  expect(report.skippedMissing.sort()).toEqual(["beta", "gamma"]);
  expect(report.conflicts).toEqual([]);

  const agentsLink = join(dirs.devinDir, "AGENTS.md");
  expect((await lstat(agentsLink)).isSymbolicLink()).toBe(true);
  const target = await readlink(agentsLink);
  expect(resolve(dirname(agentsLink), target).startsWith(resolve(dirs.ownDir) + sep)).toBe(true);
  expect(await readFile(agentsLink, "utf8")).toBe("Hello Devin.\n");
  const textStat = await lstat(
    join(
      dirs.ownDir,
      "agents-md",
      await readdir(join(dirs.ownDir, "agents-md")).then((n) => n[0]!),
    ),
  );
  expect(textStat.mode & 0o222).toBe(0);

  const skillLink = join(dirs.devinDir, "skills", "alpha");
  expect((await lstat(skillLink)).isSymbolicLink()).toBe(true);
  expect(await readFile(join(skillLink, "SKILL.md"), "utf8")).toBe(skillMd("alpha"));
  await expect(lstat(join(dirs.devinDir, "skills", "beta"))).rejects.toMatchObject({
    code: "ENOENT",
  });
  // The foreign gitbutler folder is still there, a real directory.
  expect((await lstat(join(dirs.devinDir, "skills", "gitbutler"))).isDirectory()).toBe(true);
});

test("adopts an identical regular AGENTS.md but a hand-edited one is a conflict left untouched", async () => {
  const dirs = await makePublishDirs();

  // Seamless adoption: the exact target text already sits there as a regular file.
  await writeText(join(dirs.devinDir, "AGENTS.md"), "Same text.\n");
  const adopt = await publishDevin(publishInput(dirs, { agentsMd: "Same text.\n" }));
  expect(adopt.status).toBe("synced");
  if (adopt.status !== "synced") return;
  expect(adopt.agentsMd).toBe("linked");
  expect(adopt.conflicts).toEqual([]);
  expect((await lstat(join(dirs.devinDir, "AGENTS.md"))).isSymbolicLink()).toBe(true);

  // A devin dir whose AGENTS.md differs stays foreign.
  const dirs2 = await makePublishDirs();
  await writeText(join(dirs2.devinDir, "AGENTS.md"), "Hand edited, do not touch.\n");
  await writeText(join(dirs2.devinDir, "skills", "alpha", "SKILL.md"), "user's own skill");
  await writeSkill(dirs2.sourceSkillsDir, "alpha");
  const conflict = await publishDevin(
    publishInput(dirs2, { agentsMd: "Plugin text.\n", skills: ["alpha"] }),
  );
  expect(conflict.status).toBe("synced");
  if (conflict.status !== "synced") return;
  expect(conflict.agentsMd).toBe("conflict");
  expect(conflict.conflicts.sort()).toEqual(["AGENTS.md", "skills/alpha"]);
  expect(await readFile(join(dirs2.devinDir, "AGENTS.md"), "utf8")).toBe(
    "Hand edited, do not touch.\n",
  );
  expect((await lstat(join(dirs2.devinDir, "skills", "alpha"))).isDirectory()).toBe(true);
});

test("repeats are unchanged, updates relink and garbage-collect old texts", async () => {
  const dirs = await makePublishDirs();
  await writeSkill(dirs.sourceSkillsDir, "alpha");

  await publishDevin(publishInput(dirs, { agentsMd: "Version one.\n", skills: ["alpha"] }));
  const second = await publishDevin(
    publishInput(dirs, { agentsMd: "Version one.\n", skills: ["alpha"] }),
  );
  expect(second.status).toBe("synced");
  if (second.status !== "synced") return;
  expect(second.agentsMd).toBe("unchanged");
  expect(second.unchanged).toBe(1);
  expect(second.linked).toEqual([]);

  const third = await publishDevin(
    publishInput(dirs, { agentsMd: "Version two.\n", skills: ["alpha"] }),
  );
  expect(third.status).toBe("synced");
  if (third.status !== "synced") return;
  expect(third.agentsMd).toBe("relinked");
  expect(third.removedTexts).toBe(1);
  expect(await readFile(join(dirs.devinDir, "AGENTS.md"), "utf8")).toBe("Version two.\n");
  expect(await readdir(join(dirs.ownDir, "agents-md"))).toHaveLength(1);
});

test("unlinks skills that drop out and AGENTS.md when the text empties", async () => {
  const dirs = await makePublishDirs();
  await writeSkill(dirs.sourceSkillsDir, "alpha");
  await writeSkill(dirs.sourceSkillsDir, "beta");

  await publishDevin(publishInput(dirs, { agentsMd: "Text.\n", skills: ["alpha", "beta"] }));
  const shrunk = await publishDevin(publishInput(dirs, { agentsMd: "Text.\n", skills: ["beta"] }));
  expect(shrunk.status).toBe("synced");
  if (shrunk.status !== "synced") return;
  expect(shrunk.unlinked).toEqual(["alpha"]);
  await expect(lstat(join(dirs.devinDir, "skills", "alpha"))).rejects.toMatchObject({
    code: "ENOENT",
  });

  const emptied = await publishDevin(publishInput(dirs, { agentsMd: null, skills: [] }));
  expect(emptied.status).toBe("synced");
  if (emptied.status !== "synced") return;
  expect(emptied.agentsMd).toBe("unlinked");
  expect(emptied.unlinked).toEqual(["beta"]);
  await expect(lstat(join(dirs.devinDir, "AGENTS.md"))).rejects.toMatchObject({ code: "ENOENT" });
  // With no link and no wanted text left, the text copies are collected too.
  expect(await readdir(join(dirs.ownDir, "agents-md")).catch(() => [])).toHaveLength(0);
});

test("agentsMd null with a foreign or absent AGENTS.md is a no-op", async () => {
  const dirs = await makePublishDirs();
  await writeText(join(dirs.devinDir, "AGENTS.md"), "User file.\n");
  const report = await publishDevin(publishInput(dirs, { agentsMd: null }));
  expect(report.status).toBe("synced");
  if (report.status !== "synced") return;
  expect(report.agentsMd).toBe("none");
  expect(report.conflicts).toEqual([]);
  expect(await readFile(join(dirs.devinDir, "AGENTS.md"), "utf8")).toBe("User file.\n");
});

test("sweeps leftover staging files from an interrupted run", async () => {
  const dirs = await makePublishDirs();
  const leftoverDir = join(dirs.devinDir, ".bb-agent-instructions-tmp-stale1");
  const leftoverSkill = join(dirs.devinDir, "skills", ".bb-agent-instructions-tmp-stale2");
  await writeText(leftoverDir, "half written");
  await symlink(join(dirs.sourceSkillsDir), leftoverSkill);

  const report = await publishDevin(publishInput(dirs));
  expect(report.status).toBe("synced");
  await expect(lstat(leftoverDir)).rejects.toMatchObject({ code: "ENOENT" });
  await expect(lstat(leftoverSkill)).rejects.toMatchObject({ code: "ENOENT" });
  // The staging folder itself is cleaned up at the end of the run.
  await expect(lstat(join(dirs.ownDir, "tmp"))).rejects.toMatchObject({ code: "ENOENT" });
});

// --- end-to-end: server host + remote hosts ---

async function setupDevinFleet() {
  const serverDataDir = await makeTemp("devin-e2e-server-");
  const macHostDataDir = await makeTemp("devin-e2e-mac-");
  const otherHostDataDir = await makeTemp("devin-e2e-other-");
  const serverDevinDir = join(await makeTemp("devin-e2e-serverdevin-"), "devin");
  const macDevinDir = join(await makeTemp("devin-e2e-macdevin-"), "devin");
  const otherDevinDir = join(await makeTemp("devin-e2e-otherdevin-"), "devin");
  for (const dir of [serverDevinDir, macDevinDir, otherDevinDir]) {
    await mkdir(join(dir, "skills", "gitbutler"), { recursive: true });
  }

  const macHarness = experimental_createHostEntryHarness(
    createHostEntry({ devinDir: macDevinDir }),
    {
      experimental_paths: { dataDir: macHostDataDir, tempDir: join(macHostDataDir, "tmp") },
    },
  );
  const otherHarness = experimental_createHostEntryHarness(
    createHostEntry({ devinDir: otherDevinDir }),
    {
      experimental_paths: { dataDir: otherHostDataDir, tempDir: join(otherHostDataDir, "tmp") },
    },
  );
  cleanup.push(() => macHarness.experimental_dispose());
  cleanup.push(() => otherHarness.experimental_dispose());

  const harnesses = new Map([
    ["host_mac", macHarness],
    ["host_other", otherHarness],
  ]);

  const { bb, harness } = createFakePluginHost({
    pluginId: "agent-instructions",
    dataDir: serverDataDir,
    experimental_callHostRpc: (call) => {
      const target = harnesses.get(call.hostId);
      if (!target) throw new Error(`Unknown host ${call.hostId}`);
      return target.experimental_call(call.method as never, call.input as never);
    },
    sdk: {
      subscribe: () => () => undefined,
      system: {
        config: async () => ({ primaryHostId: "host_server" }) as never,
      },
      hosts: {
        list: async () => [
          makeHostResponse({ id: "host_server", name: "Dev PC", status: "connected" }),
          makeHostResponse({ id: "host_mac", name: "Dev Mac", status: "connected" }),
          makeHostResponse({ id: "host_other", name: "Build Linux", status: "connected" }),
        ],
      },
      providers: { list: async () => [] },
      projects: { list: async () => [] },
    },
  });
  cleanup.push(() => harness.lifecycle.dispose());
  await createPlugin({ devinDir: serverDevinDir })(bb);

  return {
    harness,
    serverSourceDir: join(serverDataDir, "plugins/agent-instructions/source"),
    macMirrorDir: join(macHostDataDir, "mirror"),
    serverDevinDir,
    macDevinDir,
    otherDevinDir,
  };
}

async function readDevinAgentsMd(devinDir: string): Promise<string> {
  return readFile(join(devinDir, "AGENTS.md"), "utf8");
}

test("end to end: sync populates every host's Devin dir with host-specific instructions and skills", async () => {
  const env = await setupDevinFleet();

  await writeText(join(env.serverSourceDir, "instructions/shared.md"), "Global doc.\n");
  await writeText(
    join(env.serverSourceDir, "rules/server-only.md"),
    "---\nname: Server\nenabled: true\nwhen:\n  hosts:\n    - host_server\n---\n\nServer host only.\n",
  );
  await writeText(
    join(env.serverSourceDir, "rules/mac-only.md"),
    "---\nname: Mac\nenabled: true\nwhen:\n  hosts:\n    - host_mac\n---\n\nMac host only.\n",
  );
  await writeText(
    join(env.serverSourceDir, "rules/codex-only.md"),
    "---\nname: Codex\nenabled: true\nwhen:\n  providers:\n    - codex\n---\n\nCodex only.\n",
  );
  await writeText(
    join(env.serverSourceDir, "rules/everywhere.md"),
    "---\nname: All\nenabled: true\n---\n\nEverywhere.\n",
  );
  await writeText(join(env.serverSourceDir, "skills/alpha/SKILL.md"), skillMd("alpha", "v1\n"));

  const synced = await env.harness.behavior.runCli(["sync"]);
  expect(synced.exitCode).toBe(0);
  await devinPublishesSettled(env.serverDevinDir);
  await devinPublishesSettled(env.macDevinDir);
  await devinPublishesSettled(env.otherDevinDir);

  // The server host gets global + everywhere + its own rule, never mac's or codex's.
  const serverText = await readDevinAgentsMd(env.serverDevinDir);
  expect(serverText).toContain("Global doc.");
  expect(serverText).toContain("Everywhere.");
  expect(serverText).toContain("Server host only.");
  expect(serverText).not.toContain("Mac host only.");
  expect(serverText).not.toContain("Codex only.");

  const macText = await readDevinAgentsMd(env.macDevinDir);
  expect(macText).toContain("Mac host only.");
  expect(macText).toContain("Everywhere.");
  expect(macText).not.toContain("Server host only.");
  expect(macText).not.toContain("Codex only.");

  const otherText = await readDevinAgentsMd(env.otherDevinDir);
  expect(otherText).toContain("Everywhere.");
  expect(otherText).not.toContain("Server host only.");
  expect(otherText).not.toContain("Mac host only.");

  // Skills are linked on every host; the foreign gitbutler folder survives.
  for (const dir of [env.serverDevinDir, env.macDevinDir, env.otherDevinDir]) {
    expect(await readFile(join(dir, "skills", "alpha", "SKILL.md"), "utf8")).toBe(
      skillMd("alpha", "v1\n"),
    );
    expect((await lstat(join(dir, "skills", "gitbutler"))).isDirectory()).toBe(true);
  }

  // A mirror edit on Dev Mac propagates to the server host's Devin and the other host's.
  await writeText(join(env.macMirrorDir, "instructions/shared.md"), "Edited on Mac.\n");
  await env.harness.behavior.runCli(["sync"]);
  await env.harness.behavior.runCli(["sync"]);
  await devinPublishesSettled(env.serverDevinDir);
  await devinPublishesSettled(env.macDevinDir);
  await devinPublishesSettled(env.otherDevinDir);

  expect(await readDevinAgentsMd(env.serverDevinDir)).toContain("Edited on Mac.");
  expect(await readDevinAgentsMd(env.macDevinDir)).toContain("Edited on Mac.");
  expect(await readDevinAgentsMd(env.otherDevinDir)).toContain("Edited on Mac.");

  // Disabling the skill removes its link everywhere; gitbutler stays.
  await writeText(join(env.serverSourceDir, "skills/alpha/.disabled"), "");
  await env.harness.behavior.runCli(["sync"]);
  await env.harness.behavior.runCli(["sync"]);
  await devinPublishesSettled(env.serverDevinDir);
  await devinPublishesSettled(env.macDevinDir);
  await devinPublishesSettled(env.otherDevinDir);

  for (const dir of [env.serverDevinDir, env.macDevinDir, env.otherDevinDir]) {
    await expect(lstat(join(dir, "skills", "alpha"))).rejects.toMatchObject({ code: "ENOENT" });
    expect((await lstat(join(dir, "skills", "gitbutler"))).isDirectory()).toBe(true);
  }
});

test("end to end: no Devin dir on a host skips that host without failing mirror sync", async () => {
  const env = await setupDevinFleet();
  await rm(env.otherDevinDir, { recursive: true, force: true });
  await writeText(join(env.serverSourceDir, "instructions/shared.md"), "Global doc.\n");

  const synced = await env.harness.behavior.runCli(["sync"]);
  expect(synced.exitCode).toBe(0);
  expect(await readDevinAgentsMd(env.serverDevinDir)).toContain("Global doc.");
  expect(await readDevinAgentsMd(env.macDevinDir)).toContain("Global doc.");
  // The removed Devin dir is never recreated by publishing.
  await expect(lstat(env.otherDevinDir)).rejects.toMatchObject({ code: "ENOENT" });
});
