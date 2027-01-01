import { expect, test } from "vite-plus/test";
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

// What the second review reproduced: events that arrive close together.

/** Puts facts in the stored state, as earlier turns would have. */
const store = (m: ReturnType<typeof machine>, state: Partial<SwitchState>) =>
  m.kv.set("antigravity-auto-switch", JSON.stringify({ enabled: true, ...state }));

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

test("F24: a new order is the reason for its switch, also when a limit had reset", async () => {
  const m = machine();
  store(m, { out: { [B]: { gemini: START - 1000 } } });
  await m.auto.reorder([B, A]);
  expect((await m.view()).lastSwitch?.reason).toBe("order");
});
