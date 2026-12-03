import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { DISMISS_WAKE_DELAY_MS } from "../contract/queue.ts";
import { DISMISSED_ANSWER, isShipApproval } from "../contract/ship.ts";
import { NOTICE } from "./store.ts";
import { captainHost, newCaptain } from "../../test/test-host.ts";

type Items = { items: Record<string, unknown>[] };
type Json = { results: Record<string, unknown>[] };
const json = (stdout: string) => JSON.parse(stdout) as Json;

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

/** A Captain with one decision ask, a1, on BBPLUGINS-1, and a PR there for a ship ask. */
async function dismissHost() {
  const host = await captainHost();
  const captainId = await newCaptain(host);
  const task = host.addTask("BBPLUGINS-1", { title: "Render PR images" });
  host.addTask("BBPLUGINS-2", { title: "Fix the sidebar" });
  const reposDir = join(host.storageRoot, captainId, "repos");
  mkdirSync(reposDir, { recursive: true });
  writeFileSync(join(reposDir, "BBPLUGINS.md"), "Repo: get-bb/bb-plugins\n");
  host.tasks.pullRequests.set(task.id, [
    {
      url: "https://github.com/get-bb/bb-plugins/pull/42",
      number: 42,
      title: "Render PR images",
      state: "open",
      threadIds: [],
    },
  ]);
  const as = (argv: string[]) => host.harness.behavior.runCli(argv, { threadId: captainId });
  const user = (argv: string[]) => host.harness.behavior.runCli(argv);
  const rpc = (method: string, input: unknown) => host.harness.behavior.callRpc(method, input);
  const asks = async () => ((await rpc("asks", { captainId })) as Items).items;
  const crew = async () => ((await rpc("crew", { captainId })) as Items).items;
  const notes = async () => ((await rpc("notes", { captainId })) as Items).items;
  const wakes = () => host.sent.filter((sent) => sent.threadId === captainId).map((s) => s.text);
  const opened = await as(askArgs);
  if (opened.exitCode !== 0) throw new Error(opened.stderr);
  return { host, captainId, as, user, rpc, asks, crew, notes, wakes };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("Dismiss on an ask", () => {
  test("closes it as dismissed, distinct from an answer, and leaves the banner at once", async () => {
    const { host, captainId, user, rpc, asks, wakes } = await dismissHost();
    const comments = host.tasks.comments.length;
    expect(await rpc("dismiss", { captainId, key: "ask:a1" })).toEqual({
      dismissedAt: host.now(),
    });
    expect(host.server.store.ask("a1")).toMatchObject({
      answer: DISMISSED_ANSWER,
      answeredBy: "user",
      dismissedAt: host.now(),
      answerDeliveredAt: null,
      nextDeliveryAt: host.now() + DISMISS_WAKE_DELAY_MS,
    });
    expect(await asks()).toEqual([]);
    // Nothing is posted or sent inside the undo window.
    expect(wakes().filter((text) => text.includes("a1"))).toEqual([]);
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

  test("the Captain gets one wake line once the undo window closes", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { host, captainId, rpc, wakes } = await dismissHost();
    await rpc("dismiss", { captainId, key: "ask:a1" });
    await vi.advanceTimersByTimeAsync(DISMISS_WAKE_DELAY_MS - 1);
    expect(wakes().filter((text) => text.includes("a1"))).toEqual([]);
    host.setNow(host.now() + DISMISS_WAKE_DELAY_MS);
    await vi.advanceTimersByTimeAsync(100);
    expect(wakes().filter((text) => text.includes("a1"))).toEqual([
      "[captain] a1 dismissed · BBPLUGINS-1 Pick the cache backend",
    ]);
    // A later check pass finds it delivered and sends nothing more.
    await vi.advanceTimersByTimeAsync(DISMISS_WAKE_DELAY_MS);
    expect(wakes().filter((text) => text.includes("a1"))).toHaveLength(1);
  });

  test("the background check sends a wake a stopped timer left, only after the window", async () => {
    const { host, captainId, rpc, wakes } = await dismissHost();
    host.server.store.dismissAsk("a1", host.now(), host.now() + DISMISS_WAKE_DELAY_MS);
    await host.server.check.pass();
    expect(wakes().filter((text) => text.includes("a1 dismissed"))).toEqual([]);
    host.setNow(host.now() + DISMISS_WAKE_DELAY_MS);
    await host.server.check.pass();
    expect(wakes().filter((text) => text.includes("a1 dismissed"))).toHaveLength(1);
    await expect(rpc("undismiss", { captainId, key: "ask:a1" })).rejects.toThrow(
      "the Captain already heard a1 was dismissed",
    );
  });

  test("Undo restores the ask exactly as it was and the Captain hears nothing", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { host, captainId, rpc, asks, wakes } = await dismissHost();
    await rpc("defer", { captainId, key: "ask:a1", action: "skip" });
    const before = await asks();
    const stored = host.server.store.ask("a1");
    await rpc("dismiss", { captainId, key: "ask:a1" });
    expect(await rpc("undismiss", { captainId, key: "ask:a1" })).toEqual({ restored: true });
    expect(host.server.store.ask("a1")).toEqual(stored);
    expect(await asks()).toEqual(before);
    await vi.advanceTimersByTimeAsync(DISMISS_WAKE_DELAY_MS * 2);
    await host.server.check.pass();
    expect(wakes().filter((text) => text.includes("a1"))).toEqual([]);
    // A second Dismiss starts its own window and wakes once.
    await rpc("dismiss", { captainId, key: "ask:a1" });
    host.setNow(host.now() + DISMISS_WAKE_DELAY_MS);
    await vi.advanceTimersByTimeAsync(DISMISS_WAKE_DELAY_MS + 100);
    expect(wakes().filter((text) => text.includes("a1"))).toEqual([
      "[captain] a1 dismissed · BBPLUGINS-1 Pick the cache backend",
    ]);
  });

  test("Dismiss, Undo, Dismiss again: the first timer sends nothing, the second's window holds", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { host, captainId, rpc, wakes } = await dismissHost();
    const mine = () => wakes().filter((text) => text.includes("a1"));
    await rpc("dismiss", { captainId, key: "ask:a1" });
    await rpc("undismiss", { captainId, key: "ask:a1" });
    await vi.advanceTimersByTimeAsync(5_000);
    host.setNow(host.now() + 5_000);
    await rpc("dismiss", { captainId, key: "ask:a1" });
    // The first Dismiss's timer comes due here, inside the second's undo window.
    await vi.advanceTimersByTimeAsync(DISMISS_WAKE_DELAY_MS - 5_000);
    expect(mine()).toEqual([]);
    host.setNow(host.now() + DISMISS_WAKE_DELAY_MS);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(mine()).toEqual(["[captain] a1 dismissed · BBPLUGINS-1 Pick the cache backend"]);
  });

  test("a resend inside the window is refused, so it cannot beat an Undo", async () => {
    const { captainId, user, rpc, wakes } = await dismissHost();
    await rpc("dismiss", { captainId, key: "ask:a1" });
    const resend = await user(["ask", "resolve", "a1"]);
    expect(resend.exitCode).toBe(1);
    expect(resend.stderr).toContain("a1 was just dismissed");
    expect(wakes().filter((text) => text.includes("a1"))).toEqual([]);
  });

  test("a retyped Dismissed is a resend too, refused inside the window", async () => {
    const { captainId, user, rpc } = await dismissHost();
    await rpc("dismiss", { captainId, key: "ask:a1" });
    const retyped = await user(["ask", "resolve", "a1", "--answer", " Dismissed "]);
    expect(retyped.exitCode).toBe(1);
    expect(retyped.stderr).toContain("a1 was just dismissed");
  });

  test("once a wake send failed, Retry resends at once rather than waiting on the backoff", async () => {
    const { host, captainId, user, rpc, wakes } = await dismissHost();
    await rpc("dismiss", { captainId, key: "ask:a1" });
    host.setNow(host.now() + DISMISS_WAKE_DELAY_MS);
    host.sendFails.add(captainId);
    await host.server.check.pass();
    host.sendFails.delete(captainId);
    expect(host.server.store.ask("a1")?.deliveryAttempts).toBe(1);
    const retried = await user(["ask", "resolve", "a1"]);
    expect(retried.exitCode).toBe(0);
    expect(wakes().filter((text) => text.includes("a1 dismissed"))).toHaveLength(1);
  });

  test("a dismissed ask takes no answer, and dismissing an answered ask is refused", async () => {
    const { captainId, as, user, rpc } = await dismissHost();
    await rpc("dismiss", { captainId, key: "ask:a1" });
    const answered = await user(["ask", "resolve", "a1", "--answer", "Redis"]);
    expect(answered.exitCode).toBe(1);
    expect(answered.stderr).toContain("a1 was dismissed by the user: not now");
    await expect(rpc("dismiss", { captainId, key: "ask:a1" })).rejects.toThrow(
      "a1 is already dismissed",
    );
    await as([...ASK_ON_TASK, "Second question", "--option", "Yes", "--option", "No"]);
    await user(["ask", "resolve", "a2", "--answer", "Yes"]);
    await expect(rpc("dismiss", { captainId, key: "ask:a2" })).rejects.toThrow(
      'already answered "Yes"',
    );
  });

  test("only the user dismisses or undoes, from a bb client", async () => {
    const { host, captainId } = await dismissHost();
    const asPlugin = { experimental_caller: { kind: "plugin", pluginId: "other" } };
    await expect(
      host.harness.behavior.callRpc("dismiss", { captainId, key: "ask:a1" }, asPlugin as never),
    ).rejects.toThrow("only the user can dismiss a banner item");
    expect(host.server.store.ask("a1")?.answer).toBeNull();
  });

  test("asking the same question again after a Dismiss says the user said not now", async () => {
    const { captainId, as, rpc } = await dismissHost();
    await rpc("dismiss", { captainId, key: "ask:a1" });
    const again = await as(askArgs);
    expect(again.exitCode).toBe(0);
    expect(again.stdout + again.stderr).toContain(
      "the user dismissed a1, the same ask, which means not now",
    );
  });
});

describe("Dismiss on a ship ask", () => {
  test("never counts as Ship approval, and Ship is refused on it", async () => {
    const { host, captainId, as, user, rpc } = await dismissHost();
    expect((await as(verdictArgs)).exitCode).toBe(0);
    const ship = host.server.store.asksOf(captainId).find((ask) => ask.kind === "ship");
    if (ship === undefined) throw new Error("no ship ask");
    await rpc("dismiss", { captainId, key: `ask:${ship.id}` });
    const stored = host.server.store.ask(ship.id);
    expect(isShipApproval(stored?.answer)).toBe(false);
    const shipped = await user(["ask", "resolve", ship.id, "--answer", "Ship"]);
    expect(shipped.exitCode).toBe(1);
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

  test("a verdict inside the undo window supersedes it, so Undo cannot bring back a stale head", async () => {
    const { host, captainId, as, rpc, wakes } = await dismissHost();
    await as(verdictArgs);
    const ship = host.server.store.asksOf(captainId).find((ask) => ask.kind === "ship");
    if (ship === undefined) throw new Error("no ship ask");
    await rpc("dismiss", { captainId, key: `ask:${ship.id}` });
    expect((await as(["verdict", "BBPLUGINS-1", "review", "findings"])).exitCode).toBe(0);
    expect(host.server.store.ask(ship.id)).toMatchObject({
      answer: "Superseded",
      dismissedAt: null,
    });
    await expect(rpc("undismiss", { captainId, key: `ask:${ship.id}` })).rejects.toThrow(
      `${ship.id} is not dismissed`,
    );
    host.setNow(host.now() + DISMISS_WAKE_DELAY_MS);
    await host.server.check.pass();
    expect(wakes().filter((text) => text.includes(`${ship.id} dismissed`))).toEqual([]);
  });
});

describe("Dismiss on a crew row", () => {
  async function blockedHost() {
    const env = await dismissHost();
    const dispatch = await env.as(["dispatch", "BBPLUGINS-2", "--role", "Implement", "--json"]);
    const thread = String(json(dispatch.stdout).results[0]?.["thread"]);
    env.host.updateThread(thread, { status: "idle", hasPendingInteraction: true });
    const interaction = (id: string, title: string) => ({
      id,
      threadId: thread,
      status: "pending" as const,
      createdAt: 1_000,
      payload: { kind: "approval", title, subject: { kind: "command_execution" }, data: null },
    });
    env.host.interactions.set(thread, [interaction("int_1", "Run the migration")]);
    return { ...env, thread, interaction };
  }

  test("only hides the row: the interaction stays pending and untouched", async () => {
    const { host, captainId, rpc, crew, thread } = await blockedHost();
    const [row] = await crew();
    expect(row).toMatchObject({ key: "blocked:int_1", rev: expect.any(String) });
    await rpc("dismiss", { captainId, key: "blocked:int_1", rev: row?.["rev"] });
    expect(await crew()).toEqual([]);
    expect(host.interactions.get(thread)?.[0]).toMatchObject({ id: "int_1", status: "pending" });
    // The fake's interactions API can only list and get: any answer, deny or cancel would throw.
    // No wake for a crew row.
    expect(
      host.sent.filter((sent) => sent.threadId === captainId && sent.text.includes("int_1")),
    ).toEqual([]);
    expect(await rpc("needsYou", { keys: [captainId] })).toEqual({ [captainId]: 1 });
  });

  test("stays hidden until the interaction changes, and a new interaction shows", async () => {
    const { host, captainId, rpc, crew, thread, interaction } = await blockedHost();
    const [row] = await crew();
    await rpc("dismiss", { captainId, key: "blocked:int_1", rev: row?.["rev"] });
    expect(await crew()).toEqual([]);
    host.interactions.set(thread, [interaction("int_1", "Run the migration again")]);
    expect(await crew()).toEqual([expect.objectContaining({ key: "blocked:int_1" })]);
    host.interactions.set(thread, [
      interaction("int_1", "Run the migration"),
      interaction("int_2", "Push the branch"),
    ]);
    expect((await crew()).map((item) => item["key"])).toEqual(["blocked:int_2"]);
  });

  test("Undo shows the row again", async () => {
    const { captainId, rpc, crew } = await blockedHost();
    const before = await crew();
    await rpc("dismiss", { captainId, key: "blocked:int_1", rev: before[0]?.["rev"] });
    expect(await rpc("undismiss", { captainId, key: "blocked:int_1" })).toEqual({
      restored: true,
    });
    expect(await crew()).toEqual(before);
  });

  test("a health row is hidden by its key", async () => {
    const { host, captainId, rpc, crew } = await dismissHost();
    host.updateThread(captainId, { status: "error", updatedAt: 7_000 });
    const key = NOTICE.captainHealth(captainId, 7_000);
    expect(await crew()).toEqual([expect.objectContaining({ key })]);
    await rpc("dismiss", { captainId, key });
    expect(await crew()).toEqual([]);
    await rpc("undismiss", { captainId, key });
    expect(await crew()).toEqual([expect.objectContaining({ key })]);
  });
});

describe("Undo on a note", () => {
  test("restores a note the user dismissed inside the window, not after it", async () => {
    const { host, captainId, as, rpc, notes } = await dismissHost();
    await as(["post", "The share button shipped", "--kind", "result", "--detail", "Done."]);
    await as(["post", "Hosting is ready", "--kind", "result", "--detail", "Done."]);
    const before = await notes();
    await rpc("dismissNote", { captainId, noteId: "n1" });
    await rpc("dismissNote", { captainId, noteId: "n2" });
    expect(await rpc("undismiss", { captainId, key: "note:n1" })).toEqual({ restored: true });
    expect((await notes()).map((note) => note["id"])).toEqual(["n1"]);
    expect((await notes())[0]).toEqual(before[0]);
    host.setNow(host.now() + DISMISS_WAKE_DELAY_MS + 1);
    await expect(rpc("undismiss", { captainId, key: "note:n2" })).rejects.toThrow(
      "n2 can no longer be undone",
    );
  });
});
