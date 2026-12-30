import { expect, onTestFinished, test } from "vite-plus/test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { ANTIGRAVITY_ADC_ENV } from "../../shared/antigravity-billing.ts";
import { createAntigravityAccounts, UNIFIED } from "../lib/antigravity-accounts.ts";
import { createAntigravityAutoSwitch } from "../lib/antigravity-auto-switch.ts";
import {
  billsGoogleCloud,
  createAntigravityBilling,
  defaultAdcPath,
  readQuotaProject,
} from "./antigravity-billing.ts";

function billing(bb: BbPluginApi, adcPath: string) {
  return createAntigravityBilling({ bb, adcPath, switcher: null });
}
/** The menu, the `bb` CLI, or an agent. */
const CLIENT = { experimental_caller: { kind: "client" } } as const;
const PLUGIN = { experimental_caller: { kind: "plugin", pluginId: "x" } } as const;
const UNSUPPORTED = {
  accounts: { supported: false, list: [], active: null },
  autoSwitch: { enabled: false, lastSwitch: null, allOutUntil: null },
};

/** A made-up account. */
const address = (name: string) => [name, "example.invalid"].join("@");

type Variable = { name: string; note: string | null; secret: true; value: null };

function context(initial: string[] = []) {
  const names = new Set(initial);
  const calls: string[] = [];
  const list = () => ({
    builtInGit: { status: "logged in" as const, statusMessage: "" },
    variables: [...names].map((name): Variable => ({
      name,
      note: null,
      secret: true,
      value: null,
    })),
  });
  const bb = {
    sdk: {
      system: {
        machineEnvironment: async () => list(),
        setMachineEnvironmentVariable: async (input: { name: string; value: string }) => {
          calls.push(`set ${input.name}=${input.value}`);
          names.add(input.name);
          return list();
        },
        deleteMachineEnvironmentVariable: async (input: { name: string }) => {
          calls.push(`delete ${input.name}`);
          names.delete(input.name);
          return list();
        },
      },
    },
  } as unknown as BbPluginApi;
  return { ctx: { bb }, calls, names };
}

async function adcFile(contents: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "ks-adc-"));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "application_default_credentials.json");
  await writeFile(path, contents);
  return path;
}

test("no variable reads as the Google AI plan; its presence reads as Google Cloud", async () => {
  const adc = await adcFile(
    JSON.stringify({ quota_project_id: "proj-1", type: "authorized_user" }),
  );
  expect(await billing(context().ctx.bb, adc).antigravityBilling()).toEqual({
    mode: "plan",
    quotaProject: "proj-1",
    ...UNSUPPORTED,
  });
  expect(await billing(context([ANTIGRAVITY_ADC_ENV]).ctx.bb, adc).antigravityBilling()).toEqual({
    mode: "cloud",
    quotaProject: "proj-1",
    ...UNSUPPORTED,
  });
});

test("switching sets or removes only the ADC variable, and repeats are no-ops", async () => {
  const { ctx, calls, names } = context(["OTHER"]);
  const handlers = billing(ctx.bb, join(tmpdir(), "missing-adc.json"));
  expect(await handlers.setAntigravityBilling({ mode: "cloud" }, CLIENT)).toEqual({
    mode: "cloud",
    quotaProject: null,
    ...UNSUPPORTED,
  });
  await handlers.setAntigravityBilling({ mode: "cloud" }, CLIENT);
  expect(await handlers.setAntigravityBilling({ mode: "plan" }, CLIENT)).toMatchObject({
    mode: "plan",
  });
  await handlers.setAntigravityBilling({ mode: "plan" }, CLIENT);
  await expect(
    handlers.setAntigravityBilling({ mode: "plan", account: address("first") }, CLIENT),
  ).rejects.toThrow("Linux keyring");
  expect(calls).toEqual([`set ${ANTIGRAVITY_ADC_ENV}=1`, `delete ${ANTIGRAVITY_ADC_ENV}`]);
  expect([...names]).toEqual(["OTHER"]);
});

test("a missing, malformed, or project-less ADC file has no quota project", async () => {
  expect(await readQuotaProject(join(tmpdir(), "nope.json"))).toBeNull();
  expect(await readQuotaProject(await adcFile("{not json"))).toBeNull();
  expect(
    await readQuotaProject(await adcFile(JSON.stringify({ quota_project_id: "" }))),
  ).toBeNull();
  expect(await readQuotaProject(await adcFile("null"))).toBeNull();
});

test("the ADC path follows CLOUDSDK_CONFIG when set", () => {
  expect(defaultAdcPath({ CLOUDSDK_CONFIG: "/x/gcloud" })).toBe(
    "/x/gcloud/application_default_credentials.json",
  );
  expect(defaultAdcPath({}).endsWith(".config/gcloud/application_default_credentials.json")).toBe(
    true,
  );
});

/** The handlers on a made-up keyring and `agy login`, with switching as the plugin wires it. */
function wired() {
  const { ctx, calls, names } = context();
  const signIn = (email: string) =>
    JSON.stringify({ token: { refresh_token: `rt-${email}` }, id_token_email: email });
  const [first, second] = [address("first"), address("second")];
  const item = { value: signIn(first) };
  const files = new Map([first, second].map((email) => [email, signIn(email)]));
  const stored = new Map<string, unknown>([
    ["antigravity-accounts", { accounts: [first, second], selected: first }],
  ]);
  const kv = {
    get: async <T>(key: string) => structuredClone(stored.get(key)) as T | undefined,
    set: async (key: string, value: unknown) => void stored.set(key, structuredClone(value)),
  };
  const cloud = () => billsGoogleCloud(ctx.bb);
  const auto = createAntigravityAutoSwitch({
    accounts: createAntigravityAccounts({
      keyring: {
        read: async (_service, name) => (name === UNIFIED ? item.value : null),
        write: async (_service, _name, _label, value) => void (item.value = value),
      },
      saved: {
        read: async (email) => files.get(email) ?? null,
        write: async (email, value) => void files.set(email, value),
        remove: async (email) => void files.delete(email),
      },
      kv,
      cloud,
    }),
    kv,
    readUsage: async () => ({ status: "unknown" }),
    cloud,
    threads: {
      running: async () => [],
      isRunning: async () => false,
      latest: async () => ({ group: "gemini", requestId: "r" }),
      resume: async () => {},
    },
    now: () => 0,
    warn: () => {},
  });
  const login = {
    start: async () => ({ loginId: "l", url: "https://accounts.google.com/o/oauth2/x" }),
    finish: async () => void (item.value = signIn(address("third"))),
    cancel: (loginId?: string) => void calls.push(`cancel ${loginId ?? "all"}`),
    dispose: () => {},
  };
  const adcPath = join(tmpdir(), "missing-adc.json");
  return {
    calls,
    names,
    auto,
    first,
    second,
    login,
    system: ctx.bb.sdk.system,
    rpc: createAntigravityBilling({ bb: ctx.bb, adcPath, switcher: { auto, login } }),
  };
}

test("the menu's actions answer with the accounts as they are afterwards", async () => {
  const { rpc, auto, first, second, calls } = wired();
  expect(await rpc.antigravityBilling()).toEqual({
    mode: "plan",
    quotaProject: null,
    accounts: {
      supported: true,
      list: [first, second].map((email) => ({
        email,
        plan: null,
        outUntil: null,
        signInFailed: false,
      })),
      active: first,
    },
    autoSwitch: { enabled: true, lastSwitch: null, allOutUntil: null },
  });
  const reordered = await rpc.setAntigravityAccountOrder({ emails: [second, first] });
  expect(reordered.accounts.active).toBe(second);
  expect(reordered.autoSwitch.lastSwitch).toEqual({ at: 0, reason: "order" });
  const picked = await rpc.setAntigravityBilling(
    { mode: "plan", account: first.toUpperCase() },
    PLUGIN,
  );
  expect(picked.accounts.active).toBe(first);
  await auto.accountFor("t1", "gemini");
  await auto.started("t1");
  await auto.ended("t1", {
    text: "\n⚠ Individual quota reached. Resets in 1h0m0s.",
    failed: false,
    resume: true,
  });
  const out = await rpc.antigravityBilling();
  expect(out.accounts.active).toBe(second);
  expect(out.accounts.list[1]).toMatchObject({ email: first, outUntil: 3_600_000 });
  const off = await rpc.setAntigravityAutoSwitch({ enabled: false });
  expect(off.autoSwitch.enabled).toBe(false);
  const added = await rpc.finishAntigravityLogin({ loginId: "l", code: "code" }, CLIENT);
  expect(added.accounts.active).toBe(address("third"));
  const removed = await rpc.removeAntigravityAccount({ email: first }, CLIENT);
  expect(removed.accounts.list.map(({ email }) => email)).toEqual([second, address("third")]);
  rpc.cancelAntigravityLogin({});
  expect(calls).toEqual(["cancel all"]);
});

test("another plugin can't turn Google Cloud on or off, nor remove an account", async () => {
  const { rpc, auto, calls, first, second } = wired();
  const refused = (call: Promise<unknown>) => expect(call).rejects.toThrow("Only the user");
  await refused(rpc.setAntigravityBilling({ mode: "cloud" }, PLUGIN));
  await refused(rpc.removeAntigravityAccount({ email: second }, PLUGIN));
  expect(calls).toEqual([]);
  await rpc.setAntigravityBilling({ mode: "cloud" }, CLIENT);
  calls.length = 0;
  // Each of these ends on the plan.
  await refused(rpc.setAntigravityBilling({ mode: "plan" }, PLUGIN));
  await refused(rpc.setAntigravityBilling({ mode: "plan", account: second }, PLUGIN));
  await refused(rpc.finishAntigravityLogin({ loginId: "l", code: "code" }, PLUGIN));
  expect(calls).toEqual([]);
  const { accounts, active } = await auto.view();
  expect([accounts.map(({ email }) => email), active]).toEqual([[first, second], first]);
  expect((await rpc.setAntigravityBilling({ mode: "plan" }, CLIENT)).mode).toBe("plan");
  expect(calls).toEqual([`delete ${ANTIGRAVITY_ADC_ENV}`]);
});

test("F28: the user's own click asks about Google Cloud only once the account is in place", async () => {
  const { rpc, auto, login, system, second } = wired();
  let order: string[] = [];
  const note =
    <A extends unknown[], R>(what: string, run: (...args: A) => R) =>
    (...args: A) => (order.push(what), run(...args));
  system.machineEnvironment = note("asked", system.machineEnvironment);
  auto.pick = note("picked", auto.pick);
  login.finish = note("signed in", login.finish);
  await rpc.setAntigravityBilling({ mode: "plan", account: second }, CLIENT);
  expect(order[0]).toBe("picked");
  order = [];
  await rpc.finishAntigravityLogin({ loginId: "l", code: "code" }, CLIENT);
  expect(order[0]).toBe("signed in");
});

test("F28: Google Cloud that the user turns on during another plugin's call stays on", async () => {
  for (const call of ["pick", "sign-in"]) {
    const { rpc, auto, names, second } = wired();
    let signedIn = () => {};
    const signIn = auto.signIn(() => new Promise((resolve) => (signedIn = resolve)));
    const plugin =
      call === "pick"
        ? rpc.setAntigravityBilling({ mode: "plan", account: second }, PLUGIN)
        : rpc.finishAntigravityLogin({ loginId: "l", code: "code" }, PLUGIN);
    // It has asked, and waits for its place in the queue.
    await new Promise((resolve) => setTimeout(resolve, 5));
    names.add(ANTIGRAVITY_ADC_ENV);
    signedIn();
    await signIn;
    expect((await plugin).mode).toBe("cloud");
  }
});
