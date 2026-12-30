import { installDom } from "@bb-plugins/testing";
import { failedRead, mountUnanswered } from "@bb-plugins/testing/unanswered";
import { afterEach, beforeEach, expect, onTestFinished, test } from "vite-plus/test";
import type { AntigravityBilling } from "../src/shared/antigravity-billing.ts";

installDom();
const { act, cleanup, fireEvent, waitFor } = await import("@testing-library/react");
const { installTestPluginRuntime, renderSlot } = await import("@get-bb/plugin-sdk/testing/app");
installTestPluginRuntime();
const { queryClient } = await import("../src/app/query.ts");
const { AntigravityBillingSwitch } =
  await import("../src/app/antigravity-billing/billing-switch.tsx");

/** A made-up account. */
const address = (name: string) => [name, "example.invalid"].join("@");
const ONE = address("first");
const TWO = address("second");
const at = (hour: number) => new Date().setHours(hour, 5, 0, 0);
const time = (value: number) =>
  new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" }).format(value);

const account = (email: string, more = {}) => ({
  email,
  plan: "Google AI Ultra",
  outUntil: null,
  signInFailed: false,
  ...more,
});
function billing(more: Partial<AntigravityBilling> = {}): AntigravityBilling {
  return {
    mode: "plan",
    quotaProject: "example-project",
    accounts: { supported: true, active: ONE, list: [account(ONE), account(TWO)] },
    autoSwitch: { enabled: true, lastSwitch: null, allOutUntil: null },
    ...more,
  };
}

const menu = { id: "antigravity-billing", component: AntigravityBillingSwitch };
const spend = { status: "unconfigured", missing: "table" };
const mount = (state: AntigravityBilling, rpc: object = {}) =>
  renderSlot(menu as never, {} as never, {
    pluginId: "kitchen-sink",
    rpc: { antigravityBilling: () => state, googleCloudSpend: () => spend, ...rpc } as never,
  });
type Slot = ReturnType<typeof mount>;
const autoRow = (slot: Slot) =>
  slot.getByRole("switch", { name: "Switch automatically" }).closest("label")!.textContent;
/** Every choice in the menu, with the text beside its place or icon. */
const rows = (slot: Slot) =>
  [...slot.container.querySelectorAll("button[aria-pressed]")].map((row) => row.textContent);

beforeEach(() => {
  queryClient.clear();
  queryClient.setDefaultOptions({ queries: { retry: false } });
});
afterEach(cleanup);

test("nothing is claimed before the accounts are read", async () => {
  const slot = await mountUnanswered(renderSlot, menu, {});
  expect(slot.getByRole("status", { name: "Loading accounts" })).toBeDefined();
  expect(slot.getByRole("status", { name: "Loading spend" })).toBeDefined();
  expect(slot.container.querySelector("button[aria-pressed], [role=switch]") === null).toBe(true);
});

test("a failed read shimmers again on Retry", async () => {
  const { read, retry } = failedRead();
  const slot = mount(billing(), { antigravityBilling: read });
  await retry(slot.container);
  expect(slot.getByRole("status", { name: "Loading accounts" })).toBeDefined();
});

test("accounts are listed in their order, and the automatic switch says what it does", async () => {
  const slot = mount(billing());
  await slot.findByText(ONE);
  expect(rows(slot)).toEqual([
    `1${ONE}Google AI Ultra`,
    `2${TWO}Google AI Ultra`,
    "Google CloudBills example-project",
  ]);
  expect(autoRow(slot)).toContain("When an account runs out");
  expect(slot.getByRole("switch").getAttribute("aria-checked")).toBe("true");
});

test("after a switch, the menu says when, why, and until when the first is out", async () => {
  const slot = mount(
    billing({
      accounts: {
        supported: true,
        active: TWO,
        list: [account(ONE, { outUntil: at(23) }), account(TWO)],
      },
      autoSwitch: {
        enabled: true,
        lastSwitch: { at: at(1), reason: "ran-out" },
        allOutUntil: null,
      },
    }),
  );
  await slot.findByText(`Out until ${time(at(23))}`);
  expect(autoRow(slot)).toContain(`Switched ${time(at(1))} · ran out`);
  expect(slot.container.querySelector("[aria-pressed=true]")!.textContent).toContain(TWO);
});

test("with both out, the menu says when the first is back", async () => {
  const slot = mount(
    billing({
      accounts: {
        supported: true,
        active: ONE,
        list: [account(ONE, { outUntil: at(23) }), account(TWO, { outUntil: at(22) })],
      },
      autoSwitch: { enabled: true, lastSwitch: null, allOutUntil: at(22) },
    }),
  );
  await slot.findByText(ONE);
  expect(autoRow(slot)).toContain(`Both out · back ${time(at(22))}`);
});

test("one out and one that can't sign in isn't both out, and names the latter", async () => {
  const list = (more: object) => ({
    supported: true,
    active: ONE,
    list: [account(ONE, more), account(TWO, { signInFailed: true })],
  });
  const slot = mount(
    billing({
      accounts: list({ outUntil: at(23) }),
      autoSwitch: { enabled: true, lastSwitch: null, allOutUntil: at(23) },
    }),
  );
  await slot.findByText(ONE);
  expect(autoRow(slot)).toContain("1 out · 1 can't sign in");
  expect(rows(slot).slice(0, 2)).toEqual([
    `1${ONE}Out until ${time(at(23))}`,
    `2${TWO}Can't sign in`,
  ]);
  slot.unmount();
  queryClient.clear();
  const none = mount(billing({ accounts: list({ signInFailed: true }) }));
  await none.findByText(ONE);
  expect(autoRow(none)).toContain("No account can sign in");
});

test("an account whose sign-in was refused says so, and Google Cloud pauses switching", async () => {
  const slot = mount(
    billing({
      mode: "cloud",
      accounts: {
        supported: true,
        active: ONE,
        list: [account(ONE), account(TWO, { signInFailed: true, outUntil: at(23) })],
      },
    }),
  );
  await slot.findByText("Can't sign in");
  expect(autoRow(slot)).toContain("Paused while Google Cloud is on");
});

test("one account has no order and nothing to switch to", async () => {
  const slot = mount(billing({ accounts: { supported: true, active: ONE, list: [account(ONE)] } }));
  await slot.findByText(ONE);
  expect(slot.queryByRole("switch") === null).toBe(true);
  expect(slot.queryByRole("button", { name: /^Move/ }) === null).toBe(true);
});

test("Move up stores the new order without picking the account", async () => {
  const sent: unknown[] = [];
  const picked: unknown[] = [];
  const slot = mount(billing(), {
    setAntigravityAccountOrder: (input: unknown) => {
      sent.push(input);
      return billing({
        accounts: { supported: true, active: TWO, list: [account(TWO), account(ONE)] },
      });
    },
    setAntigravityBilling: (input: unknown) => picked.push(input),
  });
  await slot.findByText(TWO);
  expect(slot.queryByRole("button", { name: `Move ${ONE} up` }) === null).toBe(true);
  // Beside the row, never on it, so a tap reaches only one of them.
  const up = slot.getByRole("button", { name: `Move ${TWO} up` });
  expect(up.closest("[aria-pressed]") === null).toBe(true);
  expect(up.className).not.toContain("absolute");
  fireEvent.click(slot.getByRole("button", { name: `Move ${TWO} up` }));
  await slot.findByRole("button", { name: `Move ${ONE} up` });
  expect(sent).toEqual([{ emails: [TWO, ONE] }]);
  expect(picked).toEqual([]);
  expect(rows(slot)[0]).toContain(`1${TWO}`);
});

test("the switch turns automatic switching off, and a refused change puts it back", async () => {
  let refuse = false;
  const slot = mount(billing(), {
    setAntigravityAutoSwitch: ({ enabled }: { enabled: boolean }) => {
      if (refuse) throw new Error("Out of reach.");
      return billing({ autoSwitch: { enabled, lastSwitch: null, allOutUntil: null } });
    },
  });
  fireEvent.click(await slot.findByRole("switch"));
  await slot.findByText("Stays on the account you pick");
  refuse = true;
  fireEvent.click(slot.getByRole("switch"));
  await slot.findByText("Couldn't save: Out of reach.");
  expect(slot.getByRole("switch").getAttribute("aria-checked")).toBe("false");
});

test("a read that was already on its way does not undo a change", async () => {
  let answer = (_state: AntigravityBilling) => {};
  let reads = 0;
  const slot = mount(billing(), {
    antigravityBilling: () =>
      ++reads === 1 ? billing() : new Promise<AntigravityBilling>((resolve) => (answer = resolve)),
    setAntigravityBilling: () =>
      billing({ accounts: { supported: true, active: TWO, list: [account(ONE), account(TWO)] } }),
  });
  await slot.findByText(TWO);
  void queryClient.refetchQueries({ queryKey: ["antigravityBilling"] });
  await waitFor(() => expect(reads).toBe(2));
  fireEvent.click(slot.getByText(TWO));
  const pressed = () => slot.container.querySelector("[aria-pressed=true]")!.textContent;
  await waitFor(() => expect(pressed()).toContain(TWO));
  answer(billing());
  await new Promise((resolve) => setTimeout(resolve, 30));
  expect(pressed()).toContain(TWO);
});

/** The 30-second timers that run now; everything else keeps real time. */
function polls() {
  const { setInterval: start, clearInterval: stop } = globalThis;
  const due = new Set<unknown>();
  globalThis.setInterval = ((run: () => void, ms?: number, ...rest: []) => {
    if (ms !== 30_000) return start(run, ms, ...rest);
    const timer = start(() => {}, 1_000_000);
    due.add(timer);
    return timer;
  }) as typeof setInterval;
  globalThis.clearInterval = ((timer: Parameters<typeof clearInterval>[0]) => {
    due.delete(timer);
    stop(timer);
  }) as typeof clearInterval;
  onTestFinished(() => {
    Object.assign(globalThis, { setInterval: start, clearInterval: stop });
  });
  return due;
}

test("the open menu asks again only while a switch can happen and bb is connected", async () => {
  const started = polls();
  const slot = mount(billing());
  await slot.findByText(ONE);
  await waitFor(() => expect(started.size).toBe(1));
  await slot.behavior.setRealtimeConnectionState("reconnecting");
  await waitFor(() => expect(started.size).toBe(0));
  await slot.behavior.setRealtimeConnectionState("connected");
  await waitFor(() => expect(started.size).toBe(1));
  slot.unmount();
  expect(started.size).toBe(0);
  for (const still of [
    { mode: "cloud" as const },
    { autoSwitch: { enabled: false, lastSwitch: null, allOutUntil: null } },
    { accounts: { supported: true, active: ONE, list: [account(ONE)] } },
  ]) {
    queryClient.clear();
    const quiet = mount(billing(still));
    await quiet.findByText(ONE);
    expect(started.size).toBe(0);
    quiet.unmount();
  }
});

test("adding an account shimmers until the link is there, and ends with the menu", async () => {
  const cancelled: unknown[] = [];
  let link = (_answer: object) => {};
  const rpc = {
    startAntigravityLogin: () => new Promise((resolve) => (link = resolve)),
    cancelAntigravityLogin: (input: unknown) => (cancelled.push(input), {}),
  };
  const slot = mount(billing(), rpc);
  fireEvent.click(await slot.findByText("Add Google account"));
  await slot.findByRole("status", { name: "Starting Google sign-in" });
  await act(async () =>
    link({ loginId: "l1", url: "https://accounts.google.com/o/oauth2/auth?x=1" }),
  );
  await slot.findByRole("link", { name: "Sign in with Google" });
  slot.unmount();
  await waitFor(() => expect(cancelled).toEqual([{ loginId: "l1" }]));

  // Closed before the link came: whatever is starting ends.
  const early = mount(billing(), rpc);
  fireEvent.click(await early.findByText("Add Google account"));
  fireEvent.click(await early.findByRole("button", { name: "Cancel" }));
  await waitFor(() => expect(cancelled).toEqual([{ loginId: "l1" }, {}]));
});

test("closing while a new link loads ends the sign-in that is starting, not the last one", async () => {
  const cancelled: unknown[] = [];
  let links = 0;
  const slot = mount(billing(), {
    startAntigravityLogin: () =>
      ++links === 1 ? { loginId: "l1", url: "https://example.invalid/" } : new Promise(() => {}),
    finishAntigravityLogin: () => Promise.reject(new Error("agy login failed (1)")),
    cancelAntigravityLogin: (input: unknown) => (cancelled.push(input), {}),
  });
  fireEvent.click(await slot.findByText("Add Google account"));
  const code = await slot.findByRole("textbox", { name: "Authorization code" });
  fireEvent.change(code, { target: { value: "wrong" } });
  fireEvent.click(slot.getByRole("button", { name: "Add" }));
  await slot.findByRole("status", { name: "Starting Google sign-in" });
  expect(links).toBe(2);
  fireEvent.click(slot.getByRole("button", { name: "Cancel" }));
  await waitFor(() => expect(cancelled).toEqual([{}]));
});

test("spend shimmers again on a retry, and a failed refresh keeps the numbers and says so", async () => {
  const ok = {
    status: "ok",
    project: "example-project",
    currency: "USD",
    billedThrough: null,
    today: { cost: 1, credits: 0 },
    month: { cost: 2, credits: 0 },
    models: [],
    unbilledTokens: null,
  };
  const waiting: Array<{ resolve(value: object): void; reject(error: Error): void }> = [];
  const slot = mount(billing(), {
    googleCloudSpend: () =>
      new Promise((resolve, reject) => waiting.push({ resolve, reject: reject as never })),
  });
  const loading = () => slot.queryByRole("status", { name: "Loading spend" }) !== null;
  const refresh = () => fireEvent.click(slot.getByRole("button", { name: "Refresh spend" }));
  const answer = async (step: (last: (typeof waiting)[number]) => void) => {
    const count = waiting.length;
    await act(async () => step(waiting[count - 1]!));
  };
  await waitFor(() => expect(waiting.length).toBe(1));
  await answer((read) => read.reject(new Error("offline")));
  await slot.findByText("Couldn't load spend");
  refresh();
  await waitFor(() => expect(loading()).toBe(true));
  expect(slot.queryByText("Couldn't load spend") === null).toBe(true);
  await answer((read) => read.resolve({ status: "error", message: "BigQuery refused" }));
  await slot.findByText("BigQuery refused");
  refresh();
  await waitFor(() => expect(loading()).toBe(true));
  await answer((read) => read.resolve(ok));
  await slot.findByText("This month");
  for (const fail of [
    (read: (typeof waiting)[number]) => read.reject(new Error("offline")),
    (read: (typeof waiting)[number]) => read.resolve({ status: "error", message: "no" }),
  ]) {
    refresh();
    await waitFor(() => expect(slot.queryByText("Couldn't refresh spend") === null).toBe(true));
    expect(loading()).toBe(false);
    await answer(fail);
    await slot.findByText("Couldn't refresh spend");
    expect(slot.queryByText("This month") === null).toBe(false);
  }
});
