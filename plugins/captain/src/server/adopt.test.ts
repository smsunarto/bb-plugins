import { describe, expect, test } from "vite-plus/test";
import type { AdoptOptions, AdoptResult } from "../contract/rpc.ts";
import {
  writeDrive,
  captainSession,
  expectCliOk,
  newCaptain,
  sentTexts,
  taskCalls,
  type CaptainHost,
} from "../../test/test-host.ts";

const NEW = { kind: "new", projectKey: "BBP", title: "Fix the sidebar flicker" };
const EXISTING = { kind: "existing", key: "BBP-1" };
const CREW_PLUGINS = "thr_side is already crew of the Plugins Captain";
const reasons = (r: AdoptResult) => (r.ok ? [] : r.blockers.map((b) => b.reason));
const addOther = (h: CaptainHost, name = "Other") =>
  newCaptain(h, ["--name", name, "--repo", "bb-plugins"]);

/** Make the next call of one Tasks method fail, as a timeout or refusal would, until disarmed. */
function failTasksMethod(host: CaptainHost, method: string): () => void {
  const { calls } = host.tasks;
  const push = calls.push.bind(calls);
  let armed = true;
  calls.push = (...entries) => {
    const count = push(...entries);
    if (armed && entries.some((e) => e.method === method)) {
      host.tasks.down = true;
      queueMicrotask(() => (host.tasks.down = false));
    }
    return count;
  };
  return () => (armed = false);
}

/** A Captain over bb-plugins with one open and one done task, and a thread to adopt. */
async function adoptHost() {
  const s = await captainSession({
    tasks: [
      { key: "BBP-1", title: "Render PR images" },
      { key: "BBP-2", title: "Old work", status: "done" },
    ],
  });
  const { host, captainId, rpc, run, as: cli } = s;
  writeDrive(host, captainId, "repos/BBP.md", "Repo: org/a");
  host.addThread({
    id: "thr_side",
    status: "idle",
    title: "Fix the sidebar flicker",
    environmentBranchName: "feature",
  });
  const adopt = (input: Record<string, unknown>) =>
    rpc<AdoptResult>("adopt", { captainId, threadId: "thr_side", role: "implement", ...input });
  const options = (threadId = "thr_side") =>
    rpc<AdoptOptions>("adoptOptions", { threadId, open: 1 });
  const tell = async (key: string, msg: string) =>
    expectCliOk(await cli(["tell", key, "--message", msg]));
  const dispatchSide = (key = "BBP-1", role = "Implement", tid = captainId, extra: string[] = []) =>
    run(["dispatch", key, "--role", role, "--thread", "thr_side", ...extra], tid);
  return Object.assign(s, {
    cli,
    adopt,
    options,
    tell,
    dispatchSide,
    dispatchSideOk: async (k = "BBP-1", r = "Implement", t = captainId) =>
      expectCliOk(await dispatchSide(k, r, t)),
    crewOf: (...keys: string[]) => rpc("crewOf", { keys }),
    creates: () => taskCalls(host, "createTask"),
    sentTo: (id = captainId) => sentTexts(host, id),
    side: () => host.threads.get("thr_side"),
    setSide: (p: Parameters<typeof host.updateThread>[1]) => host.updateThread("thr_side", p),
    sideRole: () => host.server.store.crewRole("thr_side"),
    blockers: async (id?: string) => (await options(id)).captains[0]?.blockers,
    adoptOk: async (input: Record<string, unknown>, exp: Record<string, unknown> = {}) => {
      const res = await adopt(input);
      expect(res).toMatchObject({ ok: true, ...exp });
      return res;
    },
    expectReasons: async (input: Record<string, unknown>, exp: unknown[]) =>
      expect(reasons(await adopt(input))).toEqual(exp),
    attachSide: (key = "BBP-1", preset = "Implement") =>
      host.attach(host.tasks.tasks.find((t) => t.key === key)!.id, "thr_side", preset),
    failAttach: async (input: Record<string, unknown> = { task: EXISTING }) => {
      const disarm = failTasksMethod(host, "taskThreadsAttach");
      const res = await adopt(input);
      expect(res.ok).toBe(false);
      disarm();
      return res;
    },
  });
}

describe("a new task reuses only the task its own failed attempt left", () => {
  test("a failed attempt's task that another thread took is refused, and no task is added", async () => {
    const s = await adoptHost();
    await s.failAttach({ task: NEW });
    const other = await s.dispatch("BBP-3");
    await s.expectReasons({ task: NEW }, [`BBP-3 already has a live Implement thread, ${other}`]);
    expect(s.creates()).toHaveLength(1);
  });
});

describe("moving crew between Captains and the adoption goal", () => {
  /** thr_side as live crew of Plugins on BBP-1, with a second Captain, Other. */
  async function crewOfPlugins() {
    const s = await adoptHost();
    const otherId = await addOther(s.host);
    await s.adoptOk({ task: EXISTING });
    expect(s.side()?.parentThreadId ?? null).toBe(s.captainId);
    return Object.assign(s, { otherId });
  }

  test("adoptOptions names current Captain, refuses unconfirmed/stale moves, and moveFrom transfers once", async () => {
    const s = await crewOfPlugins();
    const read = await s.options();
    expect(read.current).toEqual({ id: s.captainId, name: "Plugins" });
    const byCaptain = Object.fromEntries(read.captains.map((c) => [c.id, c.blockers]));
    expect(byCaptain[s.captainId]).toMatchObject([{ reason: CREW_PLUGINS }]);
    expect(byCaptain[s.otherId]).toEqual([]);

    await s.expectReasons({ captainId: s.otherId, task: NEW }, [CREW_PLUGINS]);
    await s.expectReasons({ captainId: s.otherId, task: NEW, moveFrom: s.otherId }, [
      "thr_side is no longer crew of the Captain the dialog showed",
    ]);
    expect(s.creates()).toHaveLength(0);
    const other = await s.dispatchSide("BBP-1", "Review", s.otherId);
    expect(other.exitCode).not.toBe(0);
    expect(other.stdout + other.stderr).toContain(
      "Adopt into Captain from the thread's menu moves it",
    );

    await s.adoptOk(
      { captainId: s.otherId, task: NEW, moveFrom: s.captainId },
      { task: "BBP-3", created: true },
    );
    expect(s.side()?.parentThreadId).toBe(s.otherId);
    expect(s.sideRole()?.captainId).toBe(s.otherId);
    // It leaves its old task: only the new one holds it in Tasks.
    expect(
      s.host.tasks.taskThreads
        .filter((r) => r.threadId === "thr_side")
        .map((r) => s.host.tasks.tasks.find((t) => t.id === r.taskId)?.key),
    ).toEqual(["BBP-3"]);
    expect(s.sentTo()).toEqual([
      "[captain] The user moved thr_side from your crew to the Other Captain, onto BBP-3, and detached it from BBP-1. It is no longer your crew. If BBP-1 still needs work, dispatch a new thread for it.",
    ]);
  });
});
test.each(["Implementation audit", "Captain Implement · 2"])(
  "Review adoption checks the exact role of preset %s",
  async (preset) => {
    const s = await adoptHost();
    s.host.addThread({ id: "thr_extra", status: "idle" });
    s.host.attach(s.host.tasks.tasks[0]!.id, "thr_extra", preset);
    const r = await s.adopt({ task: EXISTING, role: "review" });
    expect(r).toMatchObject({ ok: preset === "Implementation audit" });
  },
);
