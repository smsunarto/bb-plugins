import { afterEach, expect, test } from "vite-plus/test";
import { spawnSync } from "node:child_process";
import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createFakePluginHost, makeHostResponse } from "@get-bb/plugin-sdk/testing";
import { experimental_createHostEntryHarness } from "@get-bb/plugin-sdk/testing/host";
import { createHostEntry } from "../../host.ts";
import { createPlugin } from "../server.ts";
import { linkDevin, resolveDevinDir } from "../../files/devin-links.ts";
import { turnsEnded } from "./turns.ts";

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
  overrides: Partial<Parameters<typeof linkDevin>[0]> = {},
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

test("resolveDevinDir: BB_DEVIN_CONFIG_DIR sets the path or disables", () => {
  expect(resolveDevinDir({ env: { BB_DEVIN_CONFIG_DIR: "/custom/devin" } })).toBe(
    resolve("/custom/devin"),
  );
  for (const off of ["", "  ", "0", "off", "OFF"]) {
    expect(resolveDevinDir({ env: { BB_DEVIN_CONFIG_DIR: off } })).toBeNull();
  }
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

test("adopts an identical regular AGENTS.md but a hand-edited one is a conflict left untouched", async () => {
  const dirs = await makePublishDirs();

  // Seamless adoption: the exact target text already sits there as a regular file.
  await writeText(join(dirs.devinDir, "AGENTS.md"), "Same text.\n");
  const adopt = await linkDevin(publishInput(dirs, { agentsMd: "Same text.\n" }));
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
  const conflict = await linkDevin(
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
  await turnsEnded(env.serverDevinDir);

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
  await turnsEnded(env.serverDevinDir);

  expect(await readDevinAgentsMd(env.serverDevinDir)).toContain("Edited on Mac.");
  expect(await readDevinAgentsMd(env.macDevinDir)).toContain("Edited on Mac.");
  expect(await readDevinAgentsMd(env.otherDevinDir)).toContain("Edited on Mac.");

  // Disabling the skill removes its link everywhere; gitbutler stays.
  await writeText(join(env.serverSourceDir, "skills/alpha/.disabled"), "");
  await env.harness.behavior.runCli(["sync"]);
  await env.harness.behavior.runCli(["sync"]);
  await turnsEnded(env.serverDevinDir);

  for (const dir of [env.serverDevinDir, env.macDevinDir, env.otherDevinDir]) {
    await expect(lstat(join(dir, "skills", "alpha"))).rejects.toMatchObject({ code: "ENOENT" });
    expect((await lstat(join(dir, "skills", "gitbutler"))).isDirectory()).toBe(true);
  }
});
