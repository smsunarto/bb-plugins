import { afterEach, describe, expect, test, vi } from "vite-plus/test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import {
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  readlink,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { Layer } from "effect";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative } from "node:path";
import { within } from "../test/within.ts";
import { treeSha } from "../../core/tree-sha.ts";
import { openService } from "../test/service.ts";
import * as publisherModule from "./publisher.ts";
import { turnsEnded } from "./turns.ts";
import { pluginFolder, publish, PublishStopped, type PublishSource } from "./user-tier.ts";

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

const asRoot = process.getuid?.() === 0;
/** macOS disks usually ignore case; Linux ones usually do not. */
const CASE_INSENSITIVE = (() => {
  const dir = mkdtempSync(join(tmpdir(), "publish-case-"));
  writeFileSync(join(dir, "Case"), "");
  const result = existsSync(join(dir, "case"));
  rmSync(dir, { recursive: true });
  return result;
})();

describe("publish", () => {
  test("delivers each skill through a relative link to a read-only tree, and global text as AGENTS.md", async () => {
    const dir = await dataDir();
    const report = await publish(dir, PLUGIN, v1());
    expect(report.linked.toSorted()).toEqual(["dev", "probe"]);
    expect(report.agentsMd).toBe("linked");
    expect(report.conflicts).toEqual([]);

    const probe = join(dir, "skills/probe");
    expect((await lstat(probe)).isSymbolicLink()).toBe(true);
    expect(isAbsolute(await readlink(probe))).toBe(false);
    expect(await readFile(join(probe, "SKILL.md"), "utf8")).toContain("name: probe");
    expect(new Uint8Array(await readFile(join(probe, "assets/blob.bin")))).toEqual(BLOB);
    expect((await stat(join(probe, "scripts/run.sh"))).mode & 0o777).toBe(0o555);
    expect((await stat(join(probe, "SKILL.md"))).mode & 0o777).toBe(0o444);
    if (!asRoot) {
      await expect(writeFile(join(probe, "SKILL.md"), "edited")).rejects.toThrow();
      await expect(writeFile(join(probe, "new.md"), "added")).rejects.toThrow();
    }
    expect(await readFile(join(dir, "AGENTS.md"), "utf8")).toBe("Global A\n\nGlobal B\n");

    const again = await publish(dir, PLUGIN, v1());
    expect(again).toMatchObject({
      linked: [],
      relinked: [],
      unlinked: [],
      unchanged: 2,
      agentsMd: "unchanged",
      removed: 0,
    });
  });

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

  test("a skill that changes while it is being published is never built under its old hash", async () => {
    const dir = await dataDir();
    const good = v1();
    const changed: PublishSource = {
      publishable: good.publishable,
      docs: good.docs,
      skillFiles: (name) =>
        name === "probe" ? [skillMd("probe", "Newer.\n")] : good.skillFiles(name),
    };
    const report = await publish(dir, PLUGIN, changed);
    expect(report.deferred).toEqual(["probe"]);
    expect(report.failed).toEqual([]);
    await publish(dir, PLUGIN, good);
    expect(await readFile(join(dir, "skills/probe/SKILL.md"), "utf8")).toContain("scripts/run.sh");
  });

  test("a skill or doc that leaves the catalog loses its link", async () => {
    const dir = await dataDir();
    await publish(dir, PLUGIN, v1());
    const report = await publish(dir, PLUGIN, catalog({ dev: [skillMd("dev")] }, ["off:Hidden"]));
    expect(report).toMatchObject({ unlinked: ["probe"], unchanged: 1, agentsMd: "unlinked" });
    expect(existsSync(join(dir, "skills/probe"))).toBe(false);
    expect(existsSync(join(dir, "AGENTS.md"))).toBe(false);
    expect(await readFile(join(dir, "skills/dev/SKILL.md"), "utf8")).toContain("name: dev");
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

  test("a run that stopped part way through is finished by the next one", async () => {
    const dir = await dataDir();
    const good = v1();
    // Stop while writing probe's second file, after dev is published. Its bytes
    // are read once to check the hash and again to write them.
    const crashing: PublishSource = {
      publishable: good.publishable,
      docs: good.docs,
      skillFiles: async (name) => {
        const files = await good.skillFiles(name);
        if (name !== "probe") return files;
        return files.map((f, i) => {
          let reads = 0;
          return {
            path: f.path,
            executable: f.executable,
            get bytes(): Uint8Array {
              if (i > 0 && ++reads > 1) throw new Error("stopped");
              return f.bytes;
            },
          };
        });
      },
    };
    // One skill failing does not hold back the others.
    const stopped = await publish(dir, PLUGIN, crashing);
    expect(stopped.failed).toEqual([{ name: "probe", error: "stopped" }]);
    expect(stopped.linked).toEqual(["dev"]);
    expect(stopped.agentsMd).toBe("linked");

    await publish(dir, PLUGIN, good);
    const clean = await dataDir();
    await publish(clean, PLUGIN, good);
    expect(await snapshot(dir)).toEqual(await snapshot(clean));
  });

  test.skipIf(!CASE_INSENSITIVE)(
    "on a case-insensitive disk, a user's differently cased entry is a clash",
    async () => {
      const dir = await dataDir();
      const outside = await dataDir();
      await mkdir(join(dir, "skills/Probe"), { recursive: true });
      await writeFile(join(dir, "skills/Probe/SKILL.md"), "mine");
      await symlink(outside, join(dir, "skills/Dev"));
      const report = await publish(dir, PLUGIN, v1());
      expect(report.conflicts.toSorted()).toEqual(["skills/dev", "skills/probe"]);
      expect(await readlink(join(dir, "skills/Dev"))).toBe(outside);
      expect(await readFile(join(dir, "skills/Probe/SKILL.md"), "utf8")).toBe("mine");
    },
  );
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
  test("stop ends a running publish before it links anything and refuses new runs", async () => {
    const dir = await dataDir();
    const { source, reached, release } = held(v1());
    const publisher = await openPublisher(dir, source);

    // Outcomes are taken at once: stop rejects a queued run synchronously.
    const running = publisher.run().catch((error: unknown) => error);
    const queued = publisher.run().catch((error: unknown) => error);
    await reached;
    const stopped = publisher.stop();
    release();

    expect(await running).toBeInstanceOf(PublishStopped);
    expect(await queued).toBeInstanceOf(PublishStopped);
    await stopped;
    await expect(publisher.run()).rejects.toBeInstanceOf(PublishStopped);
    expect(existsSync(join(dir, "skills"))).toBe(false);
    expect(existsSync(join(dir, "AGENTS.md"))).toBe(false);
    // A stop is not a failed publish.
    expect(publisher.last()).toBeNull();
  });

  test("stop lets go of a run that never ends, by its deadline, and later publishes still run", async () => {
    const dir = await dataDir();
    warnings.length = 0;
    const reached = gate();
    const stuck: PublishSource = {
      ...v1(),
      // I/O that never returns and ignores the abort.
      skillFiles: () => {
        reached.open();
        return new Promise<never>(() => {});
      },
    };
    const publisher = await openPublisher(dir, stuck, { graceMs: 50 });
    const running = publisher.run().catch((error: unknown) => error);
    await reached.opened;

    expect(await within(publisher.stop().then(() => "stopped"))).toBe("stopped");
    expect(await within(running)).toBeInstanceOf(PublishStopped);
    expect(warnings).toHaveLength(1);

    const module = await freshCopy();
    const fresh = await openPublisher(dir, catalog({}, ["Global C"]), { module });
    expect(await within(fresh.run().then((report) => report.agentsMd))).toBe("linked");
  });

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

  test("publishers on one data dir, even from separate module copies, never overlap", async () => {
    const dir = await dataDir();
    const module = await freshCopy();

    const first = held(v1());
    const order: string[] = [];
    const next = catalog({ dev: [skillMd("dev", "New.\n")] }, ["Global C"]);
    const second: PublishSource = {
      ...next,
      publishable: () => {
        order.push("second started");
        return next.publishable();
      },
    };
    const older = await openPublisher(dir, first.source);
    const newer = await openPublisher(dir, second, { module });

    const firstRun = older.run().then((report) => {
      order.push("first finished");
      return report;
    });
    await first.reached;
    const secondRun = newer.run();
    // Give the second run every chance to start early.
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(order).toEqual([]);
    first.release();

    expect((await firstRun).failed).toEqual([]);
    expect((await secondRun).failed).toEqual([]);
    expect(order).toEqual(["first finished", "second started"]);
    // The newer catalog is what agents see.
    expect(existsSync(join(dir, "skills/probe"))).toBe(false);
    expect(await readFile(join(dir, "AGENTS.md"), "utf8")).toBe("Global C\n");
  });
});

describe("publish chain across instances", () => {
  test("stopping one instance never lets the other's next run overlap its running one", async () => {
    const dir = await dataDir();
    const module = await freshCopy();
    // The new instance's catalog: beta on at first, then the user disables it.
    let betaOn = true;
    let doc = "DOC_V1";
    let running = 0;
    let most = 0;
    const reached = gate();
    const release = gate();
    let holdBeta = true;
    const skills = { alpha: [skillMd("alpha")], beta: [skillMd("beta")] };
    const newer: PublishSource = {
      publishable: () => {
        most = Math.max(most, ++running);
        return catalog(betaOn ? skills : { alpha: skills.alpha }).publishable();
      },
      docs: () => [{ body: doc, enabled: true }],
      async skillFiles(name) {
        if (name === "beta" && holdBeta) {
          holdBeta = false;
          reached.open();
          await release.opened;
        }
        return skills[name as keyof typeof skills];
      },
    };
    const track = <T>(run: Promise<T>) => run.finally(() => running--);
    const older = await openPublisher(dir, catalog({}));
    const current = await openPublisher(dir, newer, { module });

    const boot = track(current.run());
    await reached.opened;
    // A late run on the old instance, queued behind the boot publish, then its dispose.
    const late = older.run().catch((error: unknown) => error);
    expect(await within(older.stop().then(() => "stopped"))).toBe("stopped");
    expect(await late).toBeInstanceOf(PublishStopped);
    let settled = false;
    void turnsEnded(pluginFolder(dir, PLUGIN)).then(() => (settled = true));

    betaOn = false;
    doc = "DOC_V2";
    const next = track(current.run());
    expect(
      await within(
        next.then(() => "finished"),
        100,
      ),
    ).toBe("pending");
    expect(settled).toBe(false);
    release.open();
    await boot;
    await next;

    expect(most).toBe(1);
    expect(settled).toBe(true);
    expect(existsSync(join(dir, "skills/beta"))).toBe(false);
    expect(await readFile(join(dir, "AGENTS.md"), "utf8")).toBe("DOC_V2\n");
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

  test("an abort during a read that ignores it stages nothing", async () => {
    const dir = await dataDir();
    const controller = new AbortController();
    const base = catalog({ probe: [skillMd("probe")] });
    const source: PublishSource = {
      ...base,
      skillFiles(name) {
        controller.abort();
        return base.skillFiles(name);
      },
    };
    await expect(publish(dir, PLUGIN, source, controller.signal)).rejects.toBeInstanceOf(
      PublishStopped,
    );
    expect(existsSync(join(dir, "plugins", PLUGIN, "publish-tmp"))).toBe(false);
  });

  test("an abort while a skill's files are written leaves no finished tree", async () => {
    const dir = await dataDir();
    const controller = new AbortController();
    const files = [skillMd("probe"), file("a.md", "a\n"), file("b.md", "b\n")];
    // a.md's bytes are read to list and verify the catalog too; abort on the
    // read that writes it, once its staged tree exists, with b.md still to come.
    const staging = join(dir, "plugins", PLUGIN, "publish-tmp");
    const bytes = files[1]!.bytes;
    Object.defineProperty(files[1]!, "bytes", {
      get() {
        if (existsSync(staging) && readdirSync(staging).some((n) => n.startsWith("tree-")))
          controller.abort();
        return bytes;
      },
    });
    await expect(
      publish(dir, PLUGIN, catalog({ probe: files }), controller.signal),
    ).rejects.toBeInstanceOf(PublishStopped);
    const trees = join(dir, "plugins", PLUGIN, "skill-trees");
    expect(await readdir(trees).catch(() => [])).toEqual([]);
    expect(existsSync(join(dir, "skills/probe"))).toBe(false);
  });

  test("a read that gives up on abort stops the run, and the next skill is never read", async () => {
    const dir = await dataDir();
    const controller = new AbortController();
    const base = catalog({ alpha: [skillMd("alpha")], beta: [skillMd("beta")] });
    const read: string[] = [];
    let received: AbortSignal | undefined;
    const source: PublishSource = {
      ...base,
      skillFiles(name, signal) {
        read.push(name);
        received = signal;
        controller.abort();
        signal?.throwIfAborted();
        return base.skillFiles(name);
      },
    };
    await expect(publish(dir, PLUGIN, source, controller.signal)).rejects.toBeInstanceOf(
      PublishStopped,
    );
    expect(received).toBe(controller.signal);
    expect(read).toEqual(["alpha"]);
  });
});
