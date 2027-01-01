import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, onTestFinished, test, vi } from "vite-plus/test";
import {
  captainSession,
  deferred,
  expectCliOk,
  newCaptain,
  seedTaskOwner,
  taskCalls,
} from "../../test/test-host.ts";
import { SWITCH_ARGS } from "../../test/tasks-v2-fake.ts";
import { listOutside, openKeyTest, PURGE_AFTER_MS, purgeFolders } from "./drive-purge.ts";

/** `opened` runs right after the server opened a folder. */
const disk = vi.hoisted(() => ({ opened: null as ((path: string) => void) | null }));
vi.mock("node:fs/promises", async (original) => {
  const actual = await original<typeof import("node:fs/promises")>();
  const open: typeof actual.open = async (path, ...rest) => {
    const handle = await actual.open(path, ...rest);
    disk.opened?.(String(path));
    return handle;
  };
  return { ...actual, open };
});

const DAY = 24 * 60 * 60_000;
const HOUR = 60 * 60_000;

const write = (dir: string, ...paths: string[]) => {
  for (const path of paths) {
    fs.mkdirSync(dirname(join(dir, path)), { recursive: true });
    fs.writeFileSync(join(dir, path), path);
  }
};
/** Every entry below `dir`, links and empty folders included. */
const tree = (dir: string) =>
  fs
    .readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((e) => !e.isDirectory() || fs.readdirSync(join(e.parentPath, e.name)).length === 0)
    .map((e) => join(e.parentPath, e.name).slice(dir.length + 1))
    .sort();

/** A Captain whose files are written now; `later(days)` moves the clock on from there. */
async function session(options: Parameters<typeof captainSession>[0] = {}) {
  const s = await captainSession(options);
  const drive = join(s.host.storageRoot, s.captainId);
  const start = Date.now();
  s.host.setNow(start);
  return Object.assign(s, {
    drive,
    later: (days: number) => s.host.setNow(Date.now() + days * DAY),
    purge: (...extra: string[]) => s.as(["drive", "purge", ...extra]),
  });
}

describe("bb captain drive purge", () => {
  test("lists what would go and changes nothing; --delete deletes exactly that", async () => {
    const { drive, later, purge, asJson } = await session();
    write(drive, "tmp/note.md", "tmp/BBP-90/brief.md", "tmp/BBP-90/shots/a.png", "crew/BBP-90.md");
    later(4);
    write(drive, "tmp/BBP-90/new.md");
    // Written just now by the real clock, so not yet old by the Captain's.
    fs.utimesSync(join(drive, "tmp/BBP-90/new.md"), 0, (Date.now() + 4 * DAY) / 1000);
    const before = tree(drive);
    const listed = await purge();
    expectCliOk(listed);
    expect(listed.stdout.trim().split("\n")).toEqual([
      "tmp/BBP-90  would delete  2 files, 41 B",
      "crew  would delete  1 file, 14 B",
      "tmp  would delete  1 file, 11 B",
      "total  would delete  4 files, 66 B, 1 empty folder",
      "rest  kept  0 files, 0 B of open tasks; 1 file, 17 B changed in the last 3 days",
    ]);
    expect(tree(drive)).toEqual(before);

    const { json } = await asJson(["drive", "purge", "--delete"]);
    expect(json.results).toContainEqual({
      id: "total",
      ok: true,
      state: "deleted",
      files: 4,
      bytes: 66,
      emptyFolders: 1,
    });
    expect(tree(drive)).toEqual(["CAPTAIN.md", "CREW.md", "NOTES.md", "crew", "tmp/BBP-90/new.md"]);
    expect((await purge("--delete")).stdout).toContain("total  deleted  0 files, 0 B");
  });

  test("a file goes after 3 full days, counted from when it was put there", async () => {
    const { host, drive, purge } = await session();
    write(drive, "tmp/unpacked.md");
    // As unzip, tar and cp -p leave it: the date is that of the content.
    fs.utimesSync(join(drive, "tmp/unpacked.md"), 1, 1);
    const at = fs.statSync(join(drive, "tmp/unpacked.md")).ctimeMs;
    host.setNow(at + PURGE_AFTER_MS - 1);
    expectCliOk(await purge("--delete"));
    expect(fs.existsSync(join(drive, "tmp/unpacked.md"))).toBe(true);
    host.setNow(at + PURGE_AFTER_MS);
    expectCliOk(await purge("--delete"));
    expect(fs.existsSync(join(drive, "tmp/unpacked.md"))).toBe(false);
  });

  test("the key of an open task keeps a file or folder until the task is done or canceled", async () => {
    const { host, captainId, drive, later, purge, as } = await session();
    const mine = host.addTask("BBP-261");
    seedTaskOwner(host.server.store, captainId, mine.id, "BBP-261");
    host.addTask("BBP-300", { status: "backlog" });
    const kept = [
      "tmp/BBP-261/a/b.md",
      "tmp/bbp261-shot.png",
      "tmp/shots/Bbp_261/x.png",
      "crew/BBP-261-steps.json",
      "crew/BBP-300.md",
    ];
    const gone = ["tmp/BBP-26/a.md", "tmp/BBP-2610.md", "tmp/BBP-9/a.md", "crew/261.md"];
    write(drive, ...kept, ...gone);
    fs.mkdirSync(join(drive, "tmp/BBP-261/empty"));
    later(30);
    expectCliOk(await purge("--delete"));
    const rules = ["CAPTAIN.md", "CREW.md", "NOTES.md"];
    expect(tree(drive)).toEqual([...rules, ...kept, "tmp/BBP-261/empty"].sort());

    expectCliOk(await as(["task", "status", "BBP-261", "done"]));
    expectCliOk(await purge("--delete"));
    expect(tree(drive)).toEqual([...rules, "crew/BBP-300.md", "tmp"].sort());
  });

  test("an owned task Linear no longer shows counts as open", async () => {
    const { host, captainId, drive, later, purge } = await session();
    seedTaskOwner(host.server.store, captainId, "00000000-0000-4000-8000-000000009999", "OLD-7");
    write(drive, "tmp/OLD-7/a.md", "tmp/OLD-8/a.md");
    later(4);
    expectCliOk(await purge("--delete"));
    expect(tree(join(drive, "tmp"))).toEqual(["OLD-7/a.md"]);
  });

  test("a renamed task keeps the files under its old key too", async () => {
    const { host, captainId, drive, later, purge } = await session();
    const renamed = host.addTask("BBP-12");
    seedTaskOwner(host.server.store, captainId, renamed.id, "OLD-7");
    write(drive, "tmp/OLD-7/a.md", "tmp/BBP-12/a.md", "tmp/OLD-8/a.md");
    later(4);
    expectCliOk(await purge("--delete"));
    expect(tree(join(drive, "tmp"))).toEqual(["BBP-12/a.md", "OLD-7/a.md"]);
  });

  test("asks Linear about an owned task only when the open ones do not settle it", async () => {
    const { host, captainId, purge } = await session();
    /** The ids asked for by id during one purge. */
    const asked = async () => {
      const before = taskCalls(host, "listTasks").length;
      expectCliOk(await purge());
      return taskCalls(host, "listTasks")
        .slice(before)
        .map(({ input }) => (input as { filter: { kind: string; taskIds?: string[] } }).filter)
        .filter(({ taskIds }) => taskIds !== undefined)
        .map(({ taskIds }) => taskIds);
    };
    const open = host.addTask("BBP-1");
    seedTaskOwner(host.server.store, captainId, open.id, "BBP-1");
    expect(await asked()).toEqual([]);
    const closed = host.addTask("BBP-2", { status: "done" });
    seedTaskOwner(host.server.store, captainId, closed.id, "BBP-2");
    const byId = await asked();
    expect(byId.length).toBeGreaterThan(0);
    expect(new Set(byId.flat())).toEqual(new Set([closed.id]));
  });

  test("never deletes outside tmp/ and crew/, however old, and lists it", async () => {
    const { drive, later, purge, asJson } = await session();
    const outside = [
      "archive/tmp/old.md",
      "briefs/a.md",
      "findings/a.md",
      "reports/a.md",
      "tmp2/a.md",
      "crew-old/a.md",
      "data/crew/a.md",
      "repos/BBP.md",
      "skills/x/SKILL.md",
      "backup.log",
      ".hidden/a",
      `${"long".repeat(50)}/a.md`,
    ];
    write(drive, ...outside, "tmp/a.md");
    fs.mkdirSync(join(drive, "empty"));
    const before = tree(drive);
    later(400);
    const listed = await asJson(["drive", "purge"]);
    expect(listed.json.results.filter((r) => r["state"] === "outside").map((r) => r["id"])).toEqual(
      expect.arrayContaining(["archive", "data", "empty", ".hidden", "."]),
    );
    expect(listed.json.results).toContainEqual(
      expect.objectContaining({ id: "archive", files: 1, bytes: 18, partial: false }),
    );
    expect(listed.json.results.map((r) => r["path"])).toContain("long".repeat(50));
    expectCliOk(await purge("--delete"));
    expect(tree(drive).filter((path) => path !== "tmp")).toEqual(
      before.filter((path) => path !== "tmp/a.md"),
    );
  });

  test("a folder whose name differs from tmp or crew only in case is outside", async () => {
    const { drive, later, purge, asJson } = await session();
    fs.rmSync(join(drive, "tmp"), { recursive: true });
    write(drive, "Tmp/a.md", "CREW/a.md");
    later(400);
    const { json } = await asJson(["drive", "purge"]);
    expect(json.results.filter((r) => r["state"] === "outside").map((r) => r["id"])).toEqual(
      expect.arrayContaining(["CREW", "Tmp"]),
    );
    expectCliOk(await purge("--delete"));
    expect(tree(drive)).toEqual(expect.arrayContaining(["CREW/a.md", "Tmp/a.md"]));
  });

  test("an entry that cannot be deleted has its path in --json", async () => {
    const { drive, later, asJson } = await session();
    write(drive, "tmp/locked/a.md");
    fs.chmodSync(join(drive, "tmp/locked"), 0o500);
    onTestFinished(() => fs.chmodSync(join(drive, "tmp/locked"), 0o700));
    later(4);
    const { json } = await asJson(["drive", "purge", "--delete"]);
    expect(json.results).toContainEqual(
      expect.objectContaining({ state: "failed", path: "tmp/locked/a.md", reason: "EACCES" }),
    );
  });

  test("a full tmp/ still prints a short list", async () => {
    const { drive, later, purge, asJson } = await session();
    write(drive, ...Array.from({ length: 60 }, (_, i) => `tmp/run-${i}/a.md`));
    write(drive, ...Array.from({ length: 60 }, (_, i) => `old-${i}/a.md`));
    later(4);
    const { stdout } = await purge();
    expect(stdout.trim().split("\n")).toHaveLength(44);
    expect(stdout).toContain("40 more folders  would delete  40 files");
    expect(stdout).toContain("40 more folders  outside  40 files");
    // The sweep has to see every folder it may clean up.
    const { json } = await asJson(["drive", "purge"]);
    expect(json.results.filter((r) => r["state"] === "outside")).toHaveLength(60);
  });

  test("only the Captain runs it, on its own Drive", async () => {
    const { host, captainId, drive, later, run } = await session();
    const other = await newCaptain(host, ["--name", "Other", "--repo", "rampage"]);
    host.addThread({ id: "thr_crew", parentThreadId: captainId });
    host.addThread({ id: "thr_stranger" });
    write(drive, "tmp/a.md", "crew/a.md");
    later(4);
    const purge = (thread?: string, ...extra: string[]) =>
      run(["drive", "purge", "--delete", ...extra], thread);
    for (const thread of ["thr_crew", "thr_stranger", undefined]) {
      const { exitCode, stderr } = await purge(thread);
      expect(exitCode).toBe(1);
      expect(stderr).toContain("only a Captain itself purges its Drive, in its own thread");
      expect(stderr).toContain("ask the Captain to run it");
      expect(stderr).not.toMatch(/--captain|the user/u);
    }
    expect((await purge(undefined, "--captain", captainId)).exitCode).not.toBe(0);
    expect((await purge(other, "--captain", captainId)).exitCode).not.toBe(0);
    expectCliOk(await purge(other));
    expect(tree(drive)).toEqual(expect.arrayContaining(["crew/a.md", "tmp/a.md"]));
  });

  test("deletes nothing and says why when the open tasks cannot be read", async () => {
    const { host, drive, later, purge } = await session();
    write(drive, "tmp/a.md");
    later(4);
    host.tasks.down = true;
    for (const extra of [[], ["--delete"]]) {
      const refused = await purge(...extra);
      expect(refused.exitCode).toBe(1);
      expect(refused.stderr).toContain("captain drive purge refused: 1 blocker");
      expect(refused.stderr).toContain("Captain cannot reach Linear right now");
    }
    expect(fs.existsSync(join(drive, "tmp/a.md"))).toBe(true);
  });

  test("deletes nothing during maintenance, a move or an archive", async () => {
    const { host, captainId, drive, later, purge, as } = await session();
    const { store } = host.server;
    write(drive, "tmp/a.md");
    later(4);
    const refused = async (why: string) => {
      const result = await purge("--delete");
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain(why);
      expect(fs.existsSync(join(drive, "tmp/a.md"))).toBe(true);
    };
    await store.withArchive(captainId, () => refused("Captain is archiving"));
    await store.withMaintenance(captainId, host.now(), () => refused("Captain is moving"));
    expectCliOk(await as(["maintenance", "on"]));
    await refused("Captain is in maintenance");
  });

  test("an archive that starts while the open tasks are read stops the purge", async () => {
    const { host, captainId, drive, later, purge } = await session();
    const { store, tasks } = host.server;
    write(drive, "tmp/a.md");
    later(4);
    const [reading, archived] = [deferred(), deferred()];
    const forCaptain = tasks.forCaptain;
    tasks.forCaptain = (...args) => {
      const client = forCaptain(...args);
      return {
        ...client,
        listOpenTasks: async (query) => {
          reading.resolve();
          await archived.promise;
          return client.listOpenTasks(query);
        },
      };
    };
    const running = purge("--delete");
    await reading.promise;
    await store.withArchive(captainId, async () => {
      archived.resolve();
      expect((await running).stderr).toContain("Captain is archiving");
    });
    expect(fs.existsSync(join(drive, "tmp/a.md"))).toBe(true);
  });
});

// By descriptor, as on Linux, and by path, as on macOS.
describe.each([{ descriptors: undefined }, { descriptors: null }])("links ($descriptors)", (by) => {
  const run = (drive: string, extra: Partial<Parameters<typeof purgeFolders>[1]> = {}) =>
    purgeFolders(drive, {
      remove: true,
      now: Date.now() + 4 * DAY,
      holdsOpenKey: () => false,
      check: () => {},
      ...by,
      ...extra,
    });
  function place() {
    const root = fs.mkdtempSync(join(tmpdir(), "captain-purge-"));
    onTestFinished(() => fs.rmSync(root, { recursive: true, force: true }));
    write(root, "outside/keep.md", "outside/sub/keep.md", "drive/skills/keep.md");
    return { root, drive: join(root, "drive"), outside: join(root, "outside") };
  }

  test("a link goes as a link, and what it leads to stays", async () => {
    const { root, drive, outside } = place();
    write(drive, "tmp/x/a.md", "crew/a.md");
    fs.symlinkSync(outside, join(drive, "tmp/x/out"));
    fs.symlinkSync(join(outside, "keep.md"), join(drive, "tmp/file"));
    fs.symlinkSync("../skills", join(drive, "crew/skills"));
    fs.symlinkSync("nowhere", join(drive, "crew/broken"));
    fs.symlinkSync(join(drive, "tmp"), join(drive, "tmp/loop"));
    const { total, failed } = await run(drive);
    expect([total.files, failed]).toEqual([7, []]);
    expect(tree(root)).toEqual([
      "drive/crew",
      "drive/skills/keep.md",
      "drive/tmp",
      "outside/keep.md",
      "outside/sub/keep.md",
    ]);
  });

  test("tmp/ and crew/ that are links themselves go as links once they are old", async () => {
    const { root, drive, outside } = place();
    fs.symlinkSync(outside, join(drive, "tmp"));
    fs.symlinkSync("skills", join(drive, "crew"));
    await run(drive, { now: Date.now() });
    expect(fs.lstatSync(join(drive, "tmp")).isSymbolicLink()).toBe(true);
    await run(drive);
    expect(tree(root)).toEqual(["drive/skills/keep.md", "outside/keep.md", "outside/sub/keep.md"]);
  });

  /** Does `act` once, when `name` has been judged and is about to be removed. */
  const beforeRemovalOf = (name: string, act: () => void) => {
    let done = false;
    return (asked: string) => {
      if (asked === name && !done) {
        done = true;
        act();
      }
      return false;
    };
  };

  test("a folder moved out of tmp/ while the purge is in it keeps what is left", async () => {
    const { drive } = place();
    const files = ["keep.md", "sub/deep/keep.md", "sub/keep.md"];
    write(join(drive, "tmp/x"), ...files);
    const { total } = await run(drive, {
      holdsOpenKey: beforeRemovalOf("keep.md", () =>
        fs.renameSync(join(drive, "tmp/x"), join(drive, "kept")),
      ),
    });
    expect(tree(join(drive, "kept"))).toEqual(files);
    expect(total.files).toBe(0);
  });

  test("a folder swapped for a link while the purge is in it leads nowhere", async () => {
    const { root, drive, outside } = place();
    const files = ["keep.md", "sub/keep.md"];
    write(join(drive, "tmp/x"), ...files);
    for (const to of [outside, join(root, "moved")]) {
      const { failed } = await run(drive, {
        holdsOpenKey: beforeRemovalOf("keep.md", () => {
          fs.renameSync(join(drive, "tmp/x"), join(root, "moved"));
          fs.symlinkSync(to, join(drive, "tmp/x"));
        }),
      });
      expect(failed.map(({ path }) => path)).toEqual(["tmp/x"]);
      expect(tree(outside)).toEqual(files);
      expect(tree(join(root, "moved"))).toEqual(files);
      fs.unlinkSync(join(drive, "tmp/x"));
      fs.renameSync(join(root, "moved"), join(drive, "tmp/x"));
    }
  });

  test("a run stopped after a file was judged does not delete it", async () => {
    const { drive } = place();
    write(drive, "tmp/a.md");
    const stop = new AbortController();
    const stopped = run(drive, {
      check: () => stop.signal.throwIfAborted(),
      holdsOpenKey: beforeRemovalOf("a.md", () => stop.abort(new Error("archiving"))),
    });
    await expect(stopped).rejects.toThrow("archiving");
    expect(tree(join(drive, "tmp"))).toEqual(["a.md"]);
  });

  test("an empty folder replaced by a new one before its removal stays", async () => {
    const { drive } = place();
    write(drive, "tmp/x/a.md");
    const x = join(drive, "tmp/x");
    const old = fs.statSync(x).ino;
    let replaced = false;
    const { total } = await run(drive, {
      // Once its last file is gone, the folder itself is next.
      check: () => {
        if (replaced || fs.readdirSync(x).length > 0) return;
        replaced = true;
        fs.renameSync(x, join(drive, "was-x"));
        fs.mkdirSync(x);
      },
    });
    expect(replaced).toBe(true);
    expect(fs.statSync(x).ino).not.toBe(old);
    expect([total.files, total.emptyFolders]).toEqual([1, 0]);
    expect(tree(drive)).toEqual(["skills/keep.md", "tmp/x", "was-x"]);
  });

  test("the list of what lies outside counts links as links and enters none", async () => {
    const { drive, outside } = place();
    write(drive, "docs/a.md", "docs/sub/b.md", "tmp/a.md", "loose.md");
    fs.symlinkSync(outside, join(drive, "docs/out"));
    fs.symlinkSync("..", join(drive, "docs/sub/loop"));
    fs.symlinkSync(outside, join(drive, "linked"));
    const rows = await listOutside(drive, () => {}, by.descriptors);
    expect(rows.map(({ path, files, partial }) => [path, files, partial]).sort()).toEqual([
      [".", 2, false],
      ["docs", 4, false],
      ["skills", 1, false],
    ]);
  });

  test("a folder moved or gone while it is listed is not counted from elsewhere", async () => {
    const { root, drive, outside } = place();
    /** Lists `docs`, and does `act` once its names have been read. */
    const list = async (act: () => void) => {
      write(drive, "docs/keep.md");
      let inDocs = false;
      disk.opened = (path) => void (inDocs ||= path.endsWith("/docs"));
      const check = () => {
        if (!inDocs) return;
        inDocs = false;
        disk.opened = null;
        act();
      };
      const rows = await listOutside(drive, check, by.descriptors);
      expect(disk.opened).toBeNull();
      return rows.find(({ path }) => path === "docs");
    };
    const swapped = await list(() => {
      fs.renameSync(join(drive, "docs"), join(root, "moved"));
      fs.symlinkSync(outside, join(drive, "docs"));
    });
    expect(swapped).toEqual({ path: "docs", files: 0, bytes: 0, newest: null, partial: true });
    fs.unlinkSync(join(drive, "docs"));
    const removed = await list(() => fs.rmSync(join(drive, "docs"), { recursive: true }));
    expect(removed).toEqual({ path: "docs", files: 0, bytes: 0, newest: null, partial: false });
  });

  test("a file replaced after it was judged, as drive write does, stays and is not counted", async () => {
    const { drive } = place();
    write(drive, "tmp/a.md", "tmp/b.md");
    const { total } = await run(drive, {
      // Asked between the judging of an entry and its removal.
      holdsOpenKey: (name) => {
        if (name !== "a.md") return false;
        fs.writeFileSync(join(drive, "tmp/.a.tmp"), "fresh");
        fs.renameSync(join(drive, "tmp/.a.tmp"), join(drive, "tmp/a.md"));
        return false;
      },
    });
    expect(total.files).toBe(1);
    expect(tree(join(drive, "tmp"))).toEqual(["a.md"]);
    expect(fs.readFileSync(join(drive, "tmp/a.md"), "utf8")).toBe("fresh");
  });

  test("a Drive that is a link is refused", async () => {
    const { root, drive } = place();
    write(drive, "tmp/a.md");
    fs.symlinkSync(drive, join(root, "link"));
    await expect(run(join(root, "link"))).rejects.toThrow();
    await expect(listOutside(join(root, "link"), () => {})).rejects.toThrow();
    expect(fs.existsSync(join(drive, "tmp/a.md"))).toBe(true);
  });

  test("a run that is cut off is finished by the next", async () => {
    const { drive } = place();
    write(drive, ...Array.from({ length: 200 }, (_, i) => `tmp/d${i % 10}/s/${i}.md`));
    const cut = run(drive, {
      check: () => {
        if (tree(join(drive, "tmp")).length <= 150) throw new Error("cut off");
      },
    });
    await expect(cut).rejects.toThrow("cut off");
    const left = tree(join(drive, "tmp")).length;
    expect(left).toBeGreaterThan(0);
    expect(left).toBeLessThan(200);
    await run(drive);
    expect(tree(drive)).toEqual(["skills/keep.md", "tmp"]);
  });

  test("an entry that cannot be deleted is named, and the rest still goes", async () => {
    const { drive } = place();
    write(drive, "tmp/locked/a.md", "tmp/b.md");
    fs.chmodSync(join(drive, "tmp/locked"), 0o500);
    onTestFinished(() => fs.chmodSync(join(drive, "tmp/locked"), 0o700));
    const { total, failed } = await run(drive);
    expect([total.files, failed]).toEqual([1, [{ path: "tmp/locked/a.md", reason: "EACCES" }]]);
    expect(tree(join(drive, "tmp"))).toEqual(["locked/a.md"]);
  });

  test("an empty folder goes too, unless it was made in the last 3 days", async () => {
    const { drive } = place();
    fs.mkdirSync(join(drive, "tmp/a/b"), { recursive: true });
    await run(drive, { now: Date.now() + 2 * DAY });
    expect(tree(join(drive, "tmp"))).toEqual(["a/b"]);
    const { total } = await run(drive);
    expect(total).toEqual({ files: 0, bytes: 0, emptyFolders: 2 });
    expect(tree(drive)).toEqual(["skills/keep.md", "tmp"]);
  });
});

test("a key is found in any case and with any separator, never as part of another number", () => {
  const holds = openKeyTest(["BBP-261", "P2-7"]);
  for (const name of ["BBP-261", "bbp261.md", "x-Bbp_261-r1", "bbp 261", "BBP-0261", "p2-7", "P27"])
    expect(holds(name), name).toBe(true);
  for (const name of ["BBP-26", "BBP-2610", "BBP", "261", "PLUG-261", "P2-77"])
    expect(holds(name), name).toBe(false);
  expect(openKeyTest([])("BBP-261")).toBe(false);
});

describe("the daily purge", () => {
  async function daily() {
    const s = await session();
    const { host, captainId } = s;
    return Object.assign(s, {
      /** One look for Drives that are due. */
      look: (signal?: AbortSignal) => host.server.purges.pass(signal),
      due: () => host.server.store.purgeDueAt(captainId),
    });
  }

  test("runs by itself once bb starts it, and stops with it", async () => {
    const { host, drive, look, due } = await daily();
    write(drive, "tmp/a.md");
    await look();
    // Both the Drive is due and the file is old.
    host.setNow(Math.max(due()!, fs.statSync(join(drive, "tmp/a.md")).ctimeMs + PURGE_AFTER_MS));
    const service = host.currentHarness().behavior.runService("drive-purge");
    await vi.waitFor(() => expect(due()).toBe(host.now() + DAY), { timeout: 10_000 });
    expect(fs.existsSync(join(drive, "tmp/a.md"))).toBe(false);
    service.controller.abort();
    await service.done;
  });

  test("first runs 3 days after it first sees a Drive, then every day, and tells no one", async () => {
    const { host, drive, later, look, due } = await daily();
    write(drive, "tmp/a.md");
    // Old long before Captain first sees it, so only the Drive's own 3 days keep it.
    later(10);
    await look();
    const first = due()!;
    expect(first).toBe(host.now() + PURGE_AFTER_MS);
    const sent = host.sent.length;
    host.setNow(first - 1);
    await look();
    expect(fs.existsSync(join(drive, "tmp/a.md"))).toBe(true);
    host.setNow(first);
    await look();
    expect(fs.existsSync(join(drive, "tmp/a.md"))).toBe(false);
    expect(due()).toBe(first + DAY);
    write(drive, "tmp/b.md");
    host.setNow(first + DAY - 1);
    await look();
    expect(fs.existsSync(join(drive, "tmp/b.md"))).toBe(true);
    host.setNow(first + DAY);
    await look();
    expect(fs.existsSync(join(drive, "tmp/b.md"))).toBe(false);
    expect(host.sent).toHaveLength(sent);
  });

  test("a clock that was ahead for a while does not put the next purge off", async () => {
    const { host, look, due } = await daily();
    const start = host.now();
    host.setNow(start + 400 * DAY);
    await look();
    host.setNow(start);
    await look();
    expect(due()).toBe(start + PURGE_AFTER_MS);
  });

  test("a run cut off in the middle stays due, and the next look finishes it", async () => {
    const { host, drive, later, look, due } = await daily();
    write(drive, ...Array.from({ length: 40 }, (_, i) => `tmp/d${i}/a.md`));
    const left = () => tree(join(drive, "tmp")).length;
    later(10);
    await look();
    const first = due()!;
    host.setNow(first);
    const stop = new AbortController();
    const { registry } = host.server;
    const get = registry.get;
    // Asked before each entry, and again before each removal.
    const spy = vi.spyOn(registry, "get").mockImplementation((id) => {
      if (left() < 40) stop.abort();
      return get(id);
    });
    await look(stop.signal);
    spy.mockRestore();
    expect(stop.signal.aborted).toBe(true);
    expect(left()).toBeGreaterThan(0);
    expect(due()).toBe(first);
    await look();
    expect(tree(join(drive, "tmp"))).toEqual([]);
    expect(due()).toBe(first + DAY);
  });

  test("two Captains are never purged at the same time", async () => {
    const { host, captainId, drive, later, look, run } = await daily();
    const other = await newCaptain(host, ["--name", "Other", "--repo", "rampage"]);
    const file = join(drive, "tmp/a.md");
    write(drive, "tmp/a.md");
    write(join(host.storageRoot, other), "tmp/a.md");
    later(10);
    await look();
    host.setNow(host.now() + PURGE_AFTER_MS);
    const { store, tasks } = host.server;
    const turns: { captain: string; firstDone: boolean }[] = [];
    let second: ReturnType<typeof run> | undefined;
    const forCaptain = tasks.forCaptain;
    tasks.forCaptain = (id, ...rest) => {
      const client = forCaptain(id, ...rest);
      return {
        ...client,
        listOpenTasks: async (query) => {
          turns.push({ captain: id, firstDone: !fs.existsSync(file) });
          if (id === captainId && second === undefined) {
            // The other Captain asks while the first one's purge is under way.
            const entered = deferred();
            const withActivity = store.withActivity;
            store.withActivity = (who, work) => {
              if (who === other) entered.resolve();
              return withActivity(who, work);
            };
            second = run(["drive", "purge", "--delete"], other);
            await entered.promise;
            // Room for a purge that does not wait its turn to get to its own read.
            for (let i = 0; i < 200; i++) await new Promise((done) => setImmediate(done));
          }
          return client.listOpenTasks(query);
        },
      };
    };
    await look();
    expectCliOk(await second!);
    expect(turns[0]).toEqual({ captain: captainId, firstDone: false });
    const others = turns.filter(({ captain }) => captain === other);
    expect(others.length).toBeGreaterThan(0);
    expect(others.every(({ firstDone }) => firstDone)).toBe(true);
  });

  test("tries again in an hour when the open tasks cannot be read, also after a reload", async () => {
    const { host, drive, later, look, due } = await daily();
    write(drive, "tmp/a.md");
    await look();
    later(4);
    host.tasks.down = true;
    await look();
    expect(fs.existsSync(join(drive, "tmp/a.md"))).toBe(true);
    expect(due()).toBe(host.now() + HOUR);
    host.tasks.down = false;
    await host.reload();
    host.setNow(host.now() + HOUR);
    await look();
    expect(fs.existsSync(join(drive, "tmp/a.md"))).toBe(false);
  });

  test("a moved Captain's Drive starts its 3 days again, and one moved back keeps its time", async () => {
    const { host, captainId, look, due } = await daily();
    const { store } = host.server;
    await look();
    const before = due();
    host.setNow(host.now() + DAY);
    host.archiveFails.add(captainId);
    expect((await host.runCli([...SWITCH_ARGS, captainId])).exitCode).toBe(1);
    host.archiveFails.clear();
    const next = store.modelMove(captainId)!.successor;
    await look();
    expect([due(), store.purgeDueAt(next)]).toEqual([before, host.now() + PURGE_AFTER_MS]);
    expectCliOk(await host.runCli(["switch-model", "--captain", captainId, "--abort"]));
    await look();
    expect(due()).toBe(before);
  });

  test("waits out maintenance and a move", async () => {
    const { host, captainId, drive, later, look, as } = await daily();
    write(drive, "tmp/a.md");
    await look();
    later(4);
    await host.server.store.withMaintenance(captainId, host.now(), look);
    expect(fs.existsSync(join(drive, "tmp/a.md"))).toBe(true);
    host.setNow(host.now() + HOUR);
    expectCliOk(await as(["maintenance", "on"]));
    await look();
    expect(fs.existsSync(join(drive, "tmp/a.md"))).toBe(true);
    expectCliOk(await as(["maintenance", "off"]));
    host.setNow(host.now() + HOUR);
    await look();
    expect(fs.existsSync(join(drive, "tmp/a.md"))).toBe(false);
  });

  test("one Captain's failure does not stop the next Captain's purge", async () => {
    const { host, captainId, drive, later, look } = await daily();
    const other = await newCaptain(host, ["--name", "Other", "--repo", "rampage"]);
    const otherDrive = join(host.storageRoot, other);
    write(otherDrive, "tmp/a.md");
    fs.rmSync(drive, { recursive: true });
    await look();
    later(4);
    await look();
    expect(host.server.store.purgeDueAt(captainId)).toBe(host.now() + HOUR);
    expect(tree(join(otherDrive, "tmp"))).toEqual([]);
  });
});

test("a new Captain's Drive has tmp/", async () => {
  const { drive } = await session();
  expect(fs.statSync(join(drive, "tmp")).isDirectory()).toBe(true);
});
