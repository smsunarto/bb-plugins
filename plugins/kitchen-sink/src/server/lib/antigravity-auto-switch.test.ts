import { expect, test } from "vite-plus/test";
import { setTimeout as sleep } from "node:timers/promises";
import { AGY_SERVICE, createAntigravityAccounts, signInInfo } from "./antigravity-accounts.ts";
import { createAntigravityAutoSwitch } from "./antigravity-auto-switch.ts";
import { loadSwitchState, type SwitchState } from "./antigravity-switch-state.ts";
import type { ModelGroup, UsageReading } from "./antigravity-usage.ts";

/** A made-up account. */
const address = (name: string) => [name, "example.invalid"].join("@");
const A = address("first");
const B = address("second");
const C = address("third");
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const START = Date.parse("2026-12-29T12:00:00Z");
const NOTICE =
  "\n⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 2h0m0s.\n";

const signIn = (email: string) =>
  JSON.stringify({ token: { refresh_token: `rt-${email}` }, id_token_email: email });

/** What agy finds for an account: quota left per group, or a sign-in that no longer works. */
type Google =
  | Partial<Record<ModelGroup, { left: number; back: number } | "missing">>
  | "refused"
  | "offline";

/**
 * One machine: a keyring, agy, saved sign-ins, bb's storage and threads, and a
 * clock. `restart` keeps all of it and starts the plugin afresh.
 */
function machine(emails: string[] = [A, B], options: { admitMs?: number } = {}) {
  const keyring = new Map<string, string>([["antigravity-unified", signIn(emails[0]!)]]);
  const files = new Map(emails.map((email) => [email, signIn(email)]));
  /** JSON text, as bb stores it. */
  const kv = new Map<string, string>([
    ["antigravity-accounts", JSON.stringify({ accounts: emails, selected: emails[0] })],
  ]);
  const world = {
    now: START,
    cloud: false,
    google: new Map<string, Google>(),
    /** Threads with a turn running, and each thread's model group. */
    running: new Set<string>(),
    models: new Map<string, ModelGroup>(),
    requests: new Map<string, string>(),
    resumed: [] as string[],
    /** Every account agy was read for, and every one written to the keyring. */
    reads: [] as string[],
    writes: [] as string[],
    /** Looks at the keyring, and questions to bb about Google Cloud: each starts a process. */
    lookups: 0,
    asked: 0,
    warnings: [] as string[],
    agyNow: 0,
    agyMost: 0,
    /** Runs while agy answers. */
    duringRead: async () => {},
    /** Run while bb answers. */
    duringCloud: async () => {},
    duringRunning: async () => {},
    duringLatest: async () => {},
    duringIsRunning: async () => {},
    /** Runs before the keyring takes a write; throw to lose power there. */
    beforeWrite: () => {},
    afterWrite: () => {},
  };
  const signedIn = () => signInInfo(keyring.get("antigravity-unified") ?? "")?.email ?? null;

  async function readUsage(): Promise<UsageReading> {
    const account = signedIn()!;
    world.reads.push(account);
    world.agyNow++;
    world.agyMost = Math.max(world.agyMost, world.agyNow);
    await world.duringRead();
    world.agyNow--;
    const google = world.google.get(account) ?? {};
    if (google === "refused") return { status: "signed-out" };
    if (google === "offline") return { status: "unknown" };
    const spentUntil = (name: ModelGroup) => {
      const quota = google[name];
      if (quota === "missing") return {};
      const spent = quota !== undefined && quota.back > world.now && quota.left <= 0.01;
      return { [name]: spent ? quota.back : null };
    };
    return { status: "ok", spentUntil: { ...spentUntil("gemini"), ...spentUntil("claude-gpt") } };
  }

  function start() {
    const store = {
      get: async <T>(key: string) => (kv.has(key) ? (JSON.parse(kv.get(key)!) as T) : undefined),
      set: async (key: string, value: unknown) => {
        kv.set(key, JSON.stringify(value));
      },
    };
    const cloud = async () => {
      world.asked++;
      await world.duringCloud();
      return world.cloud;
    };
    const accounts = createAntigravityAccounts({
      keyring: {
        read: async (service, name) => {
          world.lookups++;
          return (service === AGY_SERVICE ? keyring.get(name) : null) ?? null;
        },
        write: async (_service, name, _label, value) => {
          world.beforeWrite();
          keyring.set(name, value);
          world.writes.push(signInInfo(value)!.email);
          world.afterWrite();
        },
      },
      saved: {
        read: async (email) => files.get(email) ?? null,
        write: async (email, value) => {
          files.set(email, value);
        },
        remove: async (email) => {
          files.delete(email);
        },
      },
      kv: store,
      cloud,
    });
    const auto = createAntigravityAutoSwitch({
      accounts,
      kv: store,
      readUsage,
      cloud,
      threads: {
        running: async () => {
          const running = [...world.running];
          await world.duringRunning();
          return running;
        },
        isRunning: async (id) => {
          const running = world.running.has(id);
          await world.duringIsRunning();
          return running;
        },
        latest: async (id) => {
          await world.duringLatest();
          return {
            group: world.models.get(id) ?? "gemini",
            requestId: world.requests.get(id) ?? null,
          };
        },
        resume: async (id) => {
          world.resumed.push(id);
        },
      },
      now: () => world.now,
      ...options,
      warn: (message) => world.warnings.push(message),
    });
    return { accounts, auto, store };
  }

  let requests = 0;
  const m = {
    world,
    keyring,
    files,
    kv,
    signedIn,
    ...start(),
    restart: () => Object.assign(m, start()),
    /** Until when the state says each account is out. */
    outs: async () => (await loadSwitchState(m.store)).out,
    out(email: string, back: number, group: ModelGroup = "gemini", left = 0) {
      const google = world.google.get(email);
      world.google.set(email, {
        ...(typeof google === "object" ? google : {}),
        [group]: { left, back },
      });
    },
    /** A turn starts, in bb's own order: its model, its environment, then the message on record. */
    async turn(id: string, group: ModelGroup = "gemini") {
      const account = await m.auto.accountFor(id, group);
      world.models.set(id, group);
      world.requests.set(id, `request-${++requests}`);
      world.running.add(id);
      await m.auto.started(id);
      return account;
    },
    async end(id: string, text: string | null = "Done.", options = {}) {
      world.running.delete(id);
      await m.auto.ended(id, { text, failed: false, resume: true, ...options });
    },
    async minute(count = 1) {
      for (let i = 0; i < count; i++) {
        world.now += MINUTE;
        await m.auto.tick();
      }
    },
    view: async () => (await m.auto.view()).auto,
  };
  return m;
}

/** Nothing here may turn Google Cloud on or off, or lose a sign-in, whatever the test did. */
function expectIntact(m: ReturnType<typeof machine>, emails = [A, B]) {
  expect(emails.map((email) => m.files.get(email))).toEqual(emails.map(signIn));
  expect(m.world.agyMost).toBeLessThanOrEqual(1);
}

/** Holds the first call to `hook` until released, and tells when it was reached. */
function hold(
  world: ReturnType<typeof machine>["world"],
  hook: "duringRead" | "duringCloud" | "duringRunning" | "duringLatest" | "duringIsRunning",
) {
  let release = () => {};
  const reached = new Promise<void>((resolve) => {
    world[hook] = () => {
      world[hook] = async () => {};
      resolve();
      return new Promise<void>((done) => (release = done));
    };
  });
  return { reached, release: () => release() };
}

test("the first account running out makes the second one active within a minute", async () => {
  const m = machine();
  expect(await m.turn("t1")).toBe(A);
  m.out(A, START + 2 * HOUR);
  await m.minute();
  expect(m.signedIn()).toBe(B);
  const view = await m.view();
  expect(view.lastSwitch).toEqual({ at: START + MINUTE, reason: "ran-out" });
  expect(view.accounts.get(A)).toEqual({ outUntil: START + 2 * HOUR, signInFailed: false });
  // The turn that was running keeps its account; the next one gets the new one.
  expect(await m.auto.accountFor("t1", "gemini")).toBe(A);
  expect(await m.turn("t2")).toBe(B);
  expectIntact(m);
});

test("a turn that stops on agy's notice goes on once, at once, with the next account", async () => {
  const m = machine();
  await m.turn("t1");
  await m.end("t1", `Half of the work is done.\n${NOTICE}`);
  expect(m.signedIn()).toBe(B);
  expect((await m.view()).accounts.get(A)?.outUntil).toBe(START + 2 * HOUR);
  expect(m.world.resumed).toEqual(["t1"]);
  // Nothing waited for a reading.
  expect(m.world.reads).toEqual([]);

  // bb repeating the event changes nothing, nor does a restart.
  await m.end("t1", NOTICE);
  m.restart();
  await m.end("t1", NOTICE);
  expect(m.world.resumed).toEqual(["t1"]);
  expect((await m.view()).accounts.get(B)?.outUntil).toBeNull();
  expectIntact(m);
});

test("the notice only counts at the end of a turn", async () => {
  const m = machine();
  await m.turn("t1");
  await m.end("t1", `agy says "${NOTICE.trim()}" when it is out.\nThat is all.`);
  expect(m.signedIn()).toBe(A);
  expect(m.world.resumed).toEqual([]);
});

test("a thread whose plugin handles the notice itself is left to it", async () => {
  const m = machine();
  await m.turn("t1");
  await m.end("t1", NOTICE, { resume: false });
  expect(m.signedIn()).toBe(B);
  expect(m.world.resumed).toEqual([]);
});

test("the first account comes back when its limit resets, and a running turn is left alone", async () => {
  const m = machine();
  await m.turn("t1");
  m.out(A, START + HOUR);
  await m.minute();
  expect(await m.turn("t2")).toBe(B);
  await m.minute(58);
  expect(m.signedIn()).toBe(B);
  await m.minute();
  expect(m.signedIn()).toBe(A);
  expect((await m.view()).lastSwitch).toEqual({ at: START + HOUR, reason: "reset" });
  // A message into the running turn keeps its account, so bb doesn't restart it.
  expect(await m.auto.accountFor("t2", "gemini")).toBe(B);
  expect(await m.turn("t3")).toBe(A);
  expectIntact(m);
});

test("a reset while nobody uses Antigravity counts from the next turn, or when the menu opens", async () => {
  for (const next of ["turn", "menu"] as const) {
    const m = machine();
    await m.turn("t1");
    m.out(A, START + HOUR);
    await m.minute();
    await m.end("t1");
    await m.minute(90);
    expect(m.signedIn()).toBe(B);
    m.world.reads.length = 0;
    if (next === "turn") expect(await m.turn("t2")).toBe(A);
    else expect((await m.auto.view()).active).toBe(A);
    expect(m.signedIn()).toBe(A);
    expect(m.world.reads).toEqual([]);
  }
});

test("an account that is still out after its reset time costs one stopped turn, not a loop", async () => {
  const m = machine();
  await m.turn("t1");
  m.out(A, START + HOUR);
  await m.minute();
  await m.end("t1");
  m.out(A, START + 5 * HOUR);
  m.world.now = START + HOUR;
  expect(await m.turn("t2")).toBe(A);
  await m.end("t2", "\n⚠ Individual quota reached. Resets in 4h0m0s.");
  expect(m.signedIn()).toBe(B);
  expect(m.world.resumed).toEqual(["t2"]);
  expect((await m.view()).accounts.get(A)?.outUntil).toBe(START + 5 * HOUR);
});

test("with every account out it stays put and says when the first is back", async () => {
  const m = machine();
  await m.turn("t1");
  m.out(A, START + 3 * HOUR);
  m.out(B, START + 2 * HOUR);
  await m.minute(2);
  expect(m.world.writes).toEqual([B]);
  await m.end("t1", NOTICE);
  expect(m.world.resumed).toEqual([]);
  expect((await m.view()).allOutUntil).toBe(START + 2 * HOUR);
  await m.turn("t2");
  await m.minute(30);
  expect(m.world.writes).toEqual([B]);
  // B is back first, whatever its place in the order. A follows when it is back.
  await m.minute(88);
  expect(m.signedIn()).toBe(B);
  expect((await m.view()).allOutUntil).toBeNull();
  await m.minute(60);
  expect(m.world.writes).toEqual([B, A]);
  expectIntact(m);
});

test("while Google Cloud is billed, nothing is read, switched, sent or recorded", async () => {
  const m = machine();
  m.world.cloud = true;
  await m.turn("t1");
  m.out(A, START + HOUR);
  await m.minute(3);
  await m.end("t1", NOTICE);
  await m.auto.setEnabled(true);
  await m.auto.reorder([B, A]);
  await m.view();
  expect([m.world.reads, m.world.writes, m.world.resumed]).toEqual([[], [], []]);
  expect(await m.outs()).toEqual({});
  // Turned off again, what stopped meanwhile is not sent on.
  m.world.cloud = false;
  await m.minute(3);
  expect(m.world.resumed).toEqual([]);

  // Turned on while agy was answering: the reading is dropped.
  const late = machine();
  await late.turn("t1");
  late.out(A, START + HOUR);
  late.world.duringRead = async () => {
    late.world.cloud = true;
  };
  await late.minute();
  expect([late.world.reads, late.world.writes]).toEqual([[A], []]);

  // An account resetting changes nothing either.
  const reset = machine();
  await reset.turn("t1");
  reset.out(A, START + HOUR);
  await reset.minute();
  reset.world.cloud = true;
  await reset.minute(90);
  expect(await reset.turn("t2")).toBe(B);
  expect(reset.world.writes).toEqual([B]);
});

test("Google Cloud is asked right before every automatic keyring change", async () => {
  // Turned on between the last question and the write.
  const changes: Record<string, (m: ReturnType<typeof machine>) => Promise<unknown>> = {
    turn: (m) => m.turn("t2"),
    notice: (m) => m.end("t1", NOTICE),
    check: (m) => m.auto.tick(),
    order: (m) => m.auto.reorder([B, A]).then(() => m.auto.view()),
    "stale session": (m) => {
      m.keyring.set("antigravity-unified", signIn(B));
      return m.auto.view();
    },
  };
  for (const change of Object.values(changes)) {
    for (const cloud of [true, false]) {
      const m = machine();
      await m.turn("t1");
      m.out(A, START + HOUR);
      m.kv.set(
        "antigravity-auto-switch",
        JSON.stringify({
          enabled: true,
          out: change === changes["turn"] ? { [A]: { gemini: START + HOUR } } : {},
          turns: { t1: A },
        }),
      );
      const signedIn = m.signedIn();
      m.world.beforeWrite = () => {
        expect(m.world.cloud).toBe(false);
        expect(m.world.asked).toBeGreaterThan(0);
        m.world.asked = 0;
      };
      m.world.asked = 0;
      m.world.cloud = cloud;
      await change(m);
      if (cloud) expect(m.world.writes).toEqual([]);
      else expect(m.world.writes.length).toBe(1);
      if (cloud && change !== changes["stale session"]) expect(m.signedIn()).toBe(signedIn);
    }
  }
});

test("an account picked by hand holds until it runs out, then the order applies", async () => {
  const m = machine([A, B, C]);
  await m.auto.pick(C);
  await m.turn("t1");
  await m.minute(120);
  expect(m.signedIn()).toBe(C);
  expect((await m.view()).lastSwitch).toBeNull();
  // It holds through a restart and another group running out.
  m.restart();
  m.out(C, m.world.now + HOUR, "claude-gpt");
  await m.minute(5);
  expect(m.signedIn()).toBe(C);
  m.out(C, m.world.now + HOUR);
  await m.minute();
  expect(m.signedIn()).toBe(A);
  // The pick is used up: it doesn't come back when C does.
  await m.minute(90);
  expect(m.signedIn()).toBe(A);
  expectIntact(m, [A, B, C]);
});

test("a pick that runs out while every account is out is used up too", async () => {
  const m = machine();
  await m.auto.pick(B);
  await m.turn("t1");
  m.out(A, START + 3 * HOUR);
  m.out(B, START + 2 * HOUR);
  await m.minute(2);
  await m.minute(130);
  // B was back first, then A, which comes first in the order.
  expect(m.signedIn()).toBe(B);
  await m.minute(60);
  expect(m.signedIn()).toBe(A);
});

test("picking an account that is out tries it again", async () => {
  const m = machine();
  await m.turn("t1");
  await m.end("t1", NOTICE);
  await m.auto.pick(A);
  expect((await m.auto.view()).active).toBe(A);
  expect(await m.turn("t1")).toBe(A);
  await m.end("t1", NOTICE);
  expect(m.signedIn()).toBe(B);
});

test("a reading that was under way when the user picked another account is dropped", async () => {
  const m = machine();
  await m.turn("t1");
  m.out(A, START + HOUR);
  m.world.duringRead = async () => {
    // There and back: the same account is signed in again when agy answers.
    await m.auto.pick(B);
    await m.auto.pick(A);
  };
  await m.minute();
  expect(m.signedIn()).toBe(A);
  expect(await m.outs()).toEqual({});
});

test("quota that can't be read changes nothing: offline, timed out, or half an answer", async () => {
  for (const answer of ["offline", { gemini: "missing", "claude-gpt": "missing" }] as const) {
    const m = machine();
    await m.turn("t1");
    m.world.google.set(A, answer);
    await m.minute(30);
    expect(m.signedIn()).toBe(A);
    expect(m.world.writes).toEqual([]);
    expect((await m.view()).accounts.get(A)).toEqual({ outUntil: null, signInFailed: false });
  }
});

test("an account whose sign-in agy refuses is skipped, said so, and kept", async () => {
  const m = machine([A, B, C]);
  await m.turn("t1");
  m.world.google.set(B, "refused");
  await m.end("t1", NOTICE);
  await m.turn("t1");
  await m.minute();
  expect(m.signedIn()).toBe(C);
  const view = await m.view();
  expect(view.lastSwitch?.reason).toBe("sign-in");
  expect(view.accounts.get(B)).toEqual({ outUntil: null, signInFailed: true });
  await m.minute(30);
  expect(m.world.writes).toEqual([B, C]);
  expectIntact(m, [A, B, C]);

  // With no other account left it stays, and says when the first one is back.
  const two = machine();
  await two.turn("t1");
  two.out(A, START + HOUR);
  two.world.google.set(B, "refused");
  await two.minute(5);
  expect(two.world.writes).toEqual([B]);
  expect((await two.view()).allOutUntil).toBe(START + HOUR);
  await two.minute(60);
  expect(two.signedIn()).toBe(A);
  // Picking it by hand, such as after signing in again, tries it again.
  two.world.google.set(B, {});
  await two.auto.pick(B);
  await two.minute();
  expect(two.signedIn()).toBe(B);
  expect((await two.view()).accounts.get(B)?.signInFailed).toBe(false);
  expectIntact(two);
});

test("an account whose saved sign-in is damaged is skipped, said so, and named in no log", async () => {
  const m = machine([A, B, C]);
  m.files.set(B, "{ damaged");
  await m.turn("t1");
  await m.end("t1", NOTICE);
  expect(m.signedIn()).toBe(C);
  expect(m.world.resumed).toEqual(["t1"]);
  expect((await m.view()).accounts.get(B)?.signInFailed).toBe(true);
  expect(m.files.get(B)).toBe("{ damaged");
  await expect(m.auto.pick(B)).rejects.toThrow("missing or damaged");
  expect(m.signedIn()).toBe(C);
  expect(m.world.warnings.join()).not.toContain("@");
});

test("agy leaving its item without a refresh token doesn't cost the saved sign-in", async () => {
  const m = machine();
  m.keyring.set("antigravity-unified", JSON.stringify({ token: {}, id_token_email: A }));
  await m.auto.tick();
  await m.auto.pick(B);
  expectIntact(m);
});

test("a restart on the second account keeps it, the order and the run-outs", async () => {
  const m = machine([B, A]);
  await m.auto.reorder([A, B]);
  await m.turn("t1");
  m.out(A, START + HOUR);
  await m.minute();
  m.restart();
  await m.minute(5);
  expect(m.signedIn()).toBe(B);
  const { accounts, auto } = await m.auto.view();
  expect(accounts.map((account) => account.email)).toEqual([A, B]);
  expect(auto.lastSwitch).toEqual({ at: START + MINUTE, reason: "ran-out" });
  // The running turn is still known to be A's.
  expect(await m.auto.accountFor("t1", "gemini")).toBe(A);
  await m.minute(60);
  expect(m.signedIn()).toBe(A);
});

test("a restart in the middle of a switch ends in the same place", async () => {
  for (const moment of ["beforeWrite", "afterWrite"] as const) {
    const m = machine();
    await m.turn("t1");
    m.out(A, START + HOUR);
    let crashed: { kv: Map<string, string>; keyring: Map<string, string> } | null = null;
    m.world[moment] = () => {
      crashed ??= { kv: new Map(m.kv), keyring: new Map(m.keyring) };
    };
    await m.minute();
    // Everything after that write is undone, as if the power had gone.
    for (const [key, value] of crashed!.kv) m.kv.set(key, value);
    for (const [key, value] of crashed!.keyring) m.keyring.set(key, value);
    m.restart();
    await m.minute();
    expect(m.signedIn()).toBe(B);
    const view = await m.view();
    expect(view.accounts.get(A)?.outUntil).toBe(START + HOUR);
    expect(view.lastSwitch?.reason).toBe("ran-out");
    expectIntact(m);
  }
});

test("after a restart, a turn's notice still counts for the account it started on", async () => {
  const m = machine();
  await m.turn("t1");
  m.out(A, START + 2 * HOUR);
  await m.minute();
  m.restart();
  await m.end("t1", NOTICE);
  expect(m.signedIn()).toBe(B);
  expect((await m.view()).accounts.get(B)?.outUntil).toBeNull();
  expect(m.world.resumed).toEqual(["t1"]);

  // A turn from before this was installed: its account is unknown, so it is held against none.
  const old = machine();
  old.world.running.add("t1");
  await old.minute();
  await old.end("t1", NOTICE);
  expect(old.signedIn()).toBe(A);
  expect(await old.outs()).toEqual({});
  expect(old.world.resumed).toEqual([]);
});

test("a switch the keyring refuses changes nothing and is tried again", async () => {
  const m = machine();
  await m.turn("t1");
  m.out(A, START + HOUR);
  m.world.beforeWrite = () => {
    throw new Error("The keyring didn't keep the saved sign-in");
  };
  await m.minute();
  expect(m.signedIn()).toBe(A);
  // The menu still opens.
  expect((await m.view()).lastSwitch).toBeNull();
  expect(m.world.warnings[0]).toContain("keyring");
  m.world.beforeWrite = () => {};
  await m.minute();
  expect(m.signedIn()).toBe(B);
});

test("a spent group counts only for threads that use it", async () => {
  const m = machine();
  await m.turn("t1", "claude-gpt");
  m.out(A, START + HOUR, "gemini");
  await m.minute(3);
  expect(m.signedIn()).toBe(A);
  // A thread on the spent group moves to an account that suits both, and stays there.
  expect(await m.turn("t2", "gemini")).toBe(B);
  expect(await m.turn("t3", "claude-gpt")).toBe(B);
  await m.minute(5);
  expect(m.world.writes).toEqual([B]);
  // With no account for both, a turn gets one that has its own group, and checks stay put.
  m.out(B, START + HOUR, "claude-gpt");
  await m.minute();
  expect(m.signedIn()).toBe(B);
  expect(await m.turn("t4", "claude-gpt")).toBe(A);
  await m.minute(5);
  expect(m.signedIn()).toBe(A);
});

test("a turn that changes to a spent group starts on an account that has it", async () => {
  const m = machine();
  await m.turn("t1", "claude-gpt");
  m.out(A, START + HOUR, "claude-gpt");
  await m.minute();
  await m.end("t1");
  expect(await m.turn("t2", "gemini")).toBe(A);
  await m.end("t2");
  // The thread's record still says Gemini when bb asks.
  expect(await m.turn("t2", "claude-gpt")).toBe(B);
});

test("changing the order uses its first account, unless one was picked by hand", async () => {
  const m = machine();
  await m.auto.reorder([B, A]);
  expect((await m.view()).lastSwitch?.reason).toBe("order");
  expect(m.signedIn()).toBe(B);
  await expect(m.auto.reorder([B])).rejects.toThrow("every saved account once");
  await expect(m.auto.reorder([B, B])).rejects.toThrow("every saved account once");
  await m.auto.pick(B);
  await m.auto.reorder([A, B]);
  await m.view();
  expect(m.signedIn()).toBe(B);
});

test("signing in outside bb counts as a pick, also after a restart; a removed account is forgotten", async () => {
  const m = machine();
  m.keyring.set("antigravity-unified", signIn(C));
  await m.accounts.reconcile();
  m.restart();
  await m.turn("t1");
  await m.minute(3);
  expect(m.signedIn()).toBe(C);
  await m.auto.pick(A);
  m.out(A, m.world.now + HOUR);
  await m.minute();
  expect(m.signedIn()).toBe(B);
  await m.auto.remove(A);
  await m.minute(90);
  expect(m.signedIn()).toBe(B);
  expect([...(await m.view()).accounts.keys()]).toEqual([B, C]);
});

test("adding an account picks it and clears what stood against it", async () => {
  const m = machine();
  m.world.google.set(B, "refused");
  await m.auto.pick(B);
  await m.turn("t1");
  await m.minute();
  expect(m.signedIn()).toBe(A);
  m.world.google.set(B, {});
  await m.auto.signIn(async () => void m.keyring.set("antigravity-unified", signIn(B)));
  await m.minute(3);
  expect(m.signedIn()).toBe(B);
  expect((await m.view()).accounts.get(B)?.signInFailed).toBe(false);
});

test("the minute check starts no process without a use for it, but a keyring look every 10 minutes", async () => {
  const idle = machine();
  const off = machine();
  await off.auto.setEnabled(false);
  await off.turn("t1");
  off.out(A, START + HOUR);
  const one = machine([A]);
  await one.turn("t1");
  for (const m of [idle, off, one]) {
    await m.minute();
    m.world.lookups = m.world.asked = 0;
    await m.minute(30);
    expect([m.world.reads, m.world.asked, m.world.lookups]).toEqual([[], 0, 3]);
  }
  await off.end("t1", NOTICE);
  expect(off.signedIn()).toBe(A);
  expect(off.world.resumed).toEqual([]);
  // What stopped while switching was off is not sent on later.
  await off.auto.setEnabled(true);
  await off.minute(3);
  expect(off.world.resumed).toEqual([]);
});

test("a turn starts with one look at the keyring, and asks about Google Cloud only to switch", async () => {
  const m = machine();
  m.world.lookups = m.world.asked = 0;
  await m.turn("t1");
  expect([m.world.lookups, m.world.asked]).toEqual([1, 0]);
  // With one account there is nothing to look for.
  const one = machine([A]);
  expect(await one.turn("t1")).toBe(A);
  expect(one.world.lookups).toBe(0);
});

test("checks never overlap, and a reading still running at the end is ignored", async () => {
  const m = machine();
  await m.turn("t1");
  m.out(A, START + HOUR);
  const read = hold(m.world, "duringRead");
  const checks = Promise.all([m.auto.tick(), m.auto.tick()]);
  await read.reached;
  m.auto.dispose();
  read.release();
  await checks;
  expect(m.world.reads).toEqual([A]);
  expect(m.world.writes).toEqual([]);
});

test("a keyring that hangs leaves the turn's account unknown instead of holding bb up", async () => {
  const m = machine([A, B], { admitMs: 5 });
  await m.auto.reorder([B, A]);
  m.world.duringCloud = () => new Promise((resolve) => setTimeout(resolve, 30));
  expect(await m.turn("t1")).toBeNull();
  await new Promise((resolve) => setTimeout(resolve, 40));
  await m.end("t1", NOTICE);
  expect(await m.outs()).toEqual({});
});

// What the first review reproduced in the version that tried accounts out.

test("F1: a sign-in refused at an account's reset is marked, and the other account goes on", async () => {
  const m = machine();
  await m.turn("t1");
  m.out(A, START + HOUR);
  m.world.google.set(B, "offline");
  await m.minute();
  expect(m.signedIn()).toBe(B);
  m.world.now = START + HOUR;
  m.world.google.set(A, "refused");
  m.world.google.set(B, {});
  await m.auto.tick();
  expect(m.signedIn()).toBe(B);
  expect((await m.view()).accounts.get(A)?.signInFailed).toBe(true);
});

test("F2: a turn that starts during a reading gets the account in the keyring, by the stored facts", async () => {
  const m = machine();
  await m.turn("t1");
  m.out(A, START + HOUR);
  await m.minute();
  m.world.google.set(B, "offline");
  await m.minute(58);
  m.world.now = START + HOUR;
  m.out(A, START + 3 * HOUR);
  const read = hold(m.world, "duringRead");
  const check = m.auto.tick();
  await read.reached;
  // A's time has passed, so it counts as reset for the check and the turn alike.
  expect([await m.turn("t2"), m.signedIn()]).toEqual([A, A]);
  read.release();
  await check;
  expect(m.signedIn()).toBe(B);
  // The turn isn't moved, and its own notice counts for A.
  expect(await m.auto.accountFor("t2", "gemini")).toBe(A);
  await m.end("t2", NOTICE);
  expect(m.world.resumed).toEqual(["t2"]);
  expect((await m.view()).accounts.get(B)?.outUntil).toBeNull();
});

test("F3: after a new order, an account that can't be read stays", async () => {
  const m = machine();
  await m.auto.reorder([B, A]);
  await m.turn("t1");
  m.world.google.set(B, "offline");
  await m.minute(30);
  expect(m.signedIn()).toBe(B);
  expect(m.world.writes).toEqual([B]);
});

test("F4: a turn that starts or ends while bb lists the running ones stays as it is", async () => {
  const ends = machine();
  await ends.turn("t1");
  const listing = hold(ends.world, "duringRunning");
  const check = ends.auto.tick();
  await listing.reached;
  await ends.end("t1");
  listing.release();
  await check;
  expect(ends.world.reads).toEqual([]);
  expect(await ends.auto.accountFor("t1", "gemini")).toBe(A);

  const starts = machine();
  const listingToo = hold(starts.world, "duringRunning");
  const checkToo = starts.auto.tick();
  await listingToo.reached;
  expect(await starts.turn("t2")).toBe(A);
  listingToo.release();
  await checkToo;
  await starts.auto.pick(B);
  expect(await starts.auto.accountFor("t2", "gemini")).toBe(A);

  // A turn whose end bb never told is over at the next check.
  starts.world.running.delete("t2");
  await starts.minute();
  expect(await starts.auto.accountFor("t2", "gemini")).toBe(B);
});

test("F5: the end of a turn that a newer one has replaced sends nothing", async () => {
  const m = machine();
  await m.turn("t1");
  m.out(A, START + 2 * HOUR);
  await m.minute();
  const latest = hold(m.world, "duringLatest");
  const end = m.end("t1", NOTICE);
  await latest.reached;
  expect(await m.turn("t1")).toBe(B);
  await m.end("t1", "All done.");
  latest.release();
  await end;
  expect(m.world.resumed).toEqual([]);
});

test("F6: one percent or less stays out until its reset, whoever is read meanwhile", async () => {
  const m = machine();
  m.out(A, START + 3 * HOUR, "gemini", 0.005);
  m.out(B, START + 2 * HOUR);
  await m.turn("t1");
  await m.end("t1", NOTICE);
  await m.auto.pick(A);
  await m.turn("t2", "claude-gpt");
  await m.minute(6);
  expect((await m.outs())[A]?.gemini).toBe(START + 3 * HOUR);
  // Above one percent it isn't out.
  m.out(A, START + 3 * HOUR, "gemini", 0.02);
  await m.minute();
  expect((await m.outs())[A]?.gemini).toBeUndefined();
});

test("F7: every stored time is between 10 minutes and 8 days away, whatever agy or a model wrote", async () => {
  const until = async (countdown: string) => {
    const m = machine();
    await m.turn("t1");
    await m.end("t1", `\n⚠ Individual quota reached. ${countdown}`);
    expect(m.signedIn()).toBe(B);
    return (await m.outs())[A]!.gemini! - START;
  };
  expect(await until("Resets in 2m11s.")).toBe(10 * MINUTE);
  expect(await until("")).toBe(10 * MINUTE);
  expect(await until("Resets in 9999d.")).toBe(8 * 24 * HOUR);
  expect(await until(`Resets in ${"9".repeat(310)}d.`)).toBe(10 * MINUTE);

  const m = machine();
  await m.turn("t1");
  m.out(A, Number.MAX_VALUE);
  await m.minute();
  expect((await m.outs())[A]!.gemini).toBe(START + MINUTE + 8 * 24 * HOUR);
  // A longer time that was read outlasts a notice's countdown.
  await m.end("t1", NOTICE);
  expect((await m.outs())[A]!.gemini).toBe(START + MINUTE + 8 * 24 * HOUR);
});

test("F7: a damaged state keeps what can be read and never turns switching on", async () => {
  const load = async (stored: unknown) => {
    const m = machine();
    m.kv.set("antigravity-auto-switch", JSON.stringify(stored));
    return loadSwitchState(m.store);
  };
  const out = { [A]: { gemini: Number.POSITIVE_INFINITY } };
  expect(await load({ enabled: false, out, refused: [B] })).toMatchObject({
    enabled: false,
    out: {},
    refused: [B],
  });
  for (const damaged of [null, "text", [], {}, { enabled: "yes" }]) {
    expect((await load(damaged)).enabled).toBe(false);
  }
  expect((await loadSwitchState(machine().store)).enabled).toBe(true);
});

// What the second review reproduced: events that arrive close together.

/** Puts facts in the stored state, as earlier turns would have. */
const store = (m: ReturnType<typeof machine>, state: Partial<SwitchState>) =>
  m.kv.set("antigravity-auto-switch", JSON.stringify({ enabled: true, ...state }));

test("F17: a turn that starts while the last one's run-out is looked into gets the next account", async () => {
  for (const next of ["t1", "t2"]) {
    const m = machine();
    await m.turn("t1");
    const cloud = hold(m.world, "duringCloud");
    const end = m.end("t1", NOTICE);
    await cloud.reached;
    const started = m.turn(next);
    cloud.release();
    expect(await started).toBe(B);
    await end;
    expect((await m.outs())[A]).toEqual({ gemini: START + 2 * HOUR });
    // The thread's own next turn goes on by itself.
    expect(m.world.resumed).toEqual(next === "t1" ? [] : ["t1"]);
  }
});

test("F18: a turn counts from the moment it has its account, and stops counting if it never runs", async () => {
  const m = machine();
  store(m, { out: { [A]: { "claude-gpt": START + 2 * HOUR } } });
  const accounts = await Promise.all([
    m.auto.accountFor("t1", "claude-gpt"),
    m.auto.accountFor("t2", "gemini"),
  ]);
  expect(accounts).toEqual([B, B]);
  expect(m.world.writes).toEqual([B]);
  m.world.now += 2 * MINUTE;
  expect(await m.turn("t3", "gemini")).toBe(A);
});

test("F19: Google Cloud turned on while a run-out is dealt with: nothing is sent", async () => {
  // Turned on while bb looks up the thread's message, or once the run-out is on record.
  for (const moment of ["latest", "recorded"]) {
    const m = machine();
    await m.turn("t1");
    m.out(A, START + 2 * HOUR);
    await m.minute();
    let asked = 0;
    m.world.duringCloud = async () => {
      if (moment === "recorded" && ++asked === 2) m.world.cloud = true;
    };
    m.world.duringLatest = async () => {
      if (moment === "latest") m.world.cloud = true;
    };
    await m.end("t1", NOTICE);
    expect(m.world.cloud).toBe(true);
    expect(m.world.resumed).toEqual([]);
  }
});

test("F20: with switching off or one account, the end of a turn records nothing", async () => {
  const off = machine();
  await off.auto.setEnabled(false);
  for (const m of [off, machine([A])]) {
    await m.turn("t1");
    await m.end("t1", NOTICE);
    await m.turn("t1");
    await m.end("t1", "Authentication required. Please sign in.", { failed: true });
    expect(await m.outs()).toEqual({});
    expect((await loadSwitchState(m.store)).refused).toEqual([]);
  }
});

test("F20: a thread that goes on from account to account stops after the last one", async () => {
  const m = machine([A, B, C]);
  for (const account of [A, B, C]) {
    expect(await m.turn("t1")).toBe(account);
    await m.end("t1", NOTICE);
  }
  expect(m.world.resumed).toEqual(["t1", "t1"]);
  expect(await m.turn("t1")).toBe(C);
  await m.end("t1", NOTICE);
  expect(m.world.resumed).toEqual(["t1", "t1"]);
  expect(m.world.writes).toEqual([B, C]);
});

test("F21: a turn that fails on a refused sign-in goes on with the next account", async () => {
  const m = machine([A, B, C]);
  await m.turn("t1");
  await m.end("t1", NOTICE);
  expect(await m.turn("t1")).toBe(B);
  const refused = "Provider error\nAuthentication required. Please sign in.";
  await m.end("t1", refused, { failed: true });
  expect(m.signedIn()).toBe(C);
  expect(m.world.resumed).toEqual(["t1", "t1"]);
  const view = await m.view();
  expect(view.lastSwitch?.reason).toBe("sign-in");
  expect(view.accounts.get(B)).toEqual({ outUntil: null, signInFailed: true });
  // Those words in an answer say nothing.
  await m.turn("t1");
  await m.end("t1", refused);
  expect(m.signedIn()).toBe(C);
  expectIntact(m, [A, B, C]);
});

test("F22: while Google Cloud is on, a pick stays and a reading under way is not stored", async () => {
  const m = machine();
  await m.auto.pick(B);
  store(m, { out: { [A]: { gemini: START + HOUR }, [B]: { gemini: START + HOUR } } });
  m.world.cloud = true;
  await m.view();
  await m.turn("t1");
  expect((await m.accounts.reconcile()).picked).toBe(B);

  const late = machine();
  await late.turn("t1");
  late.out(A, START + HOUR);
  late.world.duringRead = async () => {
    late.world.cloud = true;
  };
  await late.minute();
  expect(await late.outs()).toEqual({});
});

test("F23: a start that timed out does nothing when its place in the queue comes", async () => {
  const m = machine([A, B], { admitMs: 20 });
  let signedIn = () => {};
  const signIn = m.auto.signIn(() => new Promise((resolve) => (signedIn = resolve)));
  let lookups = 0;
  m.world.duringLatest = async () => void lookups++;
  expect(await m.auto.accountFor("t1", null)).toBeNull();
  signedIn();
  await signIn;
  await m.auto.setEnabled(true);
  expect(lookups).toBe(0);
});

test("F23: a slow answer about a running turn counts in the time, and leaves a newer turn's record", async () => {
  const m = machine([A, B], { admitMs: 100 });
  const asked = hold(m.world, "duringIsRunning");
  const first = m.auto.accountFor("t1", "gemini");
  await asked.reached;
  expect(await Promise.race([first, sleep(1000).then(() => "held up")])).toBeNull();
  expect(await m.turn("t1")).toBe(A);
  asked.release();
  await sleep(5);
  await m.end("t1", NOTICE);
  expect((await m.outs())[A]?.gemini).toBe(START + 2 * HOUR);
  expect(m.world.resumed).toEqual(["t1"]);
});

test("F23: an ending that is slow to read holds no start up, and still counts", async () => {
  const m = machine([A, B], { admitMs: 400 });
  await m.turn("t1");
  let read = (_text: string) => {};
  m.world.running.delete("t1");
  const end = m.auto.ended("t1", {
    text: new Promise<string>((resolve) => (read = resolve)),
    failed: false,
    resume: true,
  });
  expect(await m.turn("t2")).toBe(A);
  read(NOTICE);
  await end;
  expect(m.signedIn()).toBe(B);
  expect(m.world.resumed).toEqual(["t1"]);

  // One that can't be read at all says nothing.
  await m.end("t2", null, { text: Promise.reject(new Error("The thread is gone")) });
  expect(m.world.warnings).toEqual(["Antigravity turn's ending not read: The thread is gone"]);
  expect(await m.turn("t2")).toBe(B);
});

test("F24: after a refused account, the turn's own model decides again", async () => {
  const m = machine([A, B, C]);
  m.files.set(B, "{ damaged");
  store(m, {
    out: { [A]: { gemini: START + HOUR }, [C]: { "claude-gpt": START + HOUR } },
  });
  // B would serve both turns. Without it, C has what the second one needs.
  expect(await m.turn("t1", "claude-gpt")).toBe(A);
  expect(await m.turn("t2", "gemini")).toBe(C);
  expect((await m.view()).accounts.get(B)?.signInFailed).toBe(true);
});

test("F24: a new order is the reason for its switch, also when a limit had reset", async () => {
  const m = machine();
  store(m, { out: { [B]: { gemini: START - 1000 } } });
  await m.auto.reorder([B, A]);
  expect((await m.view()).lastSwitch?.reason).toBe("order");
});

test("F13: an account that can't sign in doesn't count for when the first is back", async () => {
  const m = machine();
  store(m, {
    out: { [A]: { gemini: START + 2 * HOUR }, [B]: { gemini: START + HOUR } },
    refused: [B],
  });
  expect((await m.view()).allOutUntil).toBe(START + 2 * HOUR);
});

// What the third review reproduced.

test("F25: Google Cloud turned on while the end of a turn waits its turn: nothing changes", async () => {
  const m = machine();
  await m.turn("t1");
  let signedIn = () => {};
  const signIn = m.auto.signIn(() => new Promise((resolve) => (signedIn = resolve)));
  const end = m.end("t1", NOTICE);
  // Everything it can find out before its place in the queue comes is found out.
  await sleep(5);
  m.world.cloud = true;
  signedIn();
  await signIn;
  await end;
  expect([m.signedIn(), m.world.writes, await m.outs()]).toEqual([A, [], {}]);
  expect(m.world.resumed).toEqual([]);
});

test("F26: an ending with nothing to do holds no start up", async () => {
  const never = { text: new Promise<string>(() => {}), failed: false, resume: true };
  const off = machine([A, B], { admitMs: 400 });
  await off.auto.setEnabled(false);
  await off.turn("t1");
  // Turns of another machine have no account here.
  for (const [m, id] of [
    [machine([A, B], { admitMs: 400 }), "elsewhere"],
    [off, "t1"],
  ] as const) {
    m.world.running.delete(id);
    void m.auto.ended(id, never);
    expect(await Promise.race([m.turn("t2"), sleep(100, "held up")])).toBe(A);
  }
});

test("F26: endings that are slow to read together take half of a start's time", async () => {
  const m = machine([A, B], { admitMs: 600 });
  const ids = ["t1", "t2", "t3"];
  for (const id of ids) await m.turn(id);
  for (const id of ids) {
    m.world.running.delete(id);
    void m.auto.ended(id, { text: new Promise(() => {}), failed: false, resume: true });
  }
  expect(await m.turn("t4")).toBe(A);
});

test("F27: a turn that ends and is followed by another while bb lists the running ones", async () => {
  const m = machine();
  await m.turn("t1");
  m.world.running.delete("t1");
  const listing = hold(m.world, "duringRunning");
  const check = m.auto.tick();
  await listing.reached;
  await m.end("t1");
  expect(await m.turn("t1")).toBe(A);
  listing.release();
  await check;
  await m.auto.pick(B);
  // It still runs, so a message joins it.
  expect(await m.auto.accountFor("t1", "gemini")).toBe(A);
});
