import { installDom } from "@bb-plugins/testing";
import { afterEach, beforeEach, expect, test } from "vite-plus/test";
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
