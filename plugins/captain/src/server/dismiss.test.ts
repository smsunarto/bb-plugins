import { describe, expect, test, vi } from "vitest";
import { DISMISSED_ANSWER, isShipApproval } from "../contract/ship.ts";
import { ANSWER_BACKOFF_MS } from "./asks.ts";
import { NOTICE } from "./store.ts";
import { dismissedAskSql } from "./store/asks.ts";
import {
  captainSession,
  deferred,
  expectUsesIndex,
  newCaptain,
  parseCliJson as json,
  writeDrive,
} from "../../test/test-host.ts";

type Items = { items: Record<string, unknown>[] };

const head = "a".repeat(40);
const ASK_ON_TASK = ["ask", "--task", "BBPLUGINS-1", "--detail", "x"];
const verdictArgs = ["verdict", "BBPLUGINS-1", "review", "passed", "--head", head, "--ship"];
const askArgs = [
  "ask",
  "Pick the cache backend",
  "--task",
  "BBPLUGINS-1",
  "--option",
  "Redis",
  "--option",
  "SQLite",
  "--detail",
  "Builds re-download deps.",
];
const WAKE = "[captain] a1 dismissed · BBPLUGINS-1 Pick the cache backend";

const approvalInteraction = (threadId: string, id: string, title: string) => ({
  id,
  threadId,
  status: "pending" as const,
  createdAt: 1_000,
  payload: { kind: "approval", title, subject: { kind: "command_execution" }, data: null },
});

const secretInteraction = (threadId: string, id: string, data: Record<string, unknown>) => ({
  id,
  threadId,
  status: "pending" as const,
  createdAt: 2_000,
  origin: { kind: "plugin", pluginId: "scott-secrets", rendererId: "secret-request" },
  payload: { kind: "plugin", title: "Secrets for KEY", data },
});

/** A Captain with one decision ask, a1, on BBPLUGINS-1, and a PR there for a ship ask. */
async function dismissHost() {
  const session = await captainSession({
    tasks: [
      { key: "BBPLUGINS-1", title: "Render PR images" },
      { key: "BBPLUGINS-2", title: "Fix the sidebar" },
    ],
  });
  const { host, captainId, run, as, rpc, dispatch } = session;
  writeDrive(host, captainId, "repos/BBPLUGINS.md", "Repo: get-bb/bb-plugins\n");
  host.tasks.pullRequests.set(host.tasks.tasks[0]!.id, [
    {
      url: "https://github.com/get-bb/bb-plugins/pull/42",
      number: 42,
      title: "Render PR images",
      state: "open",
      threadIds: [],
    },
  ]);
  const asks = async () => (await rpc<Items>("asks", { captainId })).items;
  const crew = async () => (await rpc<Items>("crew", { captainId })).items;
  const dismiss = (key: string, extra: Record<string, unknown> = {}) =>
    rpc("dismiss", { captainId, key, ...extra });
  const resolve = (id: string, ...extra: string[]) => run(["ask", "resolve", id, ...extra]);
  const show = (id: string, ...extra: string[]) => run(["ask", "show", id, ...extra]);
  const ask = (id = "a1") => host.server.store.ask(id);
  const noticeDismissed = (key: string) => host.server.store.noticeDismissed(key);
  const wakes = (match = "a1 dismissed") =>
    host.sent.filter((s) => s.threadId === captainId && s.text.includes(match)).map((s) => s.text);
  const blockCrew = async (title = "Run the migration") => {
    const thread = await dispatch("BBPLUGINS-2");
    host.updateThread(thread, { status: "idle", hasPendingInteraction: true });
    host.interactions.set(thread, [approvalInteraction(thread, "int_1", title)]);
    return thread;
  };
  const openAndDismissShip = async () => {
    expect((await as(verdictArgs)).exitCode).toBe(0);
    const ship = host.server.store.asksOf(captainId).find((item) => item.kind === "ship")!;
    await dismiss(`ask:${ship.id}`);
    return ship;
  };
  expect((await as(askArgs)).exitCode).toBe(0);
  return {
    ...session,
    asks,
    crew,
    dismiss,
    resolve,
    show,
    ask,
    noticeDismissed,
    wakes,
    blockCrew,
    openAndDismissShip,
  };
}

describe("Dismiss on an ask", () => {
  test("closes it as dismissed, distinct from an ordinary Dismissed option, and wakes the Captain once", async () => {
    const { host, as, asks, dismiss, resolve, show, ask, wakes } = await dismissHost();
    const comments = host.tasks.comments.length;
    expect(await dismiss("ask:a1")).toEqual({ dismissedAt: host.now() });
    expect(ask()).toMatchObject({
      answer: DISMISSED_ANSWER,
      answeredBy: "user",
      dismissedAt: host.now(),
      answerDeliveredAt: host.now(),
    });
    expect(await asks()).toEqual([]);
    expect(wakes()).toEqual([WAKE]);
    // Nothing is posted on the task.
    expect(host.tasks.comments.length).toBe(comments);
    expect(json((await show("a1", "--json")).stdout).results[0]).toMatchObject({
      id: "a1",
      state: "dismissed",
      dismissed: true,
      answer: DISMISSED_ANSWER,
      answeredBy: "user",
    });
    expect((await show("a1")).stdout).toContain("a1  dismissed  decision");

    // An option named Dismissed stays an ordinary answer.
    await as([...ASK_ON_TASK, "Keep or drop", "--option", "Dismissed", "--option", "Keep"]);
    expect((await resolve("a2", "--answer", "Dismissed")).exitCode).toBe(0);
    expect(ask("a2")).toMatchObject({ answer: "Dismissed", dismissedAt: null });
    expect(json((await show("a2", "--json")).stdout).results[0]).toMatchObject({
      state: "answered",
      dismissed: false,
    });
  });

  test("has no Undo, refuses re-dismiss/answer/answered-dismiss/non-user caller, and re-asking says not now (findings 1, 5)", async () => {
    const { host, captainId, as, rpc, asks, dismiss, resolve, ask, wakes } = await dismissHost();
    // Only the user dismisses, from a bb client.
    await expect(
      host.harness.behavior.callRpc("dismiss", { captainId, key: "ask:a1" }, {
        experimental_caller: { kind: "plugin", pluginId: "other" },
      } as never),
    ).rejects.toThrow("only the user can dismiss a banner item");
    expect(ask()?.answer).toBeNull();

    await dismiss("ask:a1");
    await expect(rpc("undismiss", { captainId, key: "ask:a1" })).rejects.toThrow();
    await expect(dismiss("ask:a1")).rejects.toThrow("a1 is already dismissed");
    const answered = await resolve("a1", "--answer", "Redis");
    expect(answered.exitCode).toBe(1);
    expect(answered.stderr).toContain("a1 was dismissed by the user: not now");
    host.setNow(host.now() + 60 * 60_000);
    await host.server.check.pass();
    expect(wakes()).toEqual([WAKE]);

    // Asking again after a Dismiss opens one new ask and says not now; the dismissed one stays closed.
    const again = await as(askArgs);
    expect(again.exitCode).toBe(0);
    expect(again.stdout + again.stderr).toContain(
      "the user dismissed a1, the same ask, which means not now",
    );
    expect((await asks()).map((item) => item["id"])).toEqual(["a2"]);
    expect(ask()?.answer).toBe(DISMISSED_ANSWER);

    // Dismissing an answered ask is refused.
    await resolve("a2", "--answer", "Redis");
    await expect(dismiss("ask:a2")).rejects.toThrow('already answered "Redis"');
  });

  test.each([
    ["a resend while the wake is in flight sends nothing more (finding 2)", false],
    [
      "a held send stays claimed past its retry time, so a late success wakes once (round 2, finding 2)",
      true,
    ],
  ])("%s", async (_name, pastRetry) => {
    const { host, dismiss, resolve, ask, wakes } = await dismissHost();
    const hold = deferred();
    host.threadHolds.send = hold.promise;
    const dismissed = dismiss("ask:a1");
    await vi.waitFor(() => expect(ask()?.deliveryAttempts).toBe(1));
    host.threadHolds.send = null;
    if (pastRetry) host.setNow(host.now() + (ANSWER_BACKOFF_MS[0] ?? 0) + 1);
    const resend = await resolve("a1");
    expect(resend.stdout + resend.stderr).toContain("another send of it is in flight");
    if (pastRetry) await host.server.check.pass();
    hold.resolve();
    await dismissed;
    expect(wakes()).toEqual([WAKE]);
    expect(ask()?.deliveryAttempts).toBe(1);
  });

  test("a failed wake keeps the Dismiss, and the background check sends it later", async () => {
    const { host, captainId, asks, dismiss, ask, wakes } = await dismissHost();
    host.sendFails.add(captainId);
    expect(await dismiss("ask:a1")).toEqual({ dismissedAt: host.now() });
    expect(ask()).toMatchObject({
      answer: DISMISSED_ANSWER,
      answerDeliveredAt: null,
      deliveryAttempts: 1,
    });
    expect(await asks()).toEqual([]);
    host.sendFails.delete(captainId);
    host.setNow(host.now() + (ANSWER_BACKOFF_MS[0] ?? 0));
    await host.server.check.pass();
    expect(wakes()).toEqual([WAKE]);
  });

  test("the earlier-dismissal lookup searches the dismissed-rows index, never scans asks (finding 12)", async () => {
    const { host } = await dismissHost();
    const db = host.bb.storage.database();
    for (const column of ["text", "head"] as const) {
      for (const task of ["BBPLUGINS-1", null]) {
        const sql = dismissedAskSql(column);
        const params = ["thr_x", "decision", task, "x"];
        expectUsesIndex(host, sql, params, "asks_dismissed");
        const plan = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as { detail: string }[];
        expect(plan.some((row) => /^SCAN asks\b/u.test(row.detail))).toBe(false);
      }
    }
  });
});

describe("Dismiss on a ship ask", () => {
  test("never counts as Ship approval, refuses Ship, and stays dismissed across reruns, verdicts, and close (finding 3)", async () => {
    const { host, captainId, as, resolve, ask, wakes, openAndDismissShip } = await dismissHost();
    const ship = await openAndDismissShip();
    expect(wakes(`${ship.id} dismissed`)).toHaveLength(1);
    expect(isShipApproval(ask(ship.id)?.answer)).toBe(false);
    expect((await resolve(ship.id, "--answer", "Ship")).exitCode).toBe(1);
    expect(ask(ship.id)?.answer).toBe(DISMISSED_ANSWER);

    // A rerun at the same head finds no approved ask, opens a new one, and says why.
    const rerun = await as([...verdictArgs, "--json"]);
    expect(rerun.exitCode).toBe(0);
    expect(rerun.stderr).toContain(`the user dismissed ${ship.id}, the same ask`);
    const reopened = host.server.store
      .asksOf(captainId)
      .filter((item) => item.kind === "ship" && item.answer === null);
    expect(reopened.map((item) => item.id)).not.toContain(ship.id);

    expect((await as(["verdict", "BBPLUGINS-1", "review", "findings"])).exitCode).toBe(0);
    expect((await as(["task", "status", "BBPLUGINS-1", "done"])).exitCode).toBe(0);
    expect(ask(ship.id)).toMatchObject({
      answer: DISMISSED_ANSWER,
      dismissedAt: expect.any(Number),
    });
    expect(isShipApproval(ask(ship.id)?.answer)).toBe(false);
    expect(wakes(`${ship.id} dismissed`)).toHaveLength(1);
  });
});

describe("Dismiss on a crew row", () => {
  test("only hides the row keyed to interaction id: interaction stays pending, new request shows, non-pending refused (round 2, findings 3, 4, 7)", async () => {
    const { host, captainId, rpc, crew, dismiss, noticeDismissed, blockCrew } = await dismissHost();
    const thread = await blockCrew();
    const approval = (id: string, title: string) => approvalInteraction(thread, id, title);
    const dismissBlocked = (id: string) => dismiss(`blocked:${id}`, { threadId: thread });
    expect((await crew())[0]).toMatchObject({ key: "blocked:int_1", threadId: thread });
    await dismissBlocked("int_1");
    expect(await crew()).toEqual([]);
    expect(host.interactions.get(thread)?.[0]).toMatchObject({ id: "int_1", status: "pending" });
    // The fake's interactions API can only list and get: any answer, deny or cancel would throw.
    // No wake for a crew row.
    expect(host.sent.filter((s) => s.threadId === captainId && s.text.includes("int_1"))).toEqual(
      [],
    );
    expect(await rpc("needsYou", { keys: [captainId] })).toEqual({ [captainId]: 1 });

    // The same request, changed: nothing is compared, so it stays hidden.
    host.interactions.set(thread, [approval("int_1", "Run the migration again")]);
    expect(await crew()).toEqual([]);
    host.interactions.set(thread, [
      approval("int_1", "Run the migration"),
      approval("int_2", "Push the branch"),
    ]);
    expect((await crew()).map((item) => item["key"])).toEqual(["blocked:int_2"]);
    // A request no longer pending is refused, writing nothing.
    host.interactions.set(thread, [approval("int_2", "Push the branch")]);
    await expect(dismissBlocked("int_9")).rejects.toThrow("blocked:int_9 is no longer pending");
    expect(noticeDismissed("blocked:int_9")).toBe(false);
    await dismissBlocked("int_2");
    expect(await rpc("crew", { captainId })).toEqual({ items: [] });
  });

  test("refuses non-Captain scope and hides answer-health and captain-health rows only while shown (round 2, findings 5, 6)", async () => {
    const { host, captainId, rpc, asks, crew, dismiss, noticeDismissed, blockCrew } =
      await dismissHost();
    const thread = await blockCrew();
    host.interactions.set(thread, [
      secretInteraction(thread, "pint_own", { fields: [{ name: "KEY" }] }),
    ]);
    await expect(
      rpc("dismiss", { captainId: thread, key: "blocked:pint_own", threadId: thread }),
    ).rejects.toThrow(`${thread} is not a live Captain`);
    expect(noticeDismissed("blocked:pint_own")).toBe(false);

    const answerKey = NOTICE.answerHealth("a1");
    await expect(dismiss(answerKey)).rejects.toThrow(
      `${answerKey} is not on this Captain's banner`,
    );
    expect(noticeDismissed(answerKey)).toBe(false);
    host.sendFails.add(captainId);
    await rpc("resolveAsk", { askId: "a1", answer: "Redis" }).catch(() => undefined);
    for (let send = 0; send < 6; send += 1) {
      host.setNow(host.now() + 60 * 60_000);
      await host.server.check.pass();
    }
    expect((await asks()).map((item) => item["key"])).toEqual([answerKey]);
    await dismiss(answerKey);
    expect(await asks()).toEqual([]);

    host.updateThread(captainId, { status: "error", updatedAt: 7_000 });
    const healthKey = NOTICE.captainHealth(captainId, 7_000);
    expect(await crew()).toMatchObject([{ key: healthKey }, { key: "blocked:pint_own" }]);
    await dismiss(healthKey);
    expect(await crew()).toMatchObject([{ key: "blocked:pint_own" }]);
  });

  test.each(["open", "snoozed"])(
    "hides a secret request a guided ask has bound, the ask %s (finding 4)",
    async (state) => {
      const { host, captainId, as, rpc, dismiss } = await dismissHost();
      const path = writeDrive(
        host,
        captainId,
        "crew/steps.json",
        JSON.stringify({
          steps: [
            { title: "Paste the key", action: { kind: "secret", name: "KEY", env: ".env.local" } },
          ],
        }),
      );
      const opened = await as([
        ...ASK_ON_TASK,
        "Store the deploy key",
        "--kind",
        "access",
        "--steps-file",
        path,
      ]);
      expect(opened.exitCode, opened.stderr).toBe(0);
      host.interactions.set(captainId, [
        secretInteraction(captainId, "pint_key", {
          purpose: "Deploy",
          destination: { kind: "dotenv", path: "/repo/.env.local" },
          fields: [{ name: "KEY", description: null }],
        }),
      ]);
      expect((await as(["ask", "bind", "a2", "--step", "1"])).exitCode).toBe(0);
      if (state === "snoozed") await rpc("defer", { captainId, key: "ask:a2", action: "later" });
      const read = () => rpc<Items & { secretSteps?: { status: string }[] }>("crew", { captainId });
      expect((await read()).items.find((item) => item["key"] === "blocked:pint_key")).toMatchObject(
        { claim: expect.objectContaining({ askId: "a2" }) },
      );
      await dismiss("blocked:pint_key", { threadId: captainId });
      const after = await read();
      expect(after.items.map((item) => item["key"])).not.toContain("blocked:pint_key");
      // The step still finds its bound request.
      expect(after.secretSteps?.map((step) => step.status)).toEqual(["pending"]);
    },
  );
});

describe("Dismiss writes only the calling Captain's rows (finding 10)", () => {
  test("another Captain's ask, crew row or health row is refused and stays shown", async () => {
    const { host, captainId, rpc, crew, show, ask, noticeDismissed, blockCrew } =
      await dismissHost();
    const other = await newCaptain(host, ["--name", "Games", "--repo", "bb-plugins"]);
    expect(other).not.toBe(captainId);
    const thread = await blockCrew("Run it");
    host.updateThread(captainId, { status: "error", updatedAt: 7_000 });
    const healthKey = NOTICE.captainHealth(captainId, 7_000);
    for (const [payload, error] of [
      [{ key: "blocked:int_1", threadId: thread }, "blocked:int_1 is not on this Captain's banner"],
      [{ key: "ask:a1" }, `no ask:a1 on ${other}`],
      [{ key: NOTICE.answerHealth("a1") }, "is not on this Captain's banner"],
      [{ key: healthKey }, "is not on this Captain's banner"],
    ] as const) {
      await expect(rpc("dismiss", { captainId: other, ...payload })).rejects.toThrow(error);
    }
    expect(noticeDismissed("blocked:int_1")).toBe(false);
    expect((await crew()).map((item) => item["key"])).toEqual([healthKey, "blocked:int_1"]);
    expect(ask()?.answer).toBeNull();
    expect((await show("a1", "--json")).exitCode).toBe(0);
  });
});
