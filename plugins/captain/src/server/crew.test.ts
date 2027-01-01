import { run } from "../../test/run.ts";
// These downstream tests start after Review verification. rounds.test.ts exercises the CLI gate.
vi.mock(import("./rounds.ts"), async (original) => ({
  ...(await original()),
  verifyRound: (await import("../../test/verified-round.ts")).verifiedRound,
}));
import { listChildren, tasksBlocker } from "./crew.ts";
import { TasksError } from "./tasks-client.ts";
import { describe, expect, test, vi } from "vite-plus/test";
import { isShipApproval } from "../core/ship.ts";
import { activeTasksTag, asksTag } from "../contract/rpc.ts";
import {
  attachPr,
  captainSession,
  crewSpawns,
  expectCliOk,
  expectCliRefused,
  firstResult,
  newCaptain,
  openStoredAsk,
  parseCliJson as json,
  pendingInteraction,
  queuedRow,
  report,
  PLUGIN_CALLER,
  sentTexts,
  taskCalls,
  writeDrive,
  type FakeOptions,
} from "../../test/test-host.ts";

test.each([
  ["scope_mismatch", "Linear team grant and rebind with bb captain repo bind"],
  ["wrong_team", "bb captain repo bind"],
  ["invalid_state_map", "Linear team workflow states"],
  ["unknown_outcome", "retry shortly; bb linear status"],
] as const)("Tasks blocker for %s", (code, hint) => {
  const error = new TasksError("refused", { cause: { code }, timedOut: false });
  expect(tasksBlocker(error)).toEqual({ reason: "refused", fix: expect.stringContaining(hint) });
});

const T1 = "BBP-1";
const T2 = "BBP-2";
const IMPL = "Implement";
const HEAD_A = "a".repeat(40);
const HEAD_B = "b".repeat(40);

const askArgs = (
  text: string,
  o: {
    kind?: string;
    task?: string;
    options?: string[];
    detail?: string;
    detailFile?: string;
  } = {},
) => [
  "ask",
  text,
  ...(o.kind ? ["--kind", o.kind] : []),
  ...(o.task ? ["--task", o.task] : []),
  ...(o.options ?? []).flatMap((opt) => ["--option", opt]),
  ...(o.detail !== undefined ? ["--detail", o.detail] : []),
  ...(o.detailFile !== undefined ? ["--detail-file", o.detailFile] : []),
];
const dispatchArgs = (keys: string | string[], role: string, ...extra: string[]) => [
  "dispatch",
  ...(Array.isArray(keys) ? keys : [keys]),
  "--role",
  role,
  ...extra,
];
const cacheAskArgs = (...options: string[]) =>
  askArgs("Pick the cache backend", { task: T1, options, detail: "Builds re-download deps." });
const seatAskArgs = (text = "Pick an account", ...options: string[]) =>
  askArgs(text, { task: T1, options: options.length ? options : ["A", "B"], detail: "Seats." });

type Session = Awaited<ReturnType<typeof captainSession>>;
const crewStore = ({ host, captainId, dispatch }: Session) => {
  const { store } = host.server;
  return {
    store,
    task: (i = 0) => host.tasks.tasks[i]!,
    spawns: () => crewSpawns(host),
    comments: () => host.tasks.comments,
    commentBodies: () => host.tasks.comments.map((c) => c.body),
    ask: (id: string) => store.ask(id),
    due: (id: string) => store.crewRole(id)?.reportDueSince,
    expectAskState: (id: string, want: Record<string, unknown>) =>
      expect(store.ask(id)).toMatchObject(want),
    openStoredAsk: (o: Partial<Parameters<typeof store.openAsk>[0]> = {}) =>
      openStoredAsk(store, captainId, o, host.tasks.tasks),
    async idleCrew(key = T1, role = IMPL) {
      const id = await dispatch(key, role);
      host.updateThread(id, { status: "idle" });
      return id;
    },
    taskVerdicts: (i = 0) =>
      store.verdictsOf([host.tasks.tasks[i]!.id]).get(host.tasks.tasks[i]!.id),
    notifyPushes: () => host.pushes.filter((p) => p.method === "notifications.send"),
    taskCalls: (m: string) => taskCalls(host, m),
    captainAsks: (open?: boolean) => store.asksOf(captainId, open ? { open: true } : undefined),
    sentTexts: (id: string) => sentTexts(host, id),
  };
};

/** A Captain over bb-plugins (Tasks key BBP) with two tasks, and its presets created by `new`. */
async function crewHost(options: FakeOptions = {}) {
  const session = await captainSession({
    ...options,
    tasks: [
      { key: T1, title: "Render PR images" },
      { key: T2, title: "Fix the sidebar" },
    ],
  });
  const { host, captainId, run, as, asJson } = session;
  writeDrive(host, captainId, "repos/BBP.md", "Repo: get-bb/bb-plugins\n");
  for (const [i, number] of [42, 43].entries()) {
    const t = host.tasks.tasks[i]!;
    attachPr(host, t.id, {
      url: `https://github.com/get-bb/bb-plugins/pull/${number}`,
      number,
      title: t.title,
    });
  }
  host.pushes.length = 0;
  const asOk = async (argv: string[]) => expectCliOk(await as(argv));
  const review = (key: string, val: string, ...extra: string[]) =>
    as(["verdict", key, "review", val, ...extra]);
  const jsonExit = async (argv: string[], code: number) => {
    const { result, json: body } = await asJson(argv);
    expect(result.exitCode).toBe(code);
    return body;
  };
  const dispatchCmd = (keys: string | string[], role: string, ...extra: string[]) =>
    as(dispatchArgs(keys, role, ...extra));
  return {
    ...session,
    ...crewStore(session),
    asOk,
    review,
    reviewOk: async (k: string, v: string, ...ex: string[]) =>
      expectCliOk(await review(k, v, ...ex)),
    dispatchCmd,
    dispatchOk: async (k: string | string[], r: string, ...ex: string[]) =>
      expectCliOk(await dispatchCmd(k, r, ...ex)),
    asFail: async (argv: string[], ...snips: string[]) =>
      expectCliRefused(await as(argv), ...snips),
    jsonOk: (argv: string[]) => jsonExit(argv, 0),
    jsonFail: (argv: string[]) => jsonExit(argv, 1),
    reviewShip: (k: string, h: string, ...ex: string[]) =>
      review(k, "passed", "--head", h, "--ship", ...ex),
    reviewShipAsk: async (k: string, h: string) =>
      (await jsonExit(["verdict", k, "review", "passed", "--head", h, "--ship"], 0)).results[1],
    resolveAsk: (id: string, answer: string, extra: string[] = [], tid?: string) =>
      run(["ask", "resolve", id, "--answer", answer, ...extra], tid),
    tell: (targets: string[], msg: string, ...extra: string[]) =>
      as(["tell", ...targets, ...extra, "--message", msg]),
    tellRule: (msg: string) => as(["tell", "--all", "--rule", "--message", msg]),
    statusJson: async (extra: string[] = []) =>
      JSON.parse((await asOk(["status", ...extra, "--json"])).stdout) as {
        cursor: string;
        counts: Record<string, number>;
        rows: { id: string; state: string; thread: string | null; head: string | null }[];
      },
  };
}

describe("bb captain dispatch", () => {
  test("--dry-run plans without spawning, invalid roles refuse, and a spawn refusal is not retried", async () => {
    const s = await crewHost();
    const dry = await s.dispatchOk(T1, IMPL, "--dry-run");
    expect(dry.stdout).toBe(
      `${T1}  -  Implement  planned  rung 1 claude-code claude-opus-5-5 high · preset Captain Implement · 1 · machine the repo's source machine · branch the default branch\n`,
    );
    expectCliRefused(
      await s.dispatchCmd(T1, "Implement,Review"),
      "dispatch --role Implement first, then --role Review",
    );
    expectCliRefused(await s.dispatchCmd(T1, "Ship"), "Ship is not started through dispatch");
    expect(s.spawns()).toHaveLength(0);
    s.host.spawn.mode = "refuse";
    const body = await s.jsonFail(dispatchArgs(T1, IMPL));
    expect([body.results[0]?.["state"], s.spawns().length]).toEqual(["failed", 1]);
  });

  test("two dispatches of one task at once start one thread", async () => {
    const s = await crewHost();
    const res = await Promise.all([
      s.dispatchCmd(T1, IMPL, "--json"),
      s.dispatchCmd(T1, IMPL, "--json"),
    ]);
    expect(res.map((r) => firstResult(r)?.["state"]).sort()).toEqual(["exists", "started"]);
    expect(s.spawns()).toHaveLength(1);
  });
});

describe("bb captain verdict", () => {
  test("--ship opens the ship ask only after review passed or skipped and refreshes active tasks", async () => {
    const s = await crewHost();
    expectCliRefused(await s.review(T1, "findings", "--ship"), `${T1}'s review is findings`);
    expect(await s.reviewShipAsk(T1, HEAD_A)).toMatchObject({
      id: "a1",
      state: "open",
      kind: "ship",
      task: T1,
      shipPath: "pr",
      text: `Ship ${T1}: Render PR images`,
      options: ["Ship", "Hold"],
    });
    // The verdict's own refresh runs before the ask exists; the ask's batch refreshes again.
    const opened = s.host.rpcInvalidations().find((batch) => batch?.includes(asksTag(s.captainId)));
    expect(s.ask("a1")?.kind).toBe("ship");
    expect(opened).toContain(activeTasksTag(s.captainId));
    // The refused call wrote nothing; the second recorded the passed verdict.
    expect(s.taskVerdicts()).toMatchObject([{ field: "review", value: "passed", head: HEAD_A }]);
    expect(s.comments()[0]?.body).toMatch(/^Asked: Ship BBP-1: Render PR images \(a1\)/u);
    expect(s.comments()[0]?.body).toContain("Ships PR #42 into main.");
    expect(s.host.pushes).toEqual([
      {
        method: "notifications.send",
        input: {
          title: `Ship ${T1}: Render PR images`,
          body: `Plugins Captain · ${T1} · ship`,
          threadId: s.captainId,
        },
      },
    ]);
  });
});

describe("bb captain ask", () => {
  const openLegacyCacheAsk = (s: Awaited<ReturnType<typeof crewHost>>, options: string[]) =>
    s.openStoredAsk({
      kind: "decision",
      text: "Pick the cache backend",
      detail: "Builds re-download deps.",
      options,
    });

  test.each<[string, string[], "reason" | "fix", unknown[]]>([
    [
      "a detail-file refusal includes option blockers for an unmatched ask",
      askArgs("Pick a label", {
        kind: "improve",
        options: ["Very long option", "Red"],
        detailFile: "-",
      }),
      "reason",
      [
        "a file option cannot read stdin here",
        expect.stringContaining('option "Very long option" is 16 columns'),
      ],
    ],
    [
      "a decision needs its task and two options; an ask is one line of at most 80 characters",
      askArgs("x".repeat(81), { options: ["Only one option"], detail: "Blocked on the account." }),
      "fix",
      [
        'shorten it, such as "Pick the Unity account for cloud crew"; put the rest in --detail',
        "pass --task <key>",
        "pass --option <recommended> --option <other>",
        'shorten it to a label, such as "Redis", with no ⭐ or other marker; move the detail into --detail-file',
      ],
    ],
  ])("%s", async (_name, argv, field, expected) => {
    const s = await crewHost();
    expect((await s.jsonFail(argv)).blockers.map((b) => b[field])).toEqual(expected);
    expect(s.captainAsks()).toEqual([]);
  });

  test("a lost acknowledgement is recovered without a second answer, even after reload", async () => {
    const s = await crewHost();
    await s.as(seatAskArgs("Pick an account", "Studio", "Personal"));
    s.host.loseSendReply.add(s.captainId);
    const first = await s.resolveAsk("a1", "Studio", ["--json"]);
    expect(firstResult(first)).toMatchObject({ state: "undelivered" });
    await s.host.reload();
    const retry = await s.resolveAsk("a1", "Studio");
    expect(retry.stdout).toContain("answered");
    expect(s.host.server.store.ask("a1")?.answerDeliveredAt).not.toBeNull();
    expect(s.host.sent.filter((row) => row.text.includes('a1 answered "Studio"'))).toHaveLength(1);
  });

  test("unavailable history holds a retry, and finding the message queued confirms acceptance", async () => {
    const s = await crewHost();
    await s.as(seatAskArgs("Pick an account", "Studio", "Personal"));
    s.host.sendFails.add(s.captainId);
    await s.resolveAsk("a1", "Studio");
    s.host.sendFails.clear();
    s.host.harness.sdk.stub("threads.promptHistory", async () => {
      throw new Error("offline");
    });
    const blocked = await s.resolveAsk("a1", "Studio", ["--json"]);
    expect(firstResult(blocked)).toMatchObject({ state: "undelivered" });
    s.host.queued.set(s.captainId, [
      queuedRow("queued", `[captain] a1 answered "Studio" · ${T1} Pick an account`, {
        kind: "turn",
      }),
    ]);
    expect((await s.resolveAsk("a1", "Studio")).stdout).toContain("answered");
    expect(s.host.sent).toHaveLength(0);
  });

  test("a changed page boundary cannot hide a continuously present child or duplicate a sibling", async () => {
    const { host, captainId } = await crewHost();
    const ids = Array.from({ length: 201 }, (_, i) => `thr_${i}`);
    for (const id of ids) host.addThread({ id, parentThreadId: captainId });
    host.harness.sdk.stub("threads.experimental_listDescendants", async () => {
      host.threads.delete(ids[0]!);
      const moved = host.threads.get(ids[1]!)!;
      host.threads.delete(moved.id);
      host.threads.set(moved.id, moved);
      return { threads: [{ threadId: captainId, descendantIds: ids.slice(1) }] };
    });
    const rows = await run(listChildren(host.bb, captainId, false));
    expect(rows).toHaveLength(200);
    expect(new Set(rows.map((row) => row.id))).toEqual(new Set(ids.slice(1)));
  });

  test("identical legacy options can retry a push, and a refusing rerun with new ones changes nothing", async () => {
    const s = await crewHost();
    const options = ["Keep\nthe in-memory cache", "Redis"];
    openLegacyCacheAsk(s, options);
    const ask = (detail: string, first: string = options[0]!) =>
      s.as([...cacheAskArgs(first, "Redis").slice(0, -1), detail, "--json"]);

    expect(firstResult(await ask("Builds re-download deps."))).toMatchObject({ state: "exists" });
    expect(s.notifyPushes()).toHaveLength(1);
    const refused = await ask(" ", "Use\nother cache");
    expect(json(refused.stdout).blockers.map((b) => b.reason)).toEqual([
      expect.stringContaining("an ask needs detail"),
      expect.stringContaining("spans lines"),
      expect.stringContaining("is 15 columns"),
    ]);
    expect(s.captainAsks().map((a) => a.options)).toEqual([options]);
  });

  test("long-option reruns that no longer match an open ask are refused, whether answered mid-command or under a moved task key", async () => {
    const s = await crewHost();
    const ask = (...options: string[]) => s.as(cacheAskArgs(...options));
    await ask("Redis", "SQLite");
    const task = s.task();
    Object.assign(task, { key: "BBP-9", formerKeys: [T1] });
    const truncMsg = `option "${"x".repeat(23)}…" is 70 columns`;
    const bad = () => ask("x".repeat(70), "Move to Redis!!");
    expectCliRefused(await bad(), truncMsg, 'option "Move to Redis!!" is 15 columns');
    expect(s.captainAsks().map((a) => [a.id, a.taskKey])).toEqual([["a1", T1]]);

    Object.assign(task, { key: T1, formerKeys: [] });
    const [racing] = await Promise.all([
      bad(),
      s.rpc("resolveAsk", { askId: "a1", answer: "Redis" }),
    ]);
    expect(racing.exitCode).toBe(1);
    expectCliRefused(await bad(), truncMsg);
    expect(s.captainAsks().map((a) => a.id)).toEqual(["a1"]);
  });
});

describe("the Ship gate: only the Captain or the user acts for a Captain", () => {
  const verdictArgs = ["verdict", T1, "review", "passed", "--head", HEAD_A, "--ship"];

  const shadowCaptain = async (s: Awaited<ReturnType<typeof crewHost>>) => {
    await s.as(verdictArgs);
    const shadow = await newCaptain(s.host, ["--name", "Shadow", "--repo", "bb-plugins"]);
    writeDrive(s.host, shadow, "repos/BBP.md", "Repo: get-bb/bb-plugins\n");
    return shadow;
  };

  test("a failed send of a cross-Captain supersede is left for the background check", async () => {
    const s = await crewHost();
    const shadow = await shadowCaptain(s);
    s.host.sendFails.add(s.captainId);
    const res = expectCliOk(
      await s.run(["verdict", T1, "review", "findings", "--head", HEAD_A], shadow),
    );
    expect(res.stderr).toContain("a1: answer not delivered to the Captain");
    s.expectAskState("a1", { answer: "Superseded", answerDeliveredAt: null, deliveryAttempts: 1 });
  });

  test("only the user answers a ship ask (CLI or banner), non-users are refused, and verdict --ship dedupes it", async () => {
    const s = await crewHost();
    await s.as(verdictArgs);
    const resolveShip = ["ask", "resolve", "a1", "--answer", "Ship"];
    await s.asFail(resolveShip, "only the user ships a change or asks for changes");
    await expect(
      s.host.callRpc("resolveAsk", { askId: "a1", answer: "Ship" }, PLUGIN_CALLER),
    ).rejects.toThrow("only the user answers an ask");
    expect(s.ask("a1")?.answer).toBeNull();

    s.host.sendFails.add(s.captainId);
    expectCliOk(await s.resolveAsk("a1", "Ship"));
    s.host.sendFails.delete(s.captainId);
    // The Captain may rerun the same answer to retry its send; that keeps the user as its source.
    await s.asOk(resolveShip);
    const shown = await s.jsonOk(["ask", "show", "a1"]);

    s.expectAskState("a1", { answer: "Ship", answeredBy: "user" });
    expect(shown.results[0]).toMatchObject({
      id: "a1",
      kind: "ship",
      task: T1,
      head: HEAD_A,
      verdict: "passed",
      shipPath: "pr",
      answer: "Ship",
      answeredBy: "user",
      detail: expect.stringContaining(`Review passed at ${HEAD_A}.`),
    });
    expect((await s.asOk(["ask", "show", "a1"])).stdout).toBe(
      `a1  answered  ship  ${T1}  @${HEAD_A}  Ship  by user\n`,
    );
    expect(await s.reviewShipAsk(T1, HEAD_A)).toMatchObject({
      id: "a1",
      state: "exists",
      answer: "Ship",
    });
    expect(s.captainAsks()).toHaveLength(1);
    // Banner RPC also records the user as the answerer.
    await s.reviewShip(T2, HEAD_B);
    await s.rpc("resolveAsk", { askId: "a2", answer: "Ship" });
    expect(s.ask("a2")?.answeredBy).toBe("user");
  });

  test("compatibility: a legacy pre-rename Merge answer on an old ship ask is accepted as equal to Ship and dedupes reruns", async () => {
    const s = await crewHost();
    const oldAsk = s.openStoredAsk({
      head: HEAD_A,
      verdict: "passed",
      detail: `Review passed at ${HEAD_A}.`,
      options: ["Merge", "Hold"],
      askedAt: 100,
    });
    expect(s.store.answerAsk(oldAsk.id, "Merge", "user", 200)).toBe(true);
    expect(isShipApproval(s.ask(oldAsk.id)?.answer)).toBe(true);
    expect(isShipApproval("Ship")).toBe(true);
    expect(isShipApproval("Hold")).toBe(false);
    // Retrying delivery with --answer Ship succeeds against a pre-rename Merge record.
    await s.asOk(["ask", "resolve", oldAsk.id, "--answer", "Ship"]);
    expect(s.ask(oldAsk.id)?.answerDeliveredAt).not.toBeNull();
    // Rerunning verdict --ship for the already-approved head dedupes and opens no second ask.
    expect(await s.reviewShipAsk(T1, HEAD_A)).toMatchObject({ id: oldAsk.id, state: "exists" });
    expect(s.captainAsks()).toHaveLength(1);
  });
});

describe("bb captain tell", () => {
  test("an adopted idle thread gets rules told after its adoption above its contract", async () => {
    const s = await crewHost();
    await s.tellRule("Older rule, already in CREW.md.");
    s.host.addThread({ id: "thr_old", status: "idle" });
    await s.dispatchCmd(T1, IMPL, "--thread", "thr_old");
    const rule = await s.tellRule("Never push to main.");
    await s.tell([T1], "Start with the tests.");

    expect(rule.stdout).toContain(`thr_old  queued  ${T1}  Implement`);
    const [text] = s.host.sent.map((m) => m.text);
    expect(s.host.sent).toHaveLength(1);
    expect(text).not.toContain("Older rule");
    expect(text).toMatch(/^Rules from the "Plugins" Captain/u);
    expect(text?.indexOf("- Never push to main.")).toBeLessThan(
      text?.indexOf("You are now crew") ?? -1,
    );
    expect(text).toMatch(/Start with the tests\.$/u);
  });
});

describe("bb captain status", () => {
  /** A Captain with one crew thread in each state the default read shows, plus a working one. */
  async function busyCaptain() {
    const s = await crewHost();
    s.host.addTask("BBP-3", { title: "Blocked task" });
    const working = await s.dispatch(T1, IMPL);
    const stalled = await s.idleCrew(T2);
    const blocked = await s.dispatch("BBP-3", IMPL);
    s.host.updateThread(blocked, { status: "idle", hasPendingInteraction: true });
    s.host.interactions.set(blocked, [
      pendingInteraction(blocked, "int_1", "secrets request: UNITY_TOKEN"),
    ]);
    s.host.setNow(1_000 + 40 * 60_000);
    await s.as(seatAskArgs());
    s.host.setNow(1_000 + 60 * 60_000);
    return { ...s, working, stalled, blocked };
  }

  test("--since returns only rows changed after the cursor, plus every stalled and blocked row", async () => {
    const s = await busyCaptain();
    const { cursor } = await s.statusJson();
    s.host.setNow(s.host.now() + 60_000);
    await report(s.host, T1, s.working);
    const since = await s.statusJson(["--since", cursor]);
    const unchanged = await s.statusJson(["--since", since.cursor]);
    await s.asFail(["status", "--since", "yesterday"]);
    const ids = (b: typeof since) => b.rows.map((r) => `${r.id} ${r.state}`);
    expect(ids(since)).toEqual(["BBP-3 blocked", `${T2} stalled`, `${T1} working`]);
    expect(ids(unchanged)).toEqual(["BBP-3 blocked", `${T2} stalled`]);
  });
});

test("a skipped configure recovers current crew rules without claiming delivery", async () => {
  const s = await crewHost();
  const id = await s.dispatch(T1, IMPL);
  const read = () => s.host.runCli(["role", "show", "--contract"], { threadId: id });
  expect(s.store.servedOf([id])).toEqual([]);
  const result = await read();
  expect(result.stdout).toContain("Repo: get-bb/bb-plugins");
  expect(result.stdout).toContain("# Role: Implement");
  expect(result.stdout).toContain("bb captain report <key>");
  expect(s.store.servedOf([id])).toEqual([]);
  expect(await read()).toEqual(result);
  expectCliRefused(await s.as(["role", "show", "--contract"]), "Missing crew role");
  expectCliRefused(
    await s.host.runCli(["role", "show", "--contract"]),
    "inside the dispatched crew thread",
  );
});

test("contract recovery cannot bypass missing projects, retired rows, other Captains or non-dispatched roles", async () => {
  const s = await crewHost();
  const id = await s.dispatch(T1, IMPL);
  const read = () => s.run(["role", "show", "--contract"], id);
  s.host.updateThread(id, { projectId: "" });
  expectCliRefused(await read(), "Missing crew project");
  s.host.updateThread(id, { projectId: "proj_plugins" });
  const db = s.host.bb.storage.database();
  const other = await newCaptain(s.host, ["--name", "Shadow", "--repo", "bb-plugins"]);
  db.prepare("UPDATE crew_roles SET captain_id = ? WHERE thread_id = ?").run(
    s.host.captainKey(other),
    id,
  );
  expectCliRefused(await read(), "Missing crew role");
  db.prepare("UPDATE crew_roles SET captain_id = ?, role = 'plan' WHERE thread_id = ?").run(
    s.host.captainKey(s.captainId),
    id,
  );
  expectCliRefused(await read(), "Missing crew role");
  db.prepare("DELETE FROM crew_roles WHERE thread_id = ?").run(id);
  const metadata = await s.host.bb.sdk.threads.getPluginMetadata({ threadId: id });
  s.host.metadata.set(id + " captain", { ...metadata, role: "Ship" });
  expectCliRefused(await read(), "Missing crew role");
  s.host.metadata.set(id + " captain", {
    crew: { captainId: other, taskId: s.task().id, taskKey: T1, role: "implement" },
  });
  expectCliRefused(await read(), "Missing crew role");
  expect(s.store.hasCrewRow(id)).toBe(false);
  expectCliRefused(await s.run(["role", "show", "--contract"], "thr_missing"), "could not read");
});
