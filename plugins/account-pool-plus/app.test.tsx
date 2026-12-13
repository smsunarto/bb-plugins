// @vitest-environment jsdom
import { act, cleanup, fireEvent, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import * as contracts from "./src/contracts.js";
import type {
  AccountPoolConfig,
  AccountSummary,
  LimitWindow,
  PoolStatus,
} from "./src/contracts.js";

// jsdom lacks the pointer and scroll APIs Radix Select calls while opening.
Element.prototype.scrollIntoView ??= () => {};
Element.prototype.hasPointerCapture ??= () => false;

const app = await loadPluginApp(() => import("./app"));
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  window.localStorage.clear();
});

const STATUS_CACHE_KEY = "account-pool-plus:status";
function openMenu(trigger: HTMLElement): void {
  trigger.focus();
  fireEvent.keyDown(trigger, { key: "Enter" });
}

function claudeWindow(
  slot: LimitWindow["slot"],
  utilization: number,
  overrides: Partial<LimitWindow> = {},
): LimitWindow {
  return {
    slot,
    windowMinutes: slot === "primary" ? 300 : 10_080,
    utilization,
    resetAt: null,
    status: null,
    observedAt: 1,
    source: "usage",
    ...overrides,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((next, fail) => {
    resolve = next;
    reject = fail;
  });
  return { promise, resolve, reject };
}

function measureAccountRows() {
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
    function (this: HTMLElement) {
      const handle = this.querySelector('button[aria-roledescription="sortable"]');
      const rows = Array.from(this.parentElement?.children ?? []);
      return new DOMRect(0, handle ? rows.indexOf(this) * 60 : 0, 600, 60);
    },
  );
}

async function keyboardMove(handle: HTMLElement, code = "ArrowDown") {
  handle.focus();
  fireEvent.keyDown(handle, { code: "Space" });
  await waitFor(() => expect(handle.getAttribute("aria-pressed")).toBe("true"));
  await new Promise((resolve) => setTimeout(resolve, 0));
  fireEvent.keyDown(document, { code });
}

function account(overrides: Partial<AccountSummary> = {}): AccountSummary {
  return {
    id: "11111111-1111-4111-8111-111111111111",
    provider: "claude",
    kind: "oauth",
    label: "person@example.com",
    email: "person@example.com",
    accountUuid: null,
    subscriptionType: "Max",
    rateLimitTier: "default_claude_max_5x",
    enabled: true,
    priority: 100,
    createdAt: 1,
    lastUsedAt: 2,
    lastUsedHostId: "host-one",
    lastUsedHostName: "bee",
    representativeClaim: null,
    familyWeekly: {
      fable: null,
      sonnet: null,
      opus: null,
      haiku: null,
      other: null,
    },
    limitWindows: [claudeWindow("primary", 0.21)],
    extraUsage: null,
    usageRestriction: null,
    observedAt: 1,
    heldUntil: null,
    error: null,
    inFlight: 0,
    active: false,
    status: "ready",
    ...overrides,
  };
}

function status(accounts: AccountSummary[] = [account()]): PoolStatus {
  return {
    route: "/api/v1/plugins/account-pool-plus/http",
    enabledAccountCount: accounts.filter((item) => item.enabled).length,
    inFlight: 2,
    accepting: true,
    hosts: [{ hostId: "host-one", hostName: "bee", mintedAt: 1, lastUsedAt: 2 }],
    availableHosts: [{ id: "host-one", name: "bee" }],
    accounts,
    routing: { claude: true, codex: true },
    parent: null,
  };
}

function config(overrides: Partial<AccountPoolConfig> = {}): AccountPoolConfig {
  return {
    anthropicUpstreamBaseUrl: "https://api.anthropic.com",
    codexUpstreamBaseUrl: "https://chatgpt.com/backend-api/codex",
    switchThreshold: 0.98,
    accountSelection: "stay",
    parentMode: "proxy",
    ...overrides,
  };
}

function render(
  accounts = [account()],
  extraRpc: Record<string, () => object | null | Promise<object | null>> = {},
  copyToClipboard?: () => Promise<boolean>,
  realtimeConnectionState?: "connected" | "connecting" | "reconnecting",
) {
  return renderSlot(
    app.settingsSections[0]!,
    {},
    {
      rpc: {
        "status.get": () => status(accounts),
        "config.get": () => config(),
        ...extraRpc,
      },
      openUrl: () => true,
      experimental_copyToClipboard: copyToClipboard,
      realtimeConnectionState,
    },
  );
}

describe("Account Pool parent banner", () => {
  const PARENT_URL = "http://127.0.0.1:25231/api/v1/plugins/account-pool/http";

  function renderWithParent(parent: PoolStatus["parent"]) {
    return renderSlot(
      app.settingsSections[0]!,
      {},
      {
        rpc: {
          "status.get": () => ({ ...status(), parent }),
          "config.get": () => config(),
        },
        openUrl: () => true,
      },
    );
  }

  it("says nothing about a parent when this server has none", async () => {
    const slot = renderWithParent(null);
    expect(await slot.findByText("person@example.com")).toBeTruthy();
    expect(slot.queryByText(/Account Pooler available/i)).toBeNull();
  });

  it("invites pooling through the parent while isolated, without leaking the api path", async () => {
    const slot = renderWithParent({
      baseUrl: PARENT_URL,
      mode: "isolate",
      availability: { claude: true, codex: true },
    });
    expect(await slot.findByText("Parent Account Pooler available")).toBeTruthy();
    expect(slot.getByText(/started from a thread on 127\.0\.0\.1:25231/)).toBeTruthy();
    expect(slot.queryByText(/api\/v1\/plugins/)).toBeNull();
  });

  it("names both providers and says local accounts go unused while proxying", async () => {
    const slot = renderWithParent({
      baseUrl: PARENT_URL,
      mode: "proxy",
      availability: { claude: true, codex: true },
    });
    expect(await slot.findByText("Using the parent Account Pooler")).toBeTruthy();
    expect(
      slot.getByText(
        /Claude and Codex requests are sent to the pool on 127\.0\.0\.1:25231\. Accounts on this server are not used/,
      ),
    ).toBeTruthy();
  });

  it("calls out a provider the parent cannot serve", async () => {
    const slot = renderWithParent({
      baseUrl: PARENT_URL,
      mode: "proxy",
      availability: { claude: true, codex: false },
    });
    expect(
      await slot.findByText(
        /Claude requests are sent to the pool on .*Codex has no accounts there, so those requests fall back/,
      ),
    ).toBeTruthy();
  });

  it("says nothing is routed when the parent has no accounts at all", async () => {
    const slot = renderWithParent({
      baseUrl: PARENT_URL,
      mode: "proxy",
      availability: { claude: false, codex: false },
    });
    expect(await slot.findByText(/has no accounts available right now/)).toBeTruthy();
  });
});

// oxlint-disable-next-line complexity/complexity -- one describe block of independent cases
describe("Account Pool settings", () => {
  it("renders cached accounts as refreshing until live status arrives, then caches it", async () => {
    window.localStorage.setItem(
      STATUS_CACHE_KEY,
      JSON.stringify(status([account({ limitWindows: [claudeWindow("primary", 0.21)] })])),
    );
    const live = deferred<PoolStatus>();
    const slot = render([], { "status.get": () => live.promise });
    expect(slot.getByText("person@example.com")).toBeTruthy();
    expect(slot.getByText("21%")).toBeTruthy();
    expect(slot.getByText("refreshing usage…")).toBeTruthy();
    expect(slot.getByText(/· refreshing…$/)).toBeTruthy();
    expect(slot.queryByText("Loading…")).toBeNull();
    expect(slot.queryByText("No accounts in the pool")).toBeNull();
    live.resolve(status([account({ limitWindows: [claudeWindow("primary", 0.6)] })]));
    expect(await slot.findByText("60%")).toBeTruthy();
    expect(slot.queryByText("refreshing usage…")).toBeNull();
    expect(slot.queryByText(/· refreshing…$/)).toBeNull();
    const cached = JSON.parse(
      window.localStorage.getItem(STATUS_CACHE_KEY) ?? "null",
    ) as PoolStatus;
    expect(cached.accounts[0]?.limitWindows[0]?.utilization).toBe(0.6);
  });

  it("ignores a malformed status cache and shows the loading state", async () => {
    window.localStorage.setItem(STATUS_CACHE_KEY, '{"accounts":"nope"}');
    const live = deferred<PoolStatus>();
    const slot = render([], { "status.get": () => live.promise });
    expect(slot.getAllByText("Loading…")).toHaveLength(2);
    live.resolve(status());
    expect(await slot.findByText("person@example.com")).toBeTruthy();
  });

  it("skips unchanged account plans while editing and refreshes only the updated row", async () => {
    const plans = vi.spyOn(contracts, "accountPlan");
    let utilization = 0.21;
    const slot = render([], {
      "status.get": () =>
        status([
          account({ limitWindows: [claudeWindow("primary", utilization)] }),
          account({
            id: "22222222-2222-4222-8222-222222222222",
            label: "Backup",
            email: null,
          }),
        ]),
    });
    expect(await slot.findAllByText("21%")).toHaveLength(2);
    fireEvent.click(slot.getByText("Advanced"));
    const input = await slot.findByLabelText("Anthropic upstream base URL");
    plans.mockClear();
    fireEvent.change(input, { target: { value: "https://example.org" } });
    expect(slot.getByDisplayValue("https://example.org")).toBe(input);
    expect(plans).not.toHaveBeenCalled();

    utilization = 0.44;
    await slot.emitRealtime("accounts-changed", {});
    expect(await slot.findByText("44%")).toBeTruthy();
    expect(slot.getByText("21%")).toBeTruthy();
    expect(plans).toHaveBeenCalledTimes(1);
    expect(slot.getByDisplayValue("https://example.org")).toBe(input);
  });

  it("updates relative labels on the minute tick even without a new status", async () => {
    vi.useFakeTimers();
    try {
      const now = Date.now();
      const slot = render(
        [
          account({
            lastUsedAt: now,
            status: "exhausted",
            limitWindows: [
              claudeWindow("primary", 1, { status: "rejected", resetAt: now + 120_000 }),
            ],
          }),
        ],
        {},
        undefined,
        "reconnecting",
      );
      await act(() => vi.advanceTimersByTimeAsync(0));
      expect(slot.getByText("used just now")).toBeTruthy();
      expect(slot.getByText("Exhausted · resets in 2m")).toBeTruthy();
      await act(() => vi.advanceTimersByTimeAsync(60_000));
      expect(slot.getByText("used 1 min ago")).toBeTruthy();
      expect(slot.getByText("Exhausted · resets in 1m")).toBeTruthy();
      expect(slot.rpcCalls.filter(({ method }) => method === "status.get")).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("marks a row as refreshing while its usage refresh is in flight", async () => {
    const refresh = deferred<{ account: null }>();
    const slot = render([account()], {
      "account.refreshUsage": () => refresh.promise,
    });
    openMenu(await slot.findByRole("button", { name: "person@example.com actions" }));
    fireEvent.click(await slot.findByText("Refresh usage"));
    expect(await slot.findByText("refreshing usage…")).toBeTruthy();
    refresh.resolve({ account: null });
    await waitFor(() => expect(slot.queryByText("refreshing usage…")).toBeNull());
  });

  it("renders only the windows a Claude account reports and an unobserved Fable slot as an em dash", async () => {
    const slot = render([account({ limitWindows: [claudeWindow("secondary", 0.3)] })]);
    expect(await slot.findByText("person@example.com")).toBeTruthy();
    expect(slot.getByText("7D")).toBeTruthy();
    expect(slot.getByText("30%")).toBeTruthy();
    expect(slot.queryByText("5H")).toBeNull();
    expect(slot.getByText("FABLE")).toBeTruthy();
    expect(slot.getAllByText("—")).toHaveLength(1);
    expect(slot.getByText("Hub accepting · 2 in flight · used by bee")).toBeTruthy();
    fireEvent.click(
      await slot.findByRole("button", {
        name: "Open person@example.com details",
      }),
    );
    expect(await slot.findByText("7 day")).toBeTruthy();
    expect(slot.queryByText("Weekly")).toBeNull();
    expect(slot.queryByText("5 hour")).toBeNull();
  });

  it("renders a Claude account with no observed windows as empty 5H and 7D slots", async () => {
    const slot = render([account({ limitWindows: [] })]);
    expect(await slot.findByText("person@example.com")).toBeTruthy();
    expect(slot.getByText("5H")).toBeTruthy();
    expect(slot.getByText("7D")).toBeTruthy();
    expect(slot.queryByText("LIMIT")).toBeNull();
    expect(slot.getAllByText("—")).toHaveLength(3);
    fireEvent.click(
      await slot.findByRole("button", {
        name: "Open person@example.com details",
      }),
    );
    expect(await slot.findByText("5 hour")).toBeTruthy();
    expect(slot.getByText("7 day")).toBeTruthy();
    expect(slot.queryByText("No usage limits observed yet.")).toBeNull();
  });

  it("dates an exhausted account by its refused window, not one past the threshold", async () => {
    const slot = render([
      account({
        status: "exhausted",
        limitWindows: [
          claudeWindow("primary", 1, {
            status: "rejected",
            resetAt: Date.now() + 2 * 60 * 60 * 1_000,
          }),
          claudeWindow("secondary", 0.99, {
            status: "allowed",
            resetAt: Date.now() + 6 * 24 * 60 * 60 * 1_000,
          }),
        ],
      }),
    ]);
    expect(await slot.findByText("Exhausted · resets in 2h 0m")).toBeTruthy();
  });

  it("renders only the windows a Codex account reports and no Fable slot", async () => {
    const blockingResetAt = Date.now() + 6 * 24 * 60 * 60 * 1_000;
    const slot = render([
      account({
        id: "22222222-2222-4222-8222-222222222222",
        provider: "codex",
        label: "pro@example.com",
        codexAccountId: "chatgpt-account",
        status: "exhausted",
        limitWindows: [
          {
            slot: "primary",
            windowMinutes: 10_080,
            utilization: 1,
            resetAt: blockingResetAt,
            status: "rejected",
            observedAt: 1,
            source: "usage",
          },
        ],
      }),
    ]);
    expect(await slot.findByText("pro@example.com")).toBeTruthy();
    expect(slot.getByText("7D")).toBeTruthy();
    expect(slot.getByText("100%")).toBeTruthy();
    expect(slot.queryByText("5H")).toBeNull();
    expect(slot.queryByText("FABLE")).toBeNull();
    expect(
      slot.getByText(
        `Exhausted · resets ${new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" }).format(blockingResetAt)}`,
      ),
    ).toBeTruthy();
    fireEvent.click(await slot.findByRole("button", { name: "Open pro@example.com details" }));
    expect(await slot.findByText("Weekly")).toBeTruthy();
    expect(slot.queryByText("5 hour")).toBeNull();
    expect(slot.queryByText("7 day")).toBeNull();
  });

  it.each([
    {
      action: "Disable",
      method: "account.disable",
      input: { id: account().id },
    },
    {
      action: "Refresh usage",
      method: "account.refreshUsage",
      input: { accountId: account().id },
    },
  ])("dispatches $action to its RPC contract", async ({ action, method, input }) => {
    const slot = render([account()], {
      [method]: () => ({ account: null }),
    });
    openMenu(await slot.findByRole("button", { name: "person@example.com actions" }));
    fireEvent.click(await slot.findByText(action));
    expect(slot.rpcCalls).toContainEqual({ method, input });
  });

  it("confirms Remove before dispatching its RPC contract", async () => {
    const slot = render([account()], {
      "account.remove": () => ({ removed: true }),
    });
    openMenu(await slot.findByRole("button", { name: "person@example.com actions" }));
    fireEvent.click(await slot.findByText("Remove"));
    expect(await slot.findByText("Remove person@example.com?")).toBeTruthy();
    expect(slot.rpcCalls.some((call) => call.method === "account.remove")).toBe(false);
    fireEvent.click(slot.getByRole("button", { name: "Remove" }));
    expect(slot.rpcCalls).toContainEqual({
      method: "account.remove",
      input: { id: account().id },
    });
  });

  it("opens the correct provider sign-in flow from each Add account menu", async () => {
    const slot = render([], {
      "login.start": () => ({
        sessionId: "22222222-2222-4222-8222-222222222222",
        authorizeUrl: "https://claude.ai/oauth/authorize",
      }),
      "codexLogin.start": () => ({
        sessionId: "33333333-3333-4333-8333-333333333333",
        verificationUri: "https://auth.openai.com/codex/device",
        userCode: "ABCD-1234",
        expiresAt: Date.now() + 600_000,
        intervalMs: 60_000,
      }),
    });
    const addButtons = await slot.findAllByRole("button", {
      name: "Add account",
    });
    openMenu(addButtons[0]!);
    fireEvent.click(await slot.findByText("Sign in to Claude", { selector: "span.block" }));
    expect(await slot.findByLabelText("Claude authorization code")).toBeTruthy();
    fireEvent.click(slot.getByRole("button", { name: "Close" }));
    openMenu(addButtons[1]!);
    fireEvent.click(await slot.findByText("Sign in to Codex", { selector: "span.block" }));
    expect((await slot.findByLabelText("Codex user code")).textContent).toContain("ABCD-1234");
  });

  it("signs an existing account in again in place and completes into it", async () => {
    const slot = render([account({ label: "Reserve", enabled: false })], {
      "login.start": () => ({
        sessionId: "22222222-2222-4222-8222-222222222222",
        authorizeUrl: "https://claude.ai/oauth/authorize?state=state",
      }),
      "login.complete": () => account({ label: "Reserve", enabled: false }),
    });
    openMenu(await slot.findByRole("button", { name: "Reserve actions" }));
    fireEvent.click(await slot.findByText("Sign in again…"));
    expect(await slot.findByRole("dialog", { name: "Sign in again to Reserve" })).toBeTruthy();
    expect(slot.rpcCalls).toContainEqual({
      method: "login.start",
      input: { kind: "relogin", accountId: account().id },
    });
    fireEvent.change(slot.getByLabelText("Claude authorization code"), {
      target: { value: "code#state" },
    });
    fireEvent.click(slot.getByRole("button", { name: "Complete" }));
    expect(await slot.findByText("Signed in again to Reserve")).toBeTruthy();
    expect(slot.queryByRole("button", { name: "Add another" })).toBeNull();
  });

  it("shows a refused Claude re-login inside the sign-in dialog", async () => {
    const refusal = "This login is for spouse@example.com, not person@example.com.";
    const slot = render([account()], {
      "login.start": () => ({
        sessionId: "22222222-2222-4222-8222-222222222222",
        authorizeUrl: "https://claude.ai/oauth/authorize?state=state",
      }),
      "login.complete": () => {
        throw new Error(refusal);
      },
    });
    openMenu(await slot.findByRole("button", { name: "person@example.com actions" }));
    fireEvent.click(await slot.findByText("Sign in again…"));
    fireEvent.change(await slot.findByLabelText("Claude authorization code"), {
      target: { value: "code#state" },
    });
    fireEvent.click(slot.getByRole("button", { name: "Complete" }));
    const dialog = await slot.findByRole("dialog", {
      name: "Sign in again to person@example.com",
    });
    await waitFor(() => expect(dialog.textContent).toContain(refusal));
    expect(slot.getByRole("button", { name: "Complete" }).hasAttribute("disabled")).toBe(true);
    expect(slot.getByRole("button", { name: "Start again" })).toBeTruthy();
  });

  it("persists provider routing from the section switch", async () => {
    const slot = render([account()], {
      "routing.set": () => ({ provider: "claude", enabled: false }),
    });
    fireEvent.click(await slot.findByRole("switch", { name: "Route Claude threads" }));
    await waitFor(() =>
      expect(slot.rpcCalls).toContainEqual({
        method: "routing.set",
        input: { provider: "claude", enabled: false },
      }),
    );
  });

  it("saves Account selection and re-reads status for the new Active account", async () => {
    const slot = render([account()], {
      "config.set": () => config({ accountSelection: "first" }),
    });
    const trigger = await slot.findByRole("combobox", { name: "Account selection" });
    await waitFor(() => expect(trigger.hasAttribute("data-disabled")).toBe(false));
    const statusReads = () => slot.rpcCalls.filter((call) => call.method === "status.get").length;
    const readsBefore = statusReads();
    fireEvent.pointerDown(trigger, { button: 0, pointerType: "mouse" });
    fireEvent.keyDown(trigger, { key: "Enter" });
    fireEvent.click(await slot.findByRole("option", { name: "Back to first" }));
    await waitFor(() =>
      expect(slot.rpcCalls).toContainEqual({
        method: "config.set",
        input: { accountSelection: "first" },
      }),
    );
    await waitFor(() => expect(statusReads()).toBeGreaterThan(readsBefore));
    expect(await slot.findByText(/Always start on the highest account/u)).toBeTruthy();
  });

  it("re-reads status for Active badges when the selection changes elsewhere", async () => {
    let selection: AccountPoolConfig["accountSelection"] = "first";
    const second = {
      id: "22222222-2222-4222-8222-222222222222",
      label: "backup@example.com",
      email: "backup@example.com",
    };
    const slot = render([], {
      "config.get": () => config({ accountSelection: selection }),
      "status.get": () =>
        status([
          account({ active: selection === "first" }),
          account({ ...second, active: selection === "spread" }),
        ]),
    });
    expect(await slot.findAllByText("Active")).toHaveLength(1);
    const readsBefore = slot.rpcCalls.filter((call) => call.method === "status.get").length;
    selection = "spread";
    await slot.emitRealtime("config-changed", {});
    await waitFor(() =>
      expect(slot.rpcCalls.filter((call) => call.method === "status.get").length).toBe(
        readsBefore + 1,
      ),
    );
    await waitFor(() => expect(slot.getAllByText("Active")).toHaveLength(1));
  });

  it("ends on the follow-up read's status when an event arrives during a read", async () => {
    const reads = [deferred<PoolStatus>(), deferred<PoolStatus>()];
    let call = 0;
    const slot = render([], { "status.get": () => reads[call++]!.promise });
    await slot.emitRealtime("accounts-changed", {});
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(call).toBe(1);
    reads[0]!.resolve(status([account({ limitWindows: [claudeWindow("primary", 0.21)] })]));
    await waitFor(() => expect(call).toBe(2));
    reads[1]!.resolve(status([account({ limitWindows: [claudeWindow("primary", 0.6)] })]));
    expect(await slot.findByText("60%")).toBeTruthy();
    expect(slot.queryByText("21%")).toBeNull();
    const cached = JSON.parse(
      window.localStorage.getItem(STATUS_CACHE_KEY) ?? "null",
    ) as PoolStatus;
    expect(cached.accounts[0]?.limitWindows[0]?.utilization).toBe(0.6);
  });

  it("clears a failed read's error when the follow-up read succeeds", async () => {
    const reads = [deferred<PoolStatus>(), deferred<PoolStatus>()];
    let call = 0;
    const slot = render([], { "status.get": () => reads[call++]!.promise });
    await slot.emitRealtime("accounts-changed", {});
    reads[0]!.reject(new Error("first read failed"));
    await waitFor(() => expect(call).toBe(2));
    reads[1]!.resolve(status());
    expect(await slot.findByText("person@example.com")).toBeTruthy();
    expect(slot.queryByText(/first read failed/u)).toBeNull();
  });

  it("never lets a closed page's late status read replace the saved status", async () => {
    const stale = deferred<PoolStatus>();
    const first = render([], { "status.get": () => stale.promise });
    first.unmount();
    const second = render([account({ label: "New" })]);
    expect(await second.findByText("New")).toBeTruthy();
    stale.resolve(status([account({ label: "Old" })]));
    await new Promise((resolve) => setTimeout(resolve, 50));
    const cached = JSON.parse(
      window.localStorage.getItem(STATUS_CACHE_KEY) ?? "null",
    ) as PoolStatus;
    expect(cached.accounts[0]?.label).toBe("New");
  });

  it("drops a pending refresh when the page closes", async () => {
    const slot = render();
    expect(await slot.findByText("person@example.com")).toBeTruthy();
    const statusReads = () => slot.rpcCalls.filter((call) => call.method === "status.get").length;
    const readsBefore = statusReads();
    await slot.emitRealtime("accounts-changed", {});
    slot.unmount();
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(statusReads()).toBe(readsBefore);
  });

  it("re-reads status when the window regains focus", async () => {
    const slot = render();
    expect(await slot.findByText("person@example.com")).toBeTruthy();
    const statusReads = () => slot.rpcCalls.filter((call) => call.method === "status.get").length;
    const readsBefore = statusReads();
    window.dispatchEvent(new Event("focus"));
    await waitFor(() => expect(statusReads()).toBe(readsBefore + 1));
  });

  it("re-reads status every 30 seconds while the page is visible, and not while hidden", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    try {
      const slot = render();
      expect(await slot.findByText("person@example.com")).toBeTruthy();
      const statusReads = () => slot.rpcCalls.filter((call) => call.method === "status.get").length;
      const readsBefore = statusReads();
      await vi.advanceTimersByTimeAsync(30_200);
      await waitFor(() => expect(statusReads()).toBe(readsBefore + 1));
      visibility.mockReturnValue("hidden");
      await vi.advanceTimersByTimeAsync(60_400);
      expect(statusReads()).toBe(readsBefore + 1);
    } finally {
      visibility.mockRestore();
      vi.useRealTimers();
    }
  });

  it("lets a 31-second status read finish while the 30-second poll waits for it", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    try {
      const slot = render([], {
        "status.get": () =>
          new Promise<PoolStatus>((resolve) => {
            setTimeout(() => resolve(status([account({ label: "Slow" })])), 31_000);
          }),
      });
      const statusReads = () => slot.rpcCalls.filter((call) => call.method === "status.get").length;
      await vi.advanceTimersByTimeAsync(30_500);
      expect(statusReads()).toBe(1);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(await slot.findByText("Slow")).toBeTruthy();
      const cached = JSON.parse(
        window.localStorage.getItem(STATUS_CACHE_KEY) ?? "null",
      ) as PoolStatus | null;
      expect(cached?.accounts[0]?.label).toBe("Slow");
      await vi.advanceTimersByTimeAsync(92_000);
      expect(slot.getByText("Slow")).toBeTruthy();
    } finally {
      visibility.mockRestore();
      vi.useRealTimers();
    }
  });

  it("queues one follow-up read behind a read in flight when events arrive", async () => {
    const reads = [deferred<PoolStatus>(), deferred<PoolStatus>(), deferred<PoolStatus>()];
    let call = 0;
    const slot = render([], { "status.get": () => reads[call++]!.promise });
    await slot.emitRealtime("accounts-changed", {});
    await slot.emitRealtime("config-changed", {});
    window.dispatchEvent(new Event("focus"));
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(call).toBe(1);
    reads[0]!.resolve(status([account({ label: "First" })]));
    expect(await slot.findByText("First")).toBeTruthy();
    await waitFor(() => expect(call).toBe(2));
    reads[1]!.resolve(status([account({ label: "Second" })]));
    expect(await slot.findByText("Second")).toBeTruthy();
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(call).toBe(2);
  });

  it("starts no status read for a save that finishes after the page closes", async () => {
    const saved = deferred<AccountPoolConfig>();
    const slot = render([account()], { "config.set": () => saved.promise });
    const trigger = await slot.findByRole("combobox", { name: "Account selection" });
    await waitFor(() => expect(trigger.hasAttribute("data-disabled")).toBe(false));
    fireEvent.pointerDown(trigger, { button: 0, pointerType: "mouse" });
    fireEvent.keyDown(trigger, { key: "Enter" });
    fireEvent.click(await slot.findByRole("option", { name: "Back to first" }));
    await waitFor(() =>
      expect(slot.rpcCalls.some((call) => call.method === "config.set")).toBe(true),
    );
    const statusReads = () => slot.rpcCalls.filter((call) => call.method === "status.get").length;
    const readsBefore = statusReads();
    slot.unmount();
    saved.resolve(config({ accountSelection: "first" }));
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(statusReads()).toBe(readsBefore);
  });

  it("skips polling while the connection is down and reads once when it returns", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    try {
      const slot = render([account()], {}, undefined, "connected");
      expect(await slot.findByText("person@example.com")).toBeTruthy();
      const statusReads = () => slot.rpcCalls.filter((call) => call.method === "status.get").length;
      const readsBefore = statusReads();
      await slot.setRealtimeConnectionState("reconnecting");
      await vi.advanceTimersByTimeAsync(60_400);
      window.dispatchEvent(new Event("focus"));
      await vi.advanceTimersByTimeAsync(400);
      expect(statusReads()).toBe(readsBefore);
      await slot.setRealtimeConnectionState("connected");
      await vi.advanceTimersByTimeAsync(400);
      expect(statusReads()).toBe(readsBefore + 1);
    } finally {
      visibility.mockRestore();
      vi.useRealTimers();
    }
  });

  it("skips polling while the browser is offline and reads once when it is back online", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    const online = vi.spyOn(navigator, "onLine", "get").mockReturnValue(true);
    try {
      const slot = render();
      expect(await slot.findByText("person@example.com")).toBeTruthy();
      const statusReads = () => slot.rpcCalls.filter((call) => call.method === "status.get").length;
      const readsBefore = statusReads();
      online.mockReturnValue(false);
      await vi.advanceTimersByTimeAsync(60_400);
      expect(statusReads()).toBe(readsBefore);
      online.mockReturnValue(true);
      window.dispatchEvent(new Event("online"));
      await vi.advanceTimersByTimeAsync(400);
      expect(statusReads()).toBe(readsBefore + 1);
    } finally {
      online.mockRestore();
      visibility.mockRestore();
      vi.useRealTimers();
    }
  });

  it("reads status once for one local selection save", async () => {
    const slot = render([account()], {
      "config.set": () => config({ accountSelection: "first" }),
    });
    const trigger = await slot.findByRole("combobox", { name: "Account selection" });
    await waitFor(() => expect(trigger.hasAttribute("data-disabled")).toBe(false));
    const statusReads = () => slot.rpcCalls.filter((call) => call.method === "status.get").length;
    const readsBefore = statusReads();
    fireEvent.pointerDown(trigger, { button: 0, pointerType: "mouse" });
    fireEvent.keyDown(trigger, { key: "Enter" });
    fireEvent.click(await slot.findByRole("option", { name: "Back to first" }));
    await waitFor(() =>
      expect(slot.rpcCalls).toContainEqual({
        method: "config.set",
        input: { accountSelection: "first" },
      }),
    );
    // The server announces the save to every window, this one included.
    await slot.emitRealtime("config-changed", {});
    await slot.emitRealtime("accounts-changed", {});
    await waitFor(() => expect(statusReads()).toBe(readsBefore + 1));
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(statusReads()).toBe(readsBefore + 1);
  });

  it("keeps rows from a status cache written before Active existed", async () => {
    const legacy = status([account()]);
    window.localStorage.setItem(
      STATUS_CACHE_KEY,
      JSON.stringify({
        ...legacy,
        accounts: legacy.accounts.map(({ active: _active, ...rest }) => rest),
      }),
    );
    const live = deferred<PoolStatus>();
    const slot = render([], { "status.get": () => live.promise });
    expect(slot.getByText("person@example.com")).toBeTruthy();
    expect(slot.queryByText("Active")).toBeNull();
    live.resolve(status([account({ active: true })]));
    expect(await slot.findByText("Active")).toBeTruthy();
  });

  it("keeps an invalid threshold draft and its error when the selection saves", async () => {
    const slot = render([account()], {
      "config.set": () => config({ accountSelection: "first" }),
    });
    fireEvent.click(await slot.findByRole("button", { name: "Advanced" }));
    const threshold = await slot.findByLabelText("Quota switch threshold");
    if (!(threshold instanceof HTMLInputElement)) throw new Error("Expected an input.");
    await waitFor(() => expect(threshold.value).toBe("98"));
    fireEvent.change(threshold, { target: { value: "101" } });
    fireEvent.blur(threshold);
    expect(await slot.findByText("Enter a percent greater than 0 and at most 100.")).toBeTruthy();
    const trigger = slot.getByRole("combobox", { name: "Account selection" });
    fireEvent.pointerDown(trigger, { button: 0, pointerType: "mouse" });
    fireEvent.keyDown(trigger, { key: "Enter" });
    fireEvent.click(await slot.findByRole("option", { name: "Back to first" }));
    await waitFor(() =>
      expect(slot.rpcCalls).toContainEqual({
        method: "config.set",
        input: { accountSelection: "first" },
      }),
    );
    await waitFor(() => expect(trigger.hasAttribute("data-disabled")).toBe(false));
    expect(threshold.value).toBe("101");
    expect(slot.getByText("Enter a percent greater than 0 and at most 100.")).toBeTruthy();
  });

  it("locks the account selection while an Advanced field saves", async () => {
    const save = deferred<AccountPoolConfig>();
    const slot = render([account()], { "config.set": () => save.promise });
    fireEvent.click(await slot.findByRole("button", { name: "Advanced" }));
    const threshold = await slot.findByLabelText("Quota switch threshold");
    if (!(threshold instanceof HTMLInputElement)) throw new Error("Expected an input.");
    await waitFor(() => expect(threshold.value).toBe("98"));
    fireEvent.change(threshold, { target: { value: "90" } });
    fireEvent.blur(threshold);
    const trigger = slot.getByRole("combobox", { name: "Account selection" });
    await waitFor(() => expect(trigger.hasAttribute("data-disabled")).toBe(true));
    await act(async () => save.resolve(config({ switchThreshold: 0.9 })));
    await waitFor(() => expect(trigger.hasAttribute("data-disabled")).toBe(false));
  });

  it("marks the active account and labels a Max 20x tier as Ultra", async () => {
    const slot = render([
      account({ active: true, rateLimitTier: "default_claude_max_20x", subscriptionType: "max" }),
      account({
        id: "22222222-2222-4222-8222-222222222222",
        label: "backup@example.com",
        email: "backup@example.com",
        active: false,
      }),
    ]);
    expect(await slot.findByText("Ultra")).toBeTruthy();
    expect(slot.getAllByText("Active")).toHaveLength(1);
    expect(slot.getAllByText("Max")).toHaveLength(1);
  });

  it("edits Advanced config fields and shows URL validation inline", async () => {
    const nextConfig = config({
      anthropicUpstreamBaseUrl: "https://proxy.example.com",
    });
    const slot = render([account()], {
      "config.set": () => nextConfig,
    });
    fireEvent.click(await slot.findByRole("button", { name: "Advanced" }));
    const anthropic = await slot.findByLabelText("Anthropic upstream base URL");
    if (!(anthropic instanceof HTMLInputElement)) {
      throw new Error("Expected the Anthropic config field to be an input.");
    }
    await waitFor(() => expect(anthropic.value).toBe("https://api.anthropic.com"));
    expect(slot.getByLabelText("Codex upstream base URL")).toBeTruthy();
    expect(slot.getByLabelText("Quota switch threshold")).toBeTruthy();

    fireEvent.change(anthropic, { target: { value: "ftp://invalid.example" } });
    fireEvent.blur(anthropic);
    expect(await slot.findByText("Must be an HTTP or HTTPS URL.")).toBeTruthy();
    expect(slot.rpcCalls.some((call) => call.method === "config.set")).toBe(false);

    fireEvent.change(anthropic, {
      target: { value: "https://proxy.example.com" },
    });
    fireEvent.blur(anthropic);
    await waitFor(() =>
      expect(slot.rpcCalls).toContainEqual({
        method: "config.set",
        input: { anthropicUpstreamBaseUrl: "https://proxy.example.com" },
      }),
    );
  });

  it("shows every observed family bucket in the detail dialog", async () => {
    const fable = {
      utilization: 0.91,
      resetAt: Date.now() + 3_600_000,
      status: null,
      observedAt: 1,
      source: "usage" as const,
    };
    const slot = render([
      account({
        familyWeekly: {
          fable,
          sonnet: null,
          opus: { ...fable, utilization: 0.2 },
          haiku: null,
          other: null,
        },
      }),
    ]);
    fireEvent.click(
      await slot.findByRole("button", {
        name: "Open person@example.com details",
      }),
    );
    expect(await slot.findByText("Fable 7 day")).toBeTruthy();
    expect(slot.getByText("Opus 7 day")).toBeTruthy();
  });

  it("shows the email beside a display-name label in the row and detail dialog", async () => {
    const slot = render([
      account({ label: "Person Example", email: "person@example.com" }),
      account({
        id: "22222222-2222-4222-8222-222222222222",
        label: "Claude API key",
        email: null,
      }),
    ]);
    expect(await slot.findByText("Person Example")).toBeTruthy();
    expect(slot.getAllByText("person@example.com")).toHaveLength(1);
    fireEvent.click(slot.getByRole("button", { name: "Open Person Example details" }));
    expect(await slot.findByText("Email")).toBeTruthy();
    expect(slot.getAllByText("person@example.com")).toHaveLength(2);
  });

  function codexLoginStart() {
    return {
      sessionId: "33333333-3333-4333-8333-333333333333",
      verificationUri: "https://auth.openai.com/codex/device",
      userCode: "ABCD-1234",
      expiresAt: Date.now() + 600_000,
      intervalMs: 60_000,
    };
  }

  function mockCompactViewport(matches: boolean) {
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: query === "(max-width: 767px)" && matches,
      media: query,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    }));
  }

  it("names the sign-in dialog once and keeps the step instructions", async () => {
    const slot = render([], { "codexLogin.start": codexLoginStart });
    fireEvent.click(await slot.findByRole("button", { name: "Sign in to Codex" }));
    const dialog = await slot.findByRole("dialog", {
      name: "Sign in to Codex",
    });
    expect(slot.getAllByRole("heading", { name: "Sign in to Codex" })).toHaveLength(1);
    expect(dialog.textContent).toContain(
      "Open the verification page, sign in to ChatGPT, and enter this code.",
    );
    expect((await slot.findByLabelText("Codex user code")).textContent).toContain("ABCD-1234");
    expect(slot.queryByRole("button", { name: "Cancel" })).toBeNull();
  });

  it.each([false, true])(
    "cancels the pending sign-in from the header close with compact viewport %s",
    async (compact) => {
      mockCompactViewport(compact);
      const slot = render([], {
        "codexLogin.start": codexLoginStart,
        "codexLogin.poll": () => ({ status: "pending" }),
        "codexLogin.cancel": () => ({ cancelled: true }),
      });
      fireEvent.click(await slot.findByRole("button", { name: "Sign in to Codex" }));
      await slot.findByRole("dialog", { name: "Sign in to Codex" });
      fireEvent.click(slot.getByRole("button", { name: "Close" }));
      await waitFor(() =>
        expect(slot.rpcCalls).toContainEqual({
          method: "codexLogin.cancel",
          input: { sessionId: codexLoginStart().sessionId },
        }),
      );
      await waitFor(() =>
        expect(slot.queryByRole("dialog", { name: "Sign in to Codex" })).toBe(null),
      );
      const polls = () => slot.rpcCalls.filter((call) => call.method === "codexLogin.poll").length;
      const settled = polls();
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(polls()).toBe(settled);
    },
  );

  it("does not claim success when copying the device code fails", async () => {
    const copy = deferred<boolean>();
    const slot = render([], { "codexLogin.start": codexLoginStart }, () => copy.promise);
    fireEvent.click(await slot.findByRole("button", { name: "Sign in to Codex" }));
    const button = await slot.findByRole("button", {
      name: "Copy Codex sign-in code",
    });
    fireEvent.click(button);
    expect(slot.inspection.experimental_clipboardWrites).toEqual([{ text: "ABCD-1234" }]);
    await act(async () => copy.resolve(false));
    expect(window.getSelection()?.toString()).toBe("ABCD-1234");
    expect(slot.queryByText("Sign-in code copied")).toBeNull();
    expect(button.querySelector('[data-icon="Check"]')).toBeNull();
  });

  it("does not claim success when copying the authorization URL fails", async () => {
    const copy = deferred<boolean>();
    const slot = render([], { "codexLogin.start": codexLoginStart }, () => copy.promise);
    fireEvent.click(await slot.findByRole("button", { name: "Sign in to Codex" }));
    const button = await slot.findByRole("button", {
      name: "Copy Codex authorization URL",
    });
    fireEvent.click(button);
    expect(slot.inspection.experimental_clipboardWrites).toEqual([
      { text: "https://auth.openai.com/codex/device" },
    ]);
    await act(async () => copy.resolve(false));
    const input = slot.getByRole("textbox", {
      name: "Codex authorization URL",
    }) as HTMLInputElement;
    expect(input.selectionStart).toBe(0);
    expect(input.selectionEnd).toBe(input.value.length);
    expect(button.textContent).not.toContain("Copied");
    expect(slot.queryByText("Authorization URL copied")).toBeNull();
  });

  it("keeps polling and the close action working after copying the code", async () => {
    const copy = deferred<boolean>();
    const slot = render(
      [],
      {
        "codexLogin.start": codexLoginStart,
        "codexLogin.poll": () => ({ status: "pending" }),
        "codexLogin.cancel": () => ({ cancelled: true }),
      },
      () => copy.promise,
    );
    fireEvent.click(await slot.findByRole("button", { name: "Sign in to Codex" }));
    fireEvent.click(await slot.findByRole("button", { name: "Copy Codex sign-in code" }));
    expect(slot.inspection.experimental_clipboardWrites).toEqual([{ text: "ABCD-1234" }]);
    await act(async () => copy.resolve(true));
    expect((await slot.findByRole("dialog", { name: "Sign in to Codex" })).textContent).toContain(
      "Waiting for you to authorize",
    );
    fireEvent.click(slot.getByRole("button", { name: "Close" }));
    await waitFor(() =>
      expect(slot.rpcCalls).toContainEqual({
        method: "codexLogin.cancel",
        input: { sessionId: codexLoginStart().sessionId },
      }),
    );
  });

  it("retries a Codex poll that cannot reach bb and says so in the dialog", async () => {
    let polls = 0;
    const slot = render([], {
      "codexLogin.start": () => ({ ...codexLoginStart(), intervalMs: 1 }),
      "codexLogin.poll": () => {
        polls += 1;
        if (polls === 1) throw new Error("Failed to fetch");
        return { status: "pending" };
      },
      "codexLogin.cancel": () => ({ cancelled: true }),
    });
    fireEvent.click(await slot.findByRole("button", { name: "Sign in to Codex" }));
    const dialog = await slot.findByRole("dialog", { name: "Sign in to Codex" });
    await waitFor(() => expect(dialog.textContent).toContain("Retrying in"));
    await waitFor(() => expect(polls).toBeGreaterThanOrEqual(2));
    await waitFor(() => expect(dialog.textContent).not.toContain("Retrying in"));
    expect(dialog.textContent).toContain("Waiting for you to authorize");
  });

  it("keeps a background status failure out of the sign-in dialog", async () => {
    let statusCalls = 0;
    const slot = render([account()], {
      "status.get": () => {
        statusCalls += 1;
        if (statusCalls > 1) throw new Error("status unavailable");
        return status([account()]);
      },
      "login.start": () => ({
        sessionId: "22222222-2222-4222-8222-222222222222",
        authorizeUrl: "https://claude.ai/oauth/authorize?state=state",
      }),
    });
    await slot.findByRole("button", { name: "Open person@example.com details" });
    openMenu(await slot.findByRole("button", { name: "person@example.com actions" }));
    fireEvent.click(await slot.findByText("Sign in again…"));
    fireEvent.change(await slot.findByLabelText("Claude authorization code"), {
      target: { value: "code#state" },
    });
    // Starting sign-in refreshes status, which now fails in the background.
    await waitFor(() => expect(statusCalls).toBeGreaterThanOrEqual(2));
    expect(slot.getByRole("button", { name: "Complete" }).hasAttribute("disabled")).toBe(false);
    const dialog = slot.getByRole("dialog", { name: "Sign in again to person@example.com" });
    expect(dialog.textContent).not.toContain("status unavailable");
  });

  it("edits the switch threshold as a percent and stores a fraction", async () => {
    const slot = render([account()], { "config.set": () => config({ switchThreshold: 0.9 }) });
    fireEvent.click(await slot.findByRole("button", { name: "Advanced" }));
    const threshold = await slot.findByLabelText("Quota switch threshold");
    if (!(threshold instanceof HTMLInputElement)) throw new Error("Expected an input.");
    await waitFor(() => expect(threshold.value).toBe("98"));
    fireEvent.change(threshold, { target: { value: "150" } });
    fireEvent.blur(threshold);
    expect(await slot.findByText("Enter a percent greater than 0 and at most 100.")).toBeTruthy();
    fireEvent.change(threshold, { target: { value: "90" } });
    fireEvent.blur(threshold);
    await waitFor(() =>
      expect(slot.rpcCalls).toContainEqual({
        method: "config.set",
        input: { switchThreshold: 0.9 },
      }),
    );
  });

  it("submits the priority dialog with Enter", async () => {
    const slot = render([account()], { "account.setPriority": () => null });
    openMenu(await slot.findByRole("button", { name: "person@example.com actions" }));
    fireEvent.click(await slot.findByText("Set priority…"));
    const input = await slot.findByLabelText("Account priority");
    fireEvent.change(input, { target: { value: "5" } });
    const form = input.closest("form");
    if (form === null) throw new Error("Expected the priority field inside a form.");
    fireEvent.submit(form);
    await waitFor(() =>
      expect(slot.rpcCalls).toContainEqual({
        method: "account.setPriority",
        input: { accountId: account().id, priority: 5 },
      }),
    );
  });

  it("offers a fresh Codex login after device-code polling fails", async () => {
    let starts = 0;
    const slot = render([], {
      "codexLogin.start": () => {
        starts += 1;
        return {
          sessionId: "33333333-3333-4333-8333-333333333333",
          verificationUri: "https://auth.openai.com/codex/device",
          userCode: "ABCD-1234",
          expiresAt: Date.now() + 600_000,
          intervalMs: 1,
        };
      },
      "codexLogin.poll": () => ({ status: "error", message: "Code expired." }),
    });
    fireEvent.click(await slot.findByRole("button", { name: "Sign in to Codex" }));
    fireEvent.click(await slot.findByRole("button", { name: "Start again" }));
    await waitFor(() => expect(starts).toBe(2));
  });
  it.each(["claude", "codex"] as const)(
    "reorders %s accounts with the keyboard and persists the displayed order",
    async (provider) => {
      measureAccountRows();
      const first = account({ label: "First", provider });
      const second = account({
        id: "22222222-2222-4222-8222-222222222222",
        label: "Second",
        provider,
      });
      const other = account({
        id: "33333333-3333-4333-8333-333333333333",
        provider: provider === "claude" ? "codex" : "claude",
        label: "Other",
      });
      const accounts = [first, second, other];
      let finishSave = () => {};
      const slot = render(accounts, {
        "account.reorder": () =>
          new Promise<null>((resolve) => {
            finishSave = () => {
              accounts.splice(0, 2, second, first);
              resolve(null);
            };
          }),
      });
      const handle = await slot.findByRole("button", { name: "Reorder First" });
      await keyboardMove(handle);
      fireEvent.keyDown(document, { code: "Space" });
      await waitFor(() =>
        expect(slot.rpcCalls).toContainEqual({
          method: "account.reorder",
          input: { provider, accountIds: [second.id, first.id] },
        }),
      );
      const providerOrder = () =>
        slot
          .getAllByRole("button", { name: /Reorder (First|Second)/ })
          .map((button) => button.getAttribute("aria-label"));
      expect(providerOrder()).toEqual(["Reorder Second", "Reorder First"]);
      expect(handle.hasAttribute("disabled")).toBe(true);
      finishSave();
      await waitFor(() => expect(handle.hasAttribute("disabled")).toBe(false));
      expect(providerOrder()).toEqual(["Reorder Second", "Reorder First"]);
      expect(slot.getByRole("button", { name: "Reorder Other" }).hasAttribute("disabled")).toBe(
        true,
      );
    },
  );

  it("restores the displayed order and reports a rejected reorder", async () => {
    measureAccountRows();
    const slot = render(
      [
        account({ label: "First" }),
        account({
          id: "22222222-2222-4222-8222-222222222222",
          label: "Second",
        }),
      ],
      {
        "account.reorder": () => {
          throw new Error("Refresh the account list and try again.");
        },
      },
    );
    const handle = await slot.findByRole("button", { name: "Reorder First" });
    await keyboardMove(handle);
    fireEvent.keyDown(document, { code: "Space" });
    expect(await slot.findByText("Refresh the account list and try again.")).toBeTruthy();
    expect(
      slot
        .getAllByRole("button", { name: /Reorder/ })
        .map((button) => button.getAttribute("aria-label")),
    ).toEqual(["Reorder First", "Reorder Second"]);
    expect(handle.hasAttribute("disabled")).toBe(false);
  });

  it.each(["cancel", "unchanged"])("does not save a %s drag", async (action) => {
    measureAccountRows();
    const slot = render([
      account({ label: "First" }),
      account({
        id: "22222222-2222-4222-8222-222222222222",
        label: "Second",
      }),
    ]);
    const handle = await slot.findByRole("button", { name: "Reorder First" });
    await keyboardMove(handle, action === "cancel" ? "ArrowDown" : "ArrowUp");
    fireEvent.keyDown(document, {
      code: action === "cancel" ? "Escape" : "Space",
    });
    await waitFor(() => expect(handle.getAttribute("aria-pressed")).toBeNull());
    expect(slot.rpcCalls.filter((call) => call.method === "account.reorder")).toEqual([]);
    expect(
      slot
        .getAllByRole("button", { name: /Reorder/ })
        .map((button) => button.getAttribute("aria-label")),
    ).toEqual(["Reorder First", "Reorder Second"]);
  });
});
