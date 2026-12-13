import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test, vi } from "vitest";
import { DISMISSED_ANSWER, isShipApproval } from "../contract/ship.ts";
import { ANSWER_BACKOFF_MS } from "./asks.ts";
import { NOTICE } from "./store.ts";
import { dismissedAskSql } from "./store/asks.ts";
import {
  captainSession,
  deferred,
  newCaptain,
  parseCliJson as json,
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

const HELD_DISMISS_CASES = [
  { name: "a resend while the wake is in flight sends nothing more (finding 2)", pastRetry: false },
  {
    name: "a held send stays claimed past its retry time, so a late success wakes once (round 2, finding 2)",
    pastRetry: true,
  },
] as const;

/** A Captain with one decision ask, a1, on BBPLUGINS-1, and a PR there for a ship ask. */
async function dismissHost() {
  const session = await captainSession({
    tasks: [
      { key: "BBPLUGINS-1", title: "Render PR images" },
      { key: "BBPLUGINS-2", title: "Fix the sidebar" },
    ],
  });
  const { host, captainId, run, as, rpc, dispatch } = session;
  const reposDir = join(host.storageRoot, captainId, "repos");
  mkdirSync(reposDir, { recursive: true });
  writeFileSync(join(reposDir, "BBPLUGINS.md"), "Repo: get-bb/bb-plugins\n");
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
    const ship = host.server.store.asksOf(captainId).find((ask) => ask.kind === "ship")!;
    await dismiss(`ask:${ship.id}`);
    return ship;
  };
  expect((await as(askArgs)).exitCode).toBe(0);
  return { ...session, user: run, asks, crew, dismiss, wakes, blockCrew, openAndDismissShip };
}

describe("Dismiss on an ask", () => {
  test("closes it as dismissed, distinct from an answer, and wakes the Captain once, at once", async () => {
    const { host, user, asks, dismiss, wakes } = await dismissHost();
    const comments = host.tasks.comments.length;
    expect(await dismiss("ask:a1")).toEqual({ dismissedAt: host.now() });
    expect(host.server.store.ask("a1")).toMatchObject({
      answer: DISMISSED_ANSWER,
      answeredBy: "user",
      dismissedAt: host.now(),
      answerDeliveredAt: host.now(),
    });
    expect(await asks()).toEqual([]);
    expect(wakes()).toEqual([WAKE]);
    // Nothing is posted on the task.
    expect(host.tasks.comments.length).toBe(comments);

    const shown = await user(["ask", "show", "a1", "--json"]);
    expect(json(shown.stdout).results[0]).toMatchObject({
      id: "a1",
      state: "dismissed",
      dismissed: true,
      answer: DISMISSED_ANSWER,
      answeredBy: "user",
    });
    expect((await user(["ask", "show", "a1"])).stdout).toContain("a1  dismissed  decision");
  });

  test("an option named Dismissed stays an ordinary answer", async () => {
    const { host, as, user } = await dismissHost();
    await as([...ASK_ON_TASK, "Keep or drop", "--option", "Dismissed", "--option", "Keep"]);
    expect((await user(["ask", "resolve", "a2", "--answer", "Dismissed"])).exitCode).toBe(0);
    expect(host.server.store.ask("a2")).toMatchObject({ answer: "Dismissed", dismissedAt: null });
    expect(json((await user(["ask", "show", "a2", "--json"])).stdout).results[0]).toMatchObject({
      state: "answered",
      dismissed: false,
    });
  });

  test("there is no server-side Undo: once sent, a Dismiss stays, and nothing wakes again (finding 1)", async () => {
    const { host, captainId, rpc, dismiss, wakes } = await dismissHost();
    await dismiss("ask:a1");
    await expect(rpc("undismiss", { captainId, key: "ask:a1" })).rejects.toThrow();
    await expect(dismiss("ask:a1")).rejects.toThrow("a1 is already dismissed");
    host.setNow(host.now() + 60 * 60_000);
    await host.server.check.pass();
    expect(wakes()).toEqual([WAKE]);
  });

  test.each(HELD_DISMISS_CASES)("$name", async ({ pastRetry }) => {
    const { host, user, dismiss, wakes } = await dismissHost();
    const hold = deferred();
    host.threadHolds.send = hold.promise;
    const dismissed = dismiss("ask:a1");
    await vi.waitFor(() => expect(host.server.store.ask("a1")?.deliveryAttempts).toBe(1));
    host.threadHolds.send = null;
    if (pastRetry) host.setNow(host.now() + (ANSWER_BACKOFF_MS[0] ?? 0) + 1);
    const resend = await user(["ask", "resolve", "a1"]);
    expect(resend.stdout + resend.stderr).toContain("another send of it is in flight");
    if (pastRetry) await host.server.check.pass();
    hold.resolve();
    await dismissed;
    expect(wakes()).toEqual([WAKE]);
    expect(host.server.store.ask("a1")?.deliveryAttempts).toBe(1);
  });

  test("a failed wake keeps the Dismiss, and the background check sends it later", async () => {
    const { host, captainId, asks, dismiss, wakes } = await dismissHost();
    host.sendFails.add(captainId);
    expect(await dismiss("ask:a1")).toEqual({ dismissedAt: host.now() });
    expect(host.server.store.ask("a1")).toMatchObject({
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

  test("a dismissed ask takes no answer, and dismissing an answered ask is refused", async () => {
    const { as, user, dismiss } = await dismissHost();
    await dismiss("ask:a1");
    const answered = await user(["ask", "resolve", "a1", "--answer", "Redis"]);
    expect(answered.exitCode).toBe(1);
    expect(answered.stderr).toContain("a1 was dismissed by the user: not now");
    await as([...ASK_ON_TASK, "Second question", "--option", "Yes", "--option", "No"]);
    await user(["ask", "resolve", "a2", "--answer", "Yes"]);
    await expect(dismiss("ask:a2")).rejects.toThrow('already answered "Yes"');
  });

  test("only the user dismisses, from a bb client", async () => {
    const { host, captainId } = await dismissHost();
    const asPlugin = { experimental_caller: { kind: "plugin", pluginId: "other" } };
    await expect(
      host.harness.behavior.callRpc("dismiss", { captainId, key: "ask:a1" }, asPlugin as never),
    ).rejects.toThrow("only the user can dismiss a banner item");
    expect(host.server.store.ask("a1")?.answer).toBeNull();
  });

  test("asking again after a Dismiss opens one new ask and says not now; the dismissed one stays closed (finding 5)", async () => {
    const { host, as, asks, dismiss } = await dismissHost();
    await dismiss("ask:a1");
    const again = await as(askArgs);
    expect(again.exitCode).toBe(0);
    expect(again.stdout + again.stderr).toContain(
      "the user dismissed a1, the same ask, which means not now",
    );
    expect((await asks()).map((item) => item["id"])).toEqual(["a2"]);
    expect(host.server.store.ask("a1")?.answer).toBe(DISMISSED_ANSWER);
  });

  test("the earlier-dismissal lookup searches the dismissed-rows index, never scans asks (finding 12)", async () => {
    const { host } = await dismissHost();
    const db = host.bb.storage.database();
    for (const column of ["text", "head"] as const) {
      for (const task of ["BBPLUGINS-1", null]) {
        const plan = db
          .prepare<unknown[], { detail: string }>(`EXPLAIN QUERY PLAN ${dismissedAskSql(column)}`)
          .all("thr_x", "decision", task, "x")
          .map((row) => row.detail);
        expect(plan.join("\n")).toMatch(/^SEARCH asks USING INDEX asks_dismissed/mu);
        expect(plan.some((detail) => /^SCAN asks\b/u.test(detail))).toBe(false);
      }
    }
  });
});

describe("Dismiss on a ship ask", () => {
  test("never counts as Ship approval, and Ship is refused on it", async () => {
    const { host, captainId, as, user, openAndDismissShip } = await dismissHost();
    const ship = await openAndDismissShip();
    expect(isShipApproval(host.server.store.ask(ship.id)?.answer)).toBe(false);
    expect((await user(["ask", "resolve", ship.id, "--answer", "Ship"])).exitCode).toBe(1);
    expect(host.server.store.ask(ship.id)?.answer).toBe(DISMISSED_ANSWER);
    // A rerun at the same head finds no approved ask, opens a new one, and says why.
    const rerun = await as([...verdictArgs, "--json"]);
    expect(rerun.exitCode).toBe(0);
    expect(rerun.stderr).toContain(`the user dismissed ${ship.id}, the same ask`);
    const reopened = host.server.store
      .asksOf(captainId)
      .filter((ask) => ask.kind === "ship" && ask.answer === null);
    expect(reopened.map((ask) => ask.id)).not.toContain(ship.id);
  });

  test("stays dismissed through a later verdict and the task's close, its wake already sent (finding 3)", async () => {
    const { host, as, wakes, openAndDismissShip } = await dismissHost();
    const ship = await openAndDismissShip();
    expect(wakes(`${ship.id} dismissed`)).toHaveLength(1);
    expect((await as(["verdict", "BBPLUGINS-1", "review", "findings"])).exitCode).toBe(0);
    expect((await as(["task", "status", "BBPLUGINS-1", "done"])).exitCode).toBe(0);
    expect(host.server.store.ask(ship.id)).toMatchObject({
      answer: DISMISSED_ANSWER,
      dismissedAt: expect.any(Number),
    });
    expect(isShipApproval(host.server.store.ask(ship.id)?.answer)).toBe(false);
    expect(wakes(`${ship.id} dismissed`)).toHaveLength(1);
  });
});

describe("Dismiss on a crew row", () => {
  test("only hides the row: the interaction stays pending and untouched", async () => {
    const { host, captainId, rpc, crew, dismiss, blockCrew } = await dismissHost();
    const thread = await blockCrew();
    expect((await crew())[0]).toMatchObject({ key: "blocked:int_1", threadId: thread });
    await dismiss("blocked:int_1", { threadId: thread });
    expect(await crew()).toEqual([]);
    expect(host.interactions.get(thread)?.[0]).toMatchObject({ id: "int_1", status: "pending" });
    // The fake's interactions API can only list and get: any answer, deny or cancel would throw.
    // No wake for a crew row.
    expect(host.sent.filter((s) => s.threadId === captainId && s.text.includes("int_1"))).toEqual(
      [],
    );
    expect(await rpc("needsYou", { keys: [captainId] })).toEqual({ [captainId]: 1 });
  });

  test("is keyed to the interaction id: it stays hidden while pending, and a new request shows (round 2, findings 3, 4, 7)", async () => {
    const { host, captainId, rpc, crew, dismiss, blockCrew } = await dismissHost();
    const thread = await blockCrew();
    const dismissBlocked = (id: string) => dismiss(`blocked:${id}`, { threadId: thread });
    await dismissBlocked("int_1");
    expect(await crew()).toEqual([]);
    // The same request, changed: nothing is compared, so it stays hidden.
    host.interactions.set(thread, [
      approvalInteraction(thread, "int_1", "Run the migration again"),
    ]);
    expect(await crew()).toEqual([]);
    host.interactions.set(thread, [
      approvalInteraction(thread, "int_1", "Run the migration"),
      approvalInteraction(thread, "int_2", "Push the branch"),
    ]);
    expect((await crew()).map((item) => item["key"])).toEqual(["blocked:int_2"]);
    // A request no longer pending is refused, writing nothing.
    host.interactions.set(thread, [approvalInteraction(thread, "int_2", "Push the branch")]);
    await expect(dismissBlocked("int_9")).rejects.toThrow("blocked:int_9 is no longer pending");
    expect(host.server.store.noticeDismissed("blocked:int_9")).toBe(false);
    await dismissBlocked("int_2");
    expect(await rpc("crew", { captainId })).toEqual({ items: [] });
  });

  test("needs a live Captain's banner: another thread's scope is refused, writing nothing (round 2, finding 5)", async () => {
    const { host, rpc, blockCrew } = await dismissHost();
    const thread = await blockCrew();
    host.interactions.set(thread, [
      secretInteraction(thread, "pint_own", { fields: [{ name: "KEY" }] }),
    ]);
    await expect(
      rpc("dismiss", { captainId: thread, key: "blocked:pint_own", threadId: thread }),
    ).rejects.toThrow(`${thread} is not a live Captain`);
    expect(host.server.store.noticeDismissed("blocked:pint_own")).toBe(false);
  });

  test("an answer's health row is dismissed only while it shows (round 2, finding 6)", async () => {
    const { host, captainId, rpc, asks, dismiss } = await dismissHost();
    const key = NOTICE.answerHealth("a1");
    await expect(dismiss(key)).rejects.toThrow(`${key} is not on this Captain's banner`);
    expect(host.server.store.noticeDismissed(key)).toBe(false);
    host.sendFails.add(captainId);
    await rpc("resolveAsk", { askId: "a1", answer: "Redis" }).catch(() => undefined);
    for (let send = 0; send < 6; send += 1) {
      host.setNow(host.now() + 60 * 60_000);
      await host.server.check.pass();
    }
    expect((await asks()).map((item) => item["key"])).toEqual([key]);
    await dismiss(key);
    expect(await asks()).toEqual([]);
  });

  test.each([["open"], ["snoozed"]])(
    "hides a secret request a guided ask has bound, the ask %s (finding 4)",
    async (state) => {
      const { host, captainId, as, rpc, dismiss } = await dismissHost();
      const path = join(host.storageRoot, "steps.json");
      writeFileSync(
        path,
        JSON.stringify({
          steps: [
            { title: "Paste the key", action: { kind: "secret", name: "KEY", env: ".env.local" } },
          ],
        }),
      );
      const opened = await as([
        "ask",
        "Store the deploy key",
        "--kind",
        "access",
        "--task",
        "BBPLUGINS-1",
        "--detail",
        "d",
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
        {
          claim: expect.objectContaining({ askId: "a2" }),
        },
      );
      await dismiss("blocked:pint_key", { threadId: captainId });
      const after = await read();
      expect(after.items.map((item) => item["key"])).not.toContain("blocked:pint_key");
      // The step still finds its bound request.
      expect(after.secretSteps?.map((step) => step.status)).toEqual(["pending"]);
    },
  );

  test("a health row is hidden by its key", async () => {
    const { host, captainId, crew, dismiss } = await dismissHost();
    host.updateThread(captainId, { status: "error", updatedAt: 7_000 });
    const key = NOTICE.captainHealth(captainId, 7_000);
    expect(await crew()).toEqual([expect.objectContaining({ key })]);
    await dismiss(key);
    expect(await crew()).toEqual([]);
  });
});

describe("Dismiss writes only the calling Captain's rows (finding 10)", () => {
  test("another Captain's ask, crew row or health row is refused and stays shown", async () => {
    const { host, captainId, rpc, crew, user, blockCrew } = await dismissHost();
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
    expect(host.server.store.noticeDismissed("blocked:int_1")).toBe(false);
    expect((await crew()).map((item) => item["key"])).toEqual([healthKey, "blocked:int_1"]);
    expect(host.server.store.ask("a1")?.answer).toBeNull();
    expect((await user(["ask", "show", "a1", "--json"])).exitCode).toBe(0);
  });
});
