import { run } from "../../test/run.ts";
import { describe, expect, test, vi } from "vite-plus/test";
import { PluginContextStaleError } from "@get-bb/plugin-sdk/testing";
import {
  activeTasksTag,
  asksTag,
  captainContract,
  CAPTAINS_TAG,
  crewTag,
  type RoutineRow,
} from "../contract/rpc.ts";
import { routinesTag } from "../core/routines.ts";
import { ASK_ANSWER_MAX } from "../core/ask-answer.ts";
import { ANSWER_MAX_ATTEMPTS } from "./asks.ts";
import { ANSWER_CASES } from "../../test/answer-cases.ts";
import { NOTICE } from "./store.ts";
import {
  captainHost,
  captainSession,
  deferred,
  expectCliOk,
  expectCliRefused,
  firstResult,
  gateAutomations,
  giveOwnProject,
  newCaptain,
  pendingInteraction,
  seedCrewRole,
  seedIssueThread,
  sleep,
  wireRoutineRun,
  type CaptainHost,
  openStoredAsk,
} from "../../test/test-host.ts";

type Items = { items: Record<string, unknown>[] };

/** A typed answer of exactly `length` characters over several lines. */
function longAnswer(length: number): string {
  const first =
    "Keep the cache local because the shared workspace already gives every lane its own checkout and builds stay warm there.";
  const filler = "\nThe next line carries more of the reasoning, word after word.";
  let text = first;
  while (text.length < length) text += filler;
  return text.slice(0, length).trimEnd().padEnd(length, "x");
}

const T1 = "BBP-1";
const T2 = "BBP-2";
const CACHE_ASK = "Pick the cache backend";
const tick = () => new Promise<void>((r) => setImmediate(r));

/** A Captain over bb-plugins with two tasks and one decision ask, a1, on BBP-1. */
async function bannerHost() {
  const session = await captainSession({
    tasks: [
      { key: T1, title: "Render PR images" },
      { key: T2, title: "Fix the sidebar" },
    ],
  });
  const { host, captainId, as, rpc } = session;
  const openAsk = (title: string, opts: string[], detail: string, task = T2) =>
    as(["ask", title, "--task", task, ...opts.flatMap((o) => ["--option", o]), "--detail", detail]);
  const ask = await openAsk(CACHE_ASK, ["Redis", "SQLite"], "Builds re-download deps.", T1);
  if (ask.exitCode !== 0) throw new Error(ask.stderr);
  const cli = (args: string[]) => host.runCli(args);
  const resolve = (answer?: string, askId = "a1") =>
    rpc<{ state: string; warnings: string[] }>(
      "resolveAsk",
      answer === undefined ? { askId } : { askId, answer },
    );
  const defer = (key: string, action: "later" | "skip", until?: number | null) =>
    rpc("defer", { captainId, key, action, ...(until !== undefined && { until }) });
  const shownAnswer = async (askId = "a1") =>
    firstResult(await cli(["ask", "show", askId, "--json"]))["answer"] as string;
  const blockCrew = async (key: string, id: string, title = "Approve") => {
    const thread = await session.dispatch(key);
    host.updateThread(thread, { status: "idle", hasPendingInteraction: true });
    host.interactions.set(thread, [pendingInteraction(thread, id, title)]);
    return thread;
  };
  return {
    ...session,
    openAsk,
    asks: async () => (await rpc<Items>("asks", { captainId })).items,
    crew: async () => (await rpc<Items>("crew", { captainId })).items,
    needsYou: (keys = [captainId]) => rpc("needsYou", { keys }),
    cli,
    resolve,
    defer,
    shownAnswer,
    blockCrew,
  };
}
type Banner = Awaited<ReturnType<typeof bannerHost>>;

async function expectInvalidated<T>(
  invs: () => (string | null)[],
  tag: string,
  fn: () => Promise<T>,
  wait = false,
): Promise<T> {
  const before = invs().length;
  const result = await fn();
  const check = () => expect(invs().slice(before)).toContain(tag);
  if (wait) await vi.waitFor(check);
  else check();
  return result;
}

describe("the banner's reads", () => {
  test("captains and homeProjects list live Captains, update on new/archive, and refresh", async () => {
    const { host, captainId, cli, rpc, invalidations } = await bannerHost();
    expect(await rpc("captains", {})).toEqual({ ids: [captainId] });
    expect(invalidations()).toContain(CAPTAINS_TAG);
    const home = host.threads.get(captainId)?.projectId;
    expect(home).toBeTruthy();
    expect(await rpc("homeProjects", {})).toEqual({ projectIds: [home] });
    // Captains share a project, so it is listed once; one still in its own adds that.
    const second = await newCaptain(host, ["--name", "Second", "--repo", "bb-plugins"]);
    expect(await rpc("homeProjects", {})).toEqual({ projectIds: [home] });
    const secondProj = await giveOwnProject(host, second);
    expect(secondProj).not.toBe(home);
    expect(await rpc("homeProjects", {})).toEqual({ projectIds: [home, secondProj] });
    await expectInvalidated(invalidations, CAPTAINS_TAG, () =>
      cli(["archive", "--captain", captainId]),
    );
    await cli(["archive", "--captain", second]);
    expect(await rpc("captains", {})).toEqual({ ids: [] });
    expect(await rpc("homeProjects", {})).toEqual({ projectIds: [] });
  });

  test("asks and crew read open asks, health rows, and blocked rows, degrading cleanly while Tasks is down", async () => {
    const { host, captainId, asks, crew, blockCrew, invalidations } = await bannerHost();
    expect(await asks()).toMatchObject([
      {
        kind: "ask",
        key: "ask:a1",
        askKind: "decision",
        text: CACHE_ASK,
        options: ["Redis", "SQLite"],
        task: T1,
        answer: null,
      },
    ]);
    expect(invalidations()).toContain(asksTag(captainId));
    host.updateThread(captainId, { status: "error", updatedAt: 7_000 });
    expect(await crew()).toMatchObject([
      {
        kind: "health",
        key: NOTICE.captainHealth(captainId, 7_000),
        title: "Captain thread errored",
        action: { kind: "retry-thread", threadId: captainId },
      },
    ]);
    host.updateThread(captainId, { status: "idle" });
    const blocked = await blockCrew(T2, "int_1", "secrets request: UNITY_TOKEN");
    expect(await crew()).toMatchObject([
      {
        kind: "blocked",
        key: "blocked:int_1",
        threadId: blocked,
        title: "secrets request: UNITY_TOKEN",
        task: T2,
        role: "Implement",
      },
    ]);
    host.tasks.down = true;
    expect(await asks()).toHaveLength(1);
    expect(await crew()).toMatchObject([{ key: "blocked:int_1", task: null }]);
  });
});

describe("answering from the banner", () => {
  test("a Ship answer refreshes both task lists, whose rows then say it merges", async () => {
    const { host, captainId, resolve, invalidations } = await bannerHost();
    const { id } = openStoredAsk(host.server.store, captainId, {}, host.tasks.tasks);
    const before = invalidations().length;
    await resolve("Ship", id);
    expect(invalidations().slice(before)).toEqual(
      expect.arrayContaining([asksTag(captainId), activeTasksTag(captainId), crewTag(captainId)]),
    );
  });

  test("resolveAsk takes the CLI's path, refuses empty resend or a different second answer", async () => {
    const { host, captainId, cli, resolve, asks, invalidations } = await bannerHost();
    expectCliRefused(await cli(["ask", "resolve", "a1"]), "a1 has no answer to send again");
    const res = await expectInvalidated(invalidations, asksTag(captainId), () => resolve("SQLite"));
    expect(res).toEqual({ state: "answered", warnings: [] });
    expect(host.sent.at(-1)).toMatchObject({
      threadId: captainId,
      text: expect.stringContaining('a1 answered "SQLite"'),
    });
    expect(host.tasks.comments.at(-1)?.body).toBe("Answered: SQLite (a1)");
    expect(await asks()).toEqual([]);
    await expect(resolve("Redis")).rejects.toThrow(/already answered "SQLite"/u);
  });

  test("an answer that is not delivered stays in the queue as sending, then turns into a health row", async () => {
    const { host, captainId, resolve, asks } = await bannerHost();
    host.sendFails.add(captainId);
    expect((await resolve("SQLite")).state).toBe("undelivered");
    expect(await asks()).toMatchObject([{ key: "ask:a1", answer: "SQLite" }]);
    for (let i = 1; i < ANSWER_MAX_ATTEMPTS; i += 1) await resolve("SQLite");
    expect(await asks()).toMatchObject([
      {
        kind: "health",
        key: NOTICE.answerHealth("a1"),
        action: { kind: "retry-answer", askId: "a1" },
      },
    ]);
    // Retry is the same resolve; once the send lands the row leaves the queue.
    host.sendFails.delete(captainId);
    await resolve("SQLite");
    expect(await asks()).toEqual([]);
  });

  test("a 3,000-character answer over several lines reaches the Captain, the task and ask show whole", async () => {
    const { host, captainId, resolve, cli, shownAnswer } = await bannerHost();
    const answer = longAnswer(3_000);
    expect(await resolve(answer)).toEqual({ state: "answered", warnings: [] });
    // The wake stays one line: the first line's preview and where the rest is.
    expect(host.sent.at(-1)).toMatchObject({
      threadId: captainId,
      text:
        '[captain] a1 answered "Keep the cache local because the shared workspace already gives every lane its own checkout and builds stay warm there…"' +
        ` (full answer: bb captain ask show a1) · ${T1} ${CACHE_ASK}`,
    });
    expect(host.tasks.comments.at(-1)?.body).toBe(`Answered (a1):\n\n${answer}`);

    const shown = expectCliOk(await cli(["ask", "show", "a1"]));
    const [line, ...rest] = shown.stdout.split("\n");
    expect(line).toContain("Keep the cache local because");
    expect(line).toContain("by user");
    expect(rest.join("\n")).toBe(`\n${answer}\n`);
    expect(await shownAnswer()).toBe(answer);
  });

  test.each([
    [
      "the resolveAsk RPC",
      // bb answers a schema refusal with one generic message; the schema's own is below.
      () => "rpc input validation failed",
      (s: Banner, askId: string, raw: string) => s.resolve(raw, askId),
    ],
    [
      "bb captain ask resolve",
      (refusal: string) => refusal,
      async (s: Banner, askId: string, raw: string) => {
        const r = await s.cli(["ask", "resolve", askId, "--answer", raw]);
        if (r.exitCode !== 0) throw new Error(r.stderr);
      },
    ],
  ] as const)("%s applies the answer rule", async (_path, refused, send) => {
    const s = await bannerHost();
    for (const each of ANSWER_CASES) {
      if ("refusal" in each) {
        await expect(send(s, "a1", each.raw), each.name).rejects.toThrow(refused(each.refusal));
        expect(await s.asks(), each.name).toMatchObject([{ key: "ask:a1", answer: null }]);
      }
    }
    expect(s.host.tasks.comments.some((c) => c.body.includes("Answered"))).toBe(false);
    let acceptedIndex = 0;
    for (const each of ANSWER_CASES) {
      if (!("stored" in each)) continue;
      const askId = `a${acceptedIndex + 1}`;
      if (acceptedIndex > 0)
        expectCliOk(await s.openAsk(`Ask ${acceptedIndex}`, ["A", "B"], "Detail."));
      await send(s, askId, each.raw);
      expect(await s.shownAnswer(askId), each.name).toBe(each.stored);
      acceptedIndex++;
    }
  });

  test.each(ANSWER_CASES)(
    "the resolveAsk schema gives the rule's own reason: $name",
    async (each) => {
      const r = await captainContract.resolveAsk.input["~standard"].validate({
        askId: "a1",
        answer: each.raw,
      });
      const issues = "issues" in r ? (r.issues ?? []) : [];
      expect(issues.map((i) => i.message)).toEqual("stored" in each ? [] : [each.refusal]);
    },
  );

  test("an answer recorded past today's limit is still sent again by its ask id", async () => {
    const { host, captainId, resolve, cli, asks, shownAnswer } = await bannerHost();
    // Before the 4,000 limit, ask resolve took a one-line answer of any length.
    const legacy = "a".repeat(ASK_ANSWER_MAX + 1);
    host.server.store.answerAsk("a1", legacy, "user", Date.now());
    host.sendFails.add(captainId);
    await expect(resolve()).resolves.toMatchObject({ state: "undelivered" });
    expect((await cli(["ask", "resolve", "a1"])).stderr).toContain("answer not delivered");
    host.sendFails.delete(captainId);
    await expect(resolve()).resolves.toEqual({ state: "answered", warnings: [] });
    expect(host.sent.at(-1)?.text).toBe(
      `[captain] a1 answered "${"a".repeat(120)}…" (full answer: bb captain ask show a1) · ${T1} ${CACHE_ASK}`,
    );
    expect(await asks()).toEqual([]);
    expect(await shownAnswer()).toBe(legacy);
  });

  test("short answers keep their one-line wake, and trailing newlines stay stored as typed", async () => {
    for (const [raw, comment] of [
      ["Redis\n", null],
      ["Redis", "Answered: Redis (a1)"],
    ] as const) {
      const s = await bannerHost();
      await s.resolve(raw);
      expect(s.host.sent.at(-1)?.text).toBe(`[captain] a1 answered "Redis" · ${T1} ${CACHE_ASK}`);
      if (comment === null) expect(await s.shownAnswer()).toBe(raw);
      else expect(s.host.tasks.comments.at(-1)?.body).toBe(comment);
    }
  });

  test("a long answer's undelivered health row previews it, and Retry sends it whole by id", async () => {
    const { host, captainId, resolve, as, asks } = await bannerHost();
    host.sendFails.add(captainId);
    const answer = longAnswer(1_000);
    for (let i = 0; i < ANSWER_MAX_ATTEMPTS; i += 1) await resolve(answer);
    const status = await as(["status", "--all"]);
    expect(status.stdout).toContain("retry: bb captain ask resolve a1");
    expect(status.stdout).not.toContain(answer.slice(0, 200));
    // The banner's Retry names the ask; the server sends its recorded answer.
    expect(await asks()).toMatchObject([
      { kind: "health", action: { kind: "retry-answer", askId: "a1" } },
    ]);
    host.sendFails.delete(captainId);
    await resolve();
    expect(await asks()).toEqual([]);
    expect(host.sent.at(-1)?.text).toContain("(full answer: bb captain ask show a1)");
  });
});

describe("option details", () => {
  test("option details are served and overlong details refused", async () => {
    const { host, openAsk, asks } = await bannerHost();
    const bad = await openAsk(
      "Pick the Unity seat",
      [`Studio | ${"x".repeat(121)}`, "Personal"],
      "Why.",
    );
    expect(bad.exitCode).not.toBe(0);
    expect(bad.stdout + bad.stderr).toContain("option 1's detail");

    const detail = "Uses a team seat, billed monthly";
    expectCliOk(
      await openAsk("Pick the Unity seat", [`Studio | ${detail}`, "Personal"], "License."),
    );
    const items = await asks();
    expect(items.find((i) => i["id"] === "a2")).toMatchObject({
      options: ["Studio", "Personal"],
      optionDetails: [detail, null],
    });
    // Only the label counts toward the 12 columns; the first ask has no details at all.
    expect(items[0]).not.toHaveProperty("optionDetails");
    expect(host.tasks.comments.at(-1)?.body ?? "").toContain(`1. Studio (recommended) — ${detail}`);
  });
});

describe("routine presets", () => {
  test("each preset reads its instruction from instructions/ and fits a routine", async () => {
    const { rpc } = await bannerHost();
    const { presets } = await rpc<{
      presets: { key: string; cron: string; instruction: string }[];
    }>("routinePresets");
    expect(presets.map((p) => p.key)).toEqual([
      "unreviewed-work-digest",
      "evening-wrap-up",
      "friday-stale-task-cleanup",
      "monday-week-plan",
    ]);
    for (const p of presets) {
      expect(p.instruction.length).toBeGreaterThan(100);
      expect(p.cron.split(" ")).toHaveLength(5);
    }
  });
});

describe("Later and Skip", () => {
  test("Later snoozes default or exact until, Skip orders at back, null unsnoozes, and bad args refuse", async () => {
    const { host, defer, asks } = await bannerHost();
    expect(await defer("ask:a1", "later")).toEqual({
      snoozedUntil: host.now() + 3_600_000,
      skipOrder: null,
    });
    const at = host.now() + 3 * 86_400_000;
    expect(await defer("ask:a1", "later", at)).toEqual({ snoozedUntil: at, skipOrder: null });
    host.setNow(host.now() + 5);
    await defer("ask:a1", "skip");
    expect(await asks()).toMatchObject([{ snoozedUntil: at, skipOrder: host.now() }]);
    expect(await defer("ask:a1", "later", null)).toEqual({
      snoozedUntil: null,
      skipOrder: host.now(),
    });
    expect(await asks()).toMatchObject([{ snoozedUntil: null }]);
    for (const [key, action, until, err] of [
      ["ask:a1", "later", host.now() - 1, /future/u],
      ["ask:a1", "later", host.now() + 400 * 86_400_000, /within a year/u],
      ["ask:a1", "skip", at, /skip/u],
      ["stall:thr_x:1", "later", undefined, undefined],
    ] as const)
      await expect(defer(key, action, until)).rejects.toThrow(err);
  });

  test("a blocked row keeps Later in notices, refreshes crew, and unsnoozes with null", async () => {
    const { host, captainId, defer, crew, blockCrew, invalidations } = await bannerHost();
    await blockCrew(T2, "int_9");
    await expectInvalidated(invalidations, crewTag(captainId), () =>
      defer("blocked:int_9", "later"),
    );
    expect(await crew()).toMatchObject([
      { key: "blocked:int_9", snoozedUntil: host.now() + 3_600_000 },
    ]);
    await defer("blocked:int_9", "later", null);
    expect(await crew()).toMatchObject([{ key: "blocked:int_9", snoozedUntil: null }]);
  });
});

describe("watching", () => {
  test("while watched, a crew thread's new interaction refreshes the crew read; unwatched, nothing does", async () => {
    const { host, captainId, dispatch, invalidations } = await bannerHost();
    const blocked = await dispatch(T2);
    const stop = host.harness.behavior.experimental_watchRpc("crew", { input: { captainId } });
    await sleep(80);
    // An interaction raises no thread event: only the watch sees it.
    await expectInvalidated(invalidations, crewTag(captainId), async () => {
      host.updateThread(blocked, { hasPendingInteraction: true });
      await sleep(80);
    });
    stop();
    await sleep(80);
    const after = invalidations().length;
    host.updateThread(blocked, { hasPendingInteraction: false });
    await sleep(80);
    expect(invalidations().length).toBe(after);
  });
});

describe("the sidebar's Needs you count", () => {
  test("a crew never listed is read again within seconds, past a change that drops the read", async () => {
    const { host, captainId, blockCrew, needsYou, invalidations } = await bannerHost();
    await blockCrew(T2, "int_1");
    host.unlisted.add(captainId);
    const lists = () => host.sdkCalls("threads.list").length;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      // The ask is known, the crew's question not yet.
      expect(await needsYou()).toEqual({ [captainId]: 1 });
      const hold = deferred();
      const before = lists();
      host.threadHolds.list = hold.promise;
      await vi.advanceTimersByTimeAsync(2_500);
      expect(lists()).toBe(before + 1);
      await host.emitThread("thread.active", { id: captainId, status: "active" });
      host.threadHolds.list = null;
      hold.resolve();
      host.unlisted.delete(captainId);
      const beforeInv = invalidations().length;
      await vi.advanceTimersByTimeAsync(2_500);
      expect(lists()).toBe(before + 2);
      expect(invalidations().slice(beforeInv)).toContain(crewTag(captainId));
      expect(await needsYou()).toEqual({ [captainId]: 2 });
      const known = lists();
      await vi.advanceTimersByTimeAsync(2_500);
      expect(lists()).toBe(known);
    } finally {
      vi.useRealTimers();
    }
  });

  test("a crew bb never lists is not read for more than a minute with nobody watching", async () => {
    const { host, captainId, needsYou, invalidations } = await bannerHost();
    host.unlisted.add(captainId);
    const lists = () => host.sdkCalls("threads.list").length;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      const told = invalidations().length;
      expect(await needsYou()).toEqual({ [captainId]: 1 });
      const first = lists();
      await vi.advanceTimersByTimeAsync(20_000);
      expect(lists()).toBeGreaterThanOrEqual(first + 9);
      await vi.advanceTimersByTimeAsync(45_000);
      const last = lists();
      await vi.advanceTimersByTimeAsync(120_000);
      expect(lists()).toBe(last);
      // A later read is one read, not another minute of them.
      expect(await needsYou()).toEqual({ [captainId]: 1 });
      await vi.advanceTimersByTimeAsync(20_000);
      expect(lists()).toBe(last + 1);
      expect(invalidations()).toHaveLength(told);
    } finally {
      vi.useRealTimers();
    }
  });

  test("a failed crew read keeps the crew last counted, and still counts a new ask", async () => {
    const { host, captainId, openAsk, blockCrew, needsYou } = await bannerHost();
    await blockCrew(T2, "int_1");
    expect(await needsYou()).toEqual({ [captainId]: 2 });
    host.unlisted.add(captainId);
    await host.emitThread("thread.active", { id: captainId, status: "active" });
    expect(await needsYou()).toEqual({ [captainId]: 2 });
    await openAsk("Pick a name", ["A", "B"], "Two names.");
    expect(await needsYou()).toEqual({ [captainId]: 3 });
  });

  test("a Captain thread that errored and recovered while Tasks is down no longer counts", async () => {
    const { host, captainId, dispatch, needsYou } = await bannerHost();
    await dispatch(T2);
    host.updateThread(captainId, { status: "error", updatedAt: 7_000 });
    expect(await needsYou()).toEqual({ [captainId]: 2 });
    host.tasks.down = true;
    host.updateThread(captainId, { status: "idle" });
    expect(await needsYou()).toEqual({ [captainId]: 1 });
  });

  test("needsYou counts banner items, health rows (even while Tasks is down), sending answers, and interaction events refresh crew", async () => {
    const { host, captainId, resolve, blockCrew, needsYou, invalidations } = await bannerHost();
    host.updateThread(captainId, { status: "error", updatedAt: 7_000 });
    expect(await needsYou()).toEqual({ [captainId]: 2 });
    host.tasks.down = true;
    // Tasks only names the crew rows' tasks; the health row still reads from bb.
    expect(await needsYou()).toEqual({ [captainId]: 2 });
    host.tasks.down = false;
    host.updateThread(captainId, { status: "idle" });

    const quiet = await newCaptain(host, ["--name", "Rampage", "--repo", "rampage"]);
    const blocked = await blockCrew(T2, "int_2");
    // One open ask and one crew thread paused on an interaction: the banner's "1 of 2".
    expect(await needsYou([captainId, quiet, blocked, "thr_other"])).toEqual({
      [captainId]: 2,
      [quiet]: 0,
      [blocked]: 0,
      thr_other: 0,
    });
    // An answer still sending counts, as the banner keeps it in the queue.
    host.sendFails.add(captainId);
    await resolve("SQLite");
    expect(await needsYou()).toEqual({ [captainId]: 2 });
    host.sendFails.delete(captainId);
    await resolve("SQLite");
    expect(await needsYou()).toEqual({ [captainId]: 1 });

    await expectInvalidated(invalidations, crewTag(captainId), () =>
      host.emitThread(
        "interaction.pending",
        { id: blocked, parentThreadId: captainId },
        {
          interaction: {},
        },
      ),
    );
  });
});

describe("New Captain from the app", () => {
  test("newCaptain starts a Captain as `bb captain new` does and lists it", async () => {
    const host = await captainHost();
    const call = (name: string, repos: string[]) => host.callRpc("newCaptain", { name, repos });
    const started = (await call(" Plugins ", ["proj_plugins"])) as { ok: true; threadId: string };
    expect(started).toMatchObject({ ok: true, state: "started", warnings: [] });
    expect(await host.callRpc("captains", {})).toEqual({ ids: [started.threadId] });
    expect(host.threads.get(started.threadId)?.title).toBe("Plugins");
    // The same name converges on the live Captain rather than starting a second.
    expect(await call("plugins", ["rampage"])).toMatchObject({
      ok: true,
      threadId: started.threadId,
      state: "exists",
    });
  });

  test("a refusal names every blocker and starts nothing", async () => {
    const host = await captainHost();
    for (const [name, repos, reasons] of [
      [
        "  ",
        [],
        ["a Captain name is one line of 1 to 80 characters", "a Captain directs at least one repo"],
      ],
      ["Plugins", ["proj_gone"], ['no bb project is "proj_gone"']],
    ] as const) {
      expect(await host.callRpc("newCaptain", { name, repos: [...repos] })).toEqual({
        ok: false,
        blockers: reasons.map((reason) => expect.objectContaining({ reason })),
      });
    }
    expect(await host.callRpc("captains", {})).toEqual({ ids: [] });
  });
});

const SWEEP = {
  name: "Stalled crew sweep",
  instruction: "Nudge stalled crew.",
  schedule: { cron: "0 9 * * 1-5", timezone: "UTC" },
};
const firstAuto = (host: CaptainHost) => [...host.automations.rows.values()][0];
const createDirect = (host: CaptainHost, captainId: string, patch: Partial<typeof SWEEP> = {}) =>
  run(host.server.routines.create(host.server.store.captain(captainId)!, { ...SWEEP, ...patch }));

type SaveRes = {
  ok: boolean;
  stale?: boolean;
  routine?: { id: string; updatedAt: number; name?: string };
  blockers?: { reason: string }[];
};

async function routinesHost(seed?: "save" | "direct") {
  const session = await captainSession({ clearRoutines: true });
  const { host, captainId, rpc } = session;
  const list = async () =>
    (await rpc<{ routines: RoutineRow[] }>("routines", { captainId })).routines;
  const listFirst = async () => (await list())[0];
  const save = (patch: Record<string, unknown> = {}, routineId?: string, updatedAt?: number) =>
    rpc<SaveRes>("saveRoutine", {
      captainId,
      routine: { ...SWEEP, ...patch },
      ...(routineId !== undefined && { routineId }),
      ...(updatedAt !== undefined && { updatedAt }),
    });
  const saveOk = async (...args: Parameters<typeof save>) => {
    const res = await save(...args);
    expect(res.ok).toBe(true);
    return res.routine!;
  };
  const act = (action: "pause" | "resume" | "run" | "delete", routineId = "r1", cap = captainId) =>
    rpc<{ runId: string | null; requestedAt: number }>("routineAction", {
      captainId: cap,
      routineId,
      action,
    });
  const seeded =
    seed === "save"
      ? await saveOk()
      : seed === "direct"
        ? await createDirect(host, captainId)
        : null;
  const enabled = async () => (await listFirst())?.automation?.enabled;
  return { ...session, list, listFirst, enabled, save, saveOk, act, seeded };
}

async function withHeldGets(
  host: CaptainHost,
  fn: (old: () => void, followup: () => void, reads: () => number) => Promise<void>,
) {
  const [old, followup] = [deferred(), deferred()];
  let reads = 0;
  const call = host.automations.call;
  host.automations.call = async (method, input) => {
    const read = method === "automations_get" ? ++reads : 0;
    const result = await call(method, input);
    if (read === 1) await old.promise;
    if (read >= 3) await followup.promise;
    return result;
  };
  try {
    await fn(old.resolve, followup.resolve, () => reads);
  } finally {
    old.resolve();
    followup.resolve();
  }
}

describe("the Overview's routines", () => {
  test("saveRoutine, updates, cross-Captain refusal, routineAction, cache publish, and routineRuns work end to end", async () => {
    const { host, captainId, rpc, list, enabled, saveOk, act } = await routinesHost();
    expect(await saveOk()).toMatchObject({ id: "r1", name: SWEEP.name });
    expect(await list()).toMatchObject([
      { id: "r1", when: "Every weekday at 9:00 AM", automation: { enabled: true } },
    ]);
    expect(host.automations.rows.size).toBe(1);

    await saveOk({ schedule: { cron: "0 16 * * 5", timezone: "Europe/Berlin" } }, "r1");
    expect(firstAuto(host)?.trigger).toMatchObject({
      cron: "0 16 * * 5",
      timezone: "Europe/Berlin",
    });

    const autoId = firstAuto(host)!.id;
    const other = await newCaptain(host, ["--name", "Rampage", "--repo", "rampage"]);
    await expect(act("delete", "r1", other)).rejects.toThrow(/has no routine r1/);
    await expect(rpc("routineRuns", { captainId: other, routineId: "r1" })).rejects.toThrow(
      /has no routine r1/,
    );
    expect(host.server.store.routinesOf(captainId)).toHaveLength(1);

    const beforeInv = host.rpcInvalidations().length;
    // The service publishes before the RPC caches its result; the cache change publishes too.
    await act("pause");
    const hits = host
      .rpcInvalidations()
      .slice(beforeInv)
      .filter((e) => e?.includes(routinesTag(captainId)));
    expect(hits.length).toBeGreaterThanOrEqual(2);
    expect(await enabled()).toBe(false);
    await act("resume");
    expect(await enabled()).toBe(true);

    wireRoutineRun(host);
    const testRun = await act("run");
    expect(testRun).toEqual({ runId: expect.stringMatching(/^arun_/u), requestedAt: host.now() });
    const runs = async (runId?: string | null) =>
      (
        await rpc<{ runs: unknown[] }>("routineRuns", {
          captainId,
          routineId: "r1",
          ...(runId !== undefined && { runId }),
        })
      ).runs;
    await vi.waitFor(async () => expect(await runs()).toHaveLength(1));
    expect(await runs()).toMatchObject([
      { routineId: "r1", trigger: "test", status: "sent", automationRunId: testRun.runId },
    ]);
    expect(await runs(testRun.runId)).toEqual([(await runs())[0]]);
    expect(await runs("arun_missing")).toEqual([]);
    await act("delete");
    expect(await list()).toEqual([]);
    expect(host.automations.rows.has(autoId)).toBe(false);
  });

  test("a refused save lists the reasons in words and stores nothing", async () => {
    const { list, save } = await routinesHost("save");
    for (const [patch, expected] of [
      [{ name: "stalled crew SWEEP" }, /r1 is already named/],
      [
        { name: "Too often", schedule: { cron: "*/5 * * * *", timezone: "UTC" } },
        /at most every 15 minutes/,
      ],
      [
        { name: "Bad zone", schedule: { cron: "0 9 * * *", timezone: "Mars/Olympus" } },
        /unknown time zone/,
      ],
    ] as const) {
      const res = await save(patch);
      expect(res.ok).toBe(false);
      expect(res.blockers?.[0]?.reason).toMatch(expected);
    }
    expect((await list()).map((r) => r.id)).toEqual(["r1"]);
  });

  test("an edit sends only what changed, so a spent one-shot stays renameable", async () => {
    const { host, listFirst, save, saveOk } = await routinesHost();
    const at = host.now() + 60_000;
    await saveOk({ schedule: { at } });
    host.setNow(host.now() + 120_000);
    await saveOk({ name: "Renamed", schedule: { at } }, "r1");
    expect((await listFirst())?.name).toBe("Renamed");
    // A changed schedule in the past is still refused.
    expect((await save({ schedule: { at: at - 1 } }, "r1")).blockers?.[0]?.reason).toMatch(
      /time has passed/,
    );
  });

  test("a save from a stale revision is refused and changes nothing", async () => {
    const { host, listFirst, save, saveOk, seeded } = await routinesHost("save");
    const opened = seeded!.updatedAt;
    host.setNow(host.now() + 1_000);
    // Another client changes the cron.
    await saveOk({ schedule: { cron: "0 16 * * 5", timezone: "UTC" } }, "r1", opened);
    // This client still holds the original cron and renames.
    expect(await save({ name: "Renamed" }, "r1", opened)).toMatchObject({ ok: false, stale: true });
    expect(await listFirst()).toMatchObject({
      name: SWEEP.name,
      schedule: { cron: "0 16 * * 5", timezone: "UTC" },
    });
  });

  test("overlapping cron saves at the same revision cannot both succeed", async () => {
    const { host, save, seeded } = await routinesHost("save");
    const { release } = gateAutomations(host, ["automations_update"]);
    const edit = (cron: string) =>
      save({ schedule: { cron, timezone: "UTC" } }, "r1", seeded!.updatedAt);
    const first = edit("0 16 * * 5");
    await vi.waitFor(() => expect(host.automations.inFlight).toBe(1));
    const second = edit("0 18 * * 5");
    release();
    await expect(first).resolves.toMatchObject({ ok: true });
    await expect(second).resolves.toMatchObject({ ok: false, stale: true });
    expect(firstAuto(host)?.trigger).toMatchObject({ cron: "0 16 * * 5" });
  });

  test("a queued rename uses the committed name after a failed reservation rolls back", async () => {
    const { host, save, seeded } = await routinesHost("save");
    const { release } = gateAutomations(host, ["automations_update"]);
    host.automations.failNext.add("automations_update");
    const rename = () => save({ name: "Renamed" }, "r1", seeded!.updatedAt);
    const first = rename();
    await vi.waitFor(() => expect(host.automations.inFlight).toBe(1));
    expect(host.server.store.routine("r1")?.name).toBe("Renamed");
    const second = rename();
    await tick();
    release();
    await expect(first).resolves.toMatchObject({ ok: false, stale: false });
    await expect(second).resolves.toMatchObject({ ok: true, routine: { name: "Renamed" } });
    expect(firstAuto(host)?.name).toContain("Renamed");
  });

  test("a cold Active sample cannot publish after a successful CLI pause", async () => {
    const { host, as, listFirst, enabled } = await routinesHost("direct");
    await withHeldGets(host, async (old, followup, reads) => {
      expect((await listFirst())?.scheduleLoading).toBe(true);
      expectCliOk(await as(["routine", "pause", "r1"]));
      expect(firstAuto(host)?.enabled).toBe(false);
      await listFirst();
      old();
      await vi.waitFor(() => expect(reads()).toBeGreaterThanOrEqual(3));
      expect(await enabled()).not.toBe(true);
      followup();
      await vi.waitFor(async () => expect(await enabled()).toBe(false));
    });
  });

  test("a delayed Active read cannot overwrite a newer pause", async () => {
    const { host, listFirst, enabled, act } = await routinesHost("save");
    await withHeldGets(host, async (old, _followup, reads) => {
      await listFirst();
      await vi.waitFor(() => expect(reads()).toBe(1));
      await act("pause");
      expect(await enabled()).toBe(false);
      old();
      await vi.waitFor(() => expect(reads()).toBeGreaterThanOrEqual(3));
      expect(await enabled()).toBe(false);
    });
  });

  test("a cold load of twenty schedules publishes one tag, and unchanged refreshes skip per-routine lookups", async () => {
    const { host, captainId, list, invalidations } = await routinesHost();
    for (let i = 0; i < 20; i += 1) await createDirect(host, captainId, { name: `Sweep ${i}` });
    const { release } = gateAutomations(host);
    const before = invalidations().length;
    expect((await list()).every((row) => row.scheduleLoading)).toBe(true);
    release();
    await vi.waitFor(() => expect(invalidations().length).toBeGreaterThan(before));
    expect(
      invalidations()
        .slice(before)
        .filter((t) => t === routinesTag(captainId)),
    ).toHaveLength(1);
    expect((await list()).every((row) => !row.scheduleLoading)).toBe(true);

    const lookups = vi.spyOn(host.server.store, "routine");
    const callsBefore = host.automations.calls.length;
    expect((await list()).every((row) => !row.scheduleLoading)).toBe(true);
    await tick();
    expect(
      host.automations.calls.slice(callsBefore).filter((c) => c.method === "automations_get"),
    ).toHaveLength(20);
    expect(lookups).not.toHaveBeenCalled();
  });

  test("the list answers from data.db at once, then refreshes with the live schedule", async () => {
    const { host, captainId, listFirst, invalidations } = await routinesHost("direct");
    // Made by the CLI: the list has read nothing from Automations for it yet.
    const { release } = gateAutomations(host);
    const before = invalidations().length;
    expect(await listFirst()).toMatchObject({
      name: SWEEP.name,
      when: "Every weekday at 9:00 AM",
      automation: null,
      scheduleLoading: true,
    });
    release();
    await vi.waitFor(() => expect(invalidations().slice(before)).toContain(routinesTag(captainId)));
    expect(await listFirst()).toMatchObject({
      scheduleLoading: false,
      automation: { enabled: true },
    });
  });

  test("each row's live schedule is published as it arrives; a slow one holds back none", async () => {
    const { host, captainId, list, invalidations } = await routinesHost("direct");
    const slow = await createDirect(host, captainId, { name: "Digest" });
    const held = deferred();
    // Hold only the Digest routine's lookup.
    const call = host.automations.call;
    host.automations.call = async (method, input) => {
      if (method === "automations_get" && input["automationId"] === slow.automationId)
        await held.promise;
      return call(method, input);
    };
    await expectInvalidated(invalidations, routinesTag(captainId), () => list(), true);
    await vi.waitFor(async () =>
      expect((await list()).map((r) => [r.name, r.scheduleLoading])).toEqual([
        [SWEEP.name, false],
        ["Digest", true],
      ]),
    );
    held.resolve();
    await vi.waitFor(async () =>
      expect((await list()).every((r) => !r.scheduleLoading)).toBe(true),
    );
  });

  test("with Automations down, a row says its schedule is unavailable", async () => {
    const { host, listFirst, act } = await routinesHost("save");
    host.automations.down = true;
    await act("pause").catch(() => null);
    await listFirst();
    await vi.waitFor(async () =>
      expect(await listFirst()).toMatchObject({
        name: SWEEP.name,
        automation: null,
        automationError: expect.stringMatching(/^Schedule unavailable/u),
        scheduleLoading: false,
      }),
    );
  });
});

type Roster = {
  captain: { threadId: string; name: string };
  members: { threadId: string; role: string | null; task: string | null; state: string }[];
};

describe("crewRoster", () => {
  test("the menu and roster read a whole crew without per-thread SQLite queries", async () => {
    const { host, captainId, rpc } = await captainSession();
    const task = host.addTask("BBP-90");
    const keys = Array.from({ length: 32 }, (_, i) => {
      const id = `thr_member${i}`;
      host.addThread({ id, parentThreadId: captainId, status: "active" });
      seedCrewRole(host.server.store, captainId, { threadId: id, reportDueSince: 1000 });
      seedIssueThread(host.server.store, captainId, {
        threadId: id,
        taskId: task.id,
        taskKey: task.key,
      });
      return id;
    });
    // Count executions including statements prepared at startup.
    const proto: ReturnType<ReturnType<typeof host.bb.storage.database>["prepare"]> =
      Object.getPrototypeOf(host.bb.storage.database().prepare("SELECT 1"));
    const [gets, lists] = [vi.spyOn(proto, "get"), vi.spyOn(proto, "all")];
    try {
      expect(await rpc("crewOf", { keys })).toEqual(
        Object.fromEntries(keys.map((id) => [id, captainId])),
      );
      const roster = await rpc<{ members: { role: string }[] }>("crewRoster", { captainId });
      expect(roster.members.map((m) => m.role)).toEqual(keys.map(() => "Implement"));
      expect(gets.mock.calls.length + lists.mock.calls.length).toBeLessThan(20);
    } finally {
      gets.mockRestore();
      lists.mockRestore();
    }
  });

  test("returns Captain identity and live crew sorted by attention priority, excluding archived crew", async () => {
    const { host, captainId, dispatch, rpc } = await bannerHost();
    const specs: [string, string | null, Parameters<CaptainHost["updateThread"]>[1]][] = [
      [T1, null, { status: "idle", updatedAt: 5_000 }],
      [T2, null, { status: "active", updatedAt: 4_000 }],
      ["BBP-3", "Audit permissions", { status: "error", updatedAt: 3_000 }],
      ["BBP-4", "Clean up logs", { status: "idle", hasPendingInteraction: true, updatedAt: 2_000 }],
      ["BBP-5", "Old archived task", { status: "idle", archivedAt: 6_000, updatedAt: 6_000 }],
    ];
    const [idleCrew, workingCrew, erroredCrew, blockedCrew] = await Promise.all(
      specs.map(async ([key, title, patch]) => {
        if (title !== null) host.addTask(key, { title });
        const id = await dispatch(key);
        host.updateThread(id, patch);
        return id;
      }),
    );
    const roster = await rpc<Roster>("crewRoster", { captainId });
    expect(roster.captain).toEqual({
      threadId: captainId,
      name: "Plugins",
    });
    expect(roster.members.map((m) => [m.threadId, m.state, m.task, m.role])).toEqual([
      [blockedCrew, "needs-input", "BBP-4", "Implement"],
      [erroredCrew, "errored", "BBP-3", "Implement"],
      [workingCrew, "working", T2, "Implement"],
      [idleCrew, "idle", T1, "Implement"],
    ]);
  });

  test("degrades gracefully when Tasks is down and rejects non-Captain ids", async () => {
    const { host, captainId, dispatch, rpc } = await bannerHost();
    const crewId = await dispatch(T1);
    host.updateThread(crewId, { status: "active", updatedAt: 5_000 });
    host.tasks.down = true;
    const roster = await rpc<Roster>("crewRoster", { captainId });
    expect(roster.members).toMatchObject([
      { threadId: crewId, role: "Implement", task: null, state: "working" },
    ]);
    await expect(rpc("crewRoster", { captainId: crewId })).rejects.toThrow(/not a live Captain/u);
  });

  test("the roster, banner and badge share pending reads until a crew event", async () => {
    const { host, captainId, blockCrew, rpc, needsYou } = await bannerHost();
    const child = await blockCrew(T1, "int_1");
    const hold = deferred();
    host.threadHolds.list = hold.promise;
    const listParents = () =>
      host.sdkCalls<{ parentThreadId?: string }>("threads.list").map((a) => a.parentThreadId);
    const before = listParents().length;
    const pending = Promise.all([
      rpc("crew", { captainId }),
      rpc("crewRoster", { captainId }),
      needsYou(),
    ]);
    try {
      await vi.waitFor(() => expect(listParents().slice(before)).toEqual([captainId]));
      host.threadHolds.list = null;
      await host.emitThread("thread.active", {
        id: child,
        parentThreadId: captainId,
        status: "active",
      });
      expect(await needsYou()).toEqual({ [captainId]: 2 });
      expect(listParents().slice(before)).toEqual([captainId, captainId]);
    } finally {
      hold.resolve();
      await pending;
    }
    host.updateThread(child, { hasPendingInteraction: false });
    expect(await needsYou()).toEqual({ [captainId]: 1 });
  });
});

describe("zero-arg RPC inputs and removed methods", () => {
  test("ladders, captains, hiddenCaptains and homeProjects accept both {} and null, reject unknown keys, and removed icon RPCs return unknown_method", async () => {
    const { captainId, rpc } = await bannerHost();
    for (const method of ["ladders", "captains", "hiddenCaptains", "homeProjects"] as const) {
      expect(await rpc(method, null)).toEqual(await rpc(method, {}));
      await expect(rpc(method, { unexpected: true })).rejects.toThrow(
        /rpc input validation failed/u,
      );
    }
    expect(await rpc("captains", null)).toEqual({ ids: [captainId] });
    expect(await rpc("hiddenCaptains", null)).toEqual({ ids: [] });
    await expect(rpc("captainIcons")).rejects.toMatchObject({ code: "unknown_method" });
    await expect(rpc("setIcon", { captainId, icon: null })).rejects.toMatchObject({
      code: "unknown_method",
    });
    expect(await rpc("captains")).toEqual({ ids: [captainId] });
  });
});

describe("crewWatch disposal and stale context", () => {
  test.each([
    ["stops polling cleanly on plugin dispose without logging stale warnings", "dispose"],
    [
      "breaks out of poll immediately on PluginContextStaleError instead of looping every tick",
      "stale",
    ],
  ] as const)("%s", async (_label, mode) => {
    const { host, captainId } = await bannerHost();
    if (mode === "stale") host.threadFaults.list = new PluginContextStaleError("captain");
    const reads = () => host.sdkCalls("threads.list").length;
    const readsBefore = reads();
    let logsBefore = host.logs().length;
    const stop = host.harness.behavior.experimental_watchRpc("crew", { input: { captainId } });
    if (mode === "dispose") {
      await sleep(60);
      logsBefore = host.logs().length;
      await host.harness.lifecycle.dispose();
      const readsAtDispose = reads();
      await sleep(100);
      expect(reads()).toBe(readsAtDispose);
    } else {
      await sleep(120);
      expect(reads() - readsBefore).toBe(1);
    }
    expect(host.logs().slice(logsBefore)).toEqual([]);
    stop();
  });
});
