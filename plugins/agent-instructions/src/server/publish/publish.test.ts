import { afterEach, describe, expect, test, vi } from "vite-plus/test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import {
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  readlink,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { Layer } from "effect";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { within } from "../test/within.ts";
import { treeSha } from "../../core/tree-sha.ts";
import { openService } from "../test/service.ts";
import * as publisherModule from "./publisher.ts";
import { publish, PublishStopped, type PublishSource } from "./user-tier.ts";

const PLUGIN = "agent-instructions";
const cleanup: string[] = [];
afterEach(async () => {
  for (const dir of cleanup.splice(0)) {
    // Published trees are read-only; let rm clear them.
    spawnSync("chmod", ["-R", "u+w", dir]);
    await rm(dir, { recursive: true, force: true });
  }
});

async function dataDir() {
  const dir = await mkdtemp(join(tmpdir(), "publish-"));
  cleanup.push(dir);
  return dir;
}

type File = { path: string; executable: boolean; bytes: Uint8Array };
const file = (path: string, content: string | Uint8Array, executable = false): File => ({
  path,
  executable,
  bytes: typeof content === "string" ? Buffer.from(content) : content,
});
const skillMd = (name: string, body = "") =>
  file("SKILL.md", `---\nname: ${name}\ndescription: The ${name} skill.\n---\n${body}`);

/** A catalog with these skills and docs; a doc starting with "off:" is disabled. */
function catalog(skills: Record<string, File[]>, docs: string[] = []): PublishSource {
  return {
    publishable: () =>
      Object.entries(skills)
        .sort(([a], [b]) => (a < b ? -1 : 1))
        .map(([name, files]) => ({
          name,
          treeSha: treeSha(
            files.map((f) => ({
              path: f.path,
              executable: f.executable,
              bytes: f.bytes,
              sha256: createHash("sha256").update(f.bytes).digest("hex"),
            })),
          ),
        })),
    skillFiles: (name) => skills[name] ?? [],
    docs: () =>
      docs.map((body) => ({ body: body.replace(/^off:/, ""), enabled: !body.startsWith("off:") })),
  };
}

const BLOB = new Uint8Array([0, 255, 1, 254, 2]);
const v1 = () =>
  catalog(
    {
      probe: [
        skillMd("probe", "Run `scripts/run.sh`.\n"),
        file("scripts/run.sh", "#!/bin/sh\necho ok\n", true),
        file("assets/blob.bin", BLOB),
      ],
      dev: [skillMd("dev")],
    },
    ["Global A", "off:Hidden", "Global B"],
  );

/** Every path under `dir` with its type and permission bits, for comparing whole trees. */
async function snapshot(dir: string): Promise<string[]> {
  const out: string[] = [];
  async function walk(current: string) {
    for (const name of (await readdir(current)).sort()) {
      const path = join(current, name);
      const info = await lstat(path);
      const kind = info.isSymbolicLink()
        ? `-> ${await readlink(path)}`
        : info.isDirectory()
          ? "dir"
          : "file";
      out.push(`${relative(dir, path)} ${kind} ${(info.mode & 0o777).toString(8)}`);
      if (info.isDirectory()) await walk(path);
    }
  }
  await walk(dir);
  return out;
}

describe("publish", () => {
  test("an edit moves the link and removes the copy it replaced", async () => {
    const dir = await dataDir();
    await publish(dir, PLUGIN, v1());
    const oldProbe = await realpath(join(dir, "skills/probe"));
    const oldText = await realpath(join(dir, "AGENTS.md"));

    const v2 = catalog({ probe: [skillMd("probe", "Edited.\n")], dev: [skillMd("dev")] }, [
      "Global C",
    ]);
    const report = await publish(dir, PLUGIN, v2);
    expect(report).toMatchObject({
      relinked: ["probe"],
      unchanged: 1,
      agentsMd: "relinked",
      removed: 2,
    });
    expect(await readFile(join(dir, "skills/probe/SKILL.md"), "utf8")).toContain("Edited.");
    expect(existsSync(join(dir, "skills/probe/scripts/run.sh"))).toBe(false);
    expect(await readFile(join(dir, "AGENTS.md"), "utf8")).toBe("Global C\n");
    expect(existsSync(oldProbe)).toBe(false);
    expect(existsSync(oldText)).toBe(false);
  });

  test("entries the plugin did not make are left alone, and a clash is reported", async () => {
    const dir = await dataDir();
    const outside = await dataDir();
    await mkdir(join(dir, "skills/probe"), { recursive: true });
    await writeFile(join(dir, "skills/probe/SKILL.md"), "mine");
    await mkdir(join(dir, "skills/own"));
    await writeFile(join(dir, "skills/own/SKILL.md"), "also mine");
    await symlink(outside, join(dir, "skills/elsewhere"));
    await writeFile(join(dir, "AGENTS.md"), "hand written");
    const before = await snapshot(dir);

    const source = catalog(
      { probe: [skillMd("probe")], elsewhere: [skillMd("elsewhere")], dev: [skillMd("dev")] },
      ["Global A"],
    );
    const report = await publish(dir, PLUGIN, source);
    expect(report.conflicts.toSorted()).toEqual(["AGENTS.md", "skills/elsewhere", "skills/probe"]);
    expect(report.linked).toEqual(["dev"]);
    expect(report.agentsMd).toBe("conflict");
    const userTier = (await snapshot(dir)).filter(
      (line) => !line.startsWith("plugins") && !line.startsWith("skills/dev"),
    );
    expect(userTier).toEqual(before);
    expect(await readFile(join(dir, "AGENTS.md"), "utf8")).toBe("hand written");
  });
});

/** A promise and the function that resolves it. */
function gate() {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => (open = resolve));
  return { open, opened };
}

/** `source`, except that `skillFiles` waits for `release` after telling `reached`. */
function held(source: PublishSource) {
  const reached = gate();
  const release = gate();
  const wrapped: PublishSource = {
    ...source,
    async skillFiles(name) {
      reached.open();
      await release.opened;
      return source.skillFiles(name);
    },
  };
  return { source: wrapped, reached: reached.opened, release: release.open };
}

const warnings: string[] = [];

/** One plugin instance's publisher on `dir`, on a runtime of its own as in bb. */
function openPublisher(
  dir: string,
  source: PublishSource,
  { graceMs = 1_000, module = publisherModule } = {},
) {
  const bb = { server: { experimental_dataDir: dir }, pluginId: PLUGIN } as never;
  return openService(
    module.Publisher,
    Layer.effect(module.Publisher, module.makePublisher(bb, source, { graceMs })),
    { warn: (message) => void warnings.push(message) },
  );
}

/** The module and all it imports, loaded again, as bb does for a reload's new instance. */
async function freshCopy(): Promise<typeof publisherModule> {
  vi.resetModules();
  const copy = await import("./publisher.ts");
  expect(copy.makePublisher).not.toBe(publisherModule.makePublisher);
  return copy;
}

describe("Publisher", () => {
  test("stop rejects this instance's queued runs at once and waits for no other instance", async () => {
    const dir = await dataDir();
    const module = await freshCopy();
    const other = held(v1());
    const newer = await openPublisher(dir, other.source, { module });
    const older = await openPublisher(dir, v1());

    const newerRun = newer.run();
    await other.reached;
    // Queued behind the other instance's run, which is held.
    const queued = older.run().catch((error: unknown) => error);
    expect(await within(older.stop().then(() => "stopped"))).toBe("stopped");
    expect(await within(queued)).toBeInstanceOf(PublishStopped);

    other.release();
    expect((await newerRun).failed).toEqual([]);
  });
});

describe("publish with an abort signal", () => {
  test("an aborted signal writes nothing, even for a catalog with only docs", async () => {
    const dir = await dataDir();
    const controller = new AbortController();
    controller.abort();
    await expect(
      publish(dir, PLUGIN, catalog({}, ["Doc"]), controller.signal),
    ).rejects.toBeInstanceOf(PublishStopped);
    expect(await readdir(dir)).toEqual([]);
  });
});
