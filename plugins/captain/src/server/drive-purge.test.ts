import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, onTestFinished, test, vi } from "vite-plus/test";
import { captainSession, expectCliOk, seedTaskOwner } from "../../test/test-host.ts";
import { listOutside, openKeyTest, purgeFolders } from "./drive-purge.ts";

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
});
