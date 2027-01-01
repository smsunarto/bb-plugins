import { afterEach, expect, test, vi } from "vite-plus/test";
import { installDom } from "@bb-plugins/testing";
import { failedRead } from "@bb-plugins/testing/unanswered";
import { makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import type { PluginRpcResult } from "@get-bb/plugin-sdk/app";
import type { PluginRpcTestHandlers } from "@get-bb/plugin-sdk/testing/app";
import { cloudContract, sessionTag, STATUS_TAG, type Notice } from "../shared/cloud.ts";

installDom();
const { loadPluginApp, renderSlot } = await import("@get-bb/plugin-sdk/testing/app");
const { useComposer } = await import("@get-bb/plugin-sdk/app");
const { useEffect } = await import("react");
const { act, cleanup, fireEvent, render, waitFor, within } = await import("@testing-library/react");
const { toast, Toaster } = await import("sonner");
const app = await loadPluginApp(() => import("./app.tsx"));
const { CloudRowMark, CloudThreadMark } = await import("./app.tsx");

afterEach(() => {
  cleanup();
  toast.dismiss();
});

type Status = PluginRpcResult<typeof cloudContract.cloudStatus>;
type Session = NonNullable<PluginRpcResult<typeof cloudContract.synchronized>>;
type Rpc = PluginRpcTestHandlers<typeof cloudContract>;

const online: Status = {
  supported: true,
  configured: true,
  online: true,
  lastSync: 1234567,
  projectId: "prj_1",
  issue: null,
  partial: false,
  notices: [],
  serverTime: 1234567,
};
const session: Session = {
  sessionId: "devin-123abc",
  archived: false,
  state: "waiting_for_user",
  access: "eligible",
  readOnly: false,
  syncedAt: 1234567,
  incomplete: false,
  repos: ["example/repo"],
  prs: [],
  background: 0,
  deliveryUncertain: false,
  issue: null,
};
function options(overrides: Partial<Rpc> = {}) {
  const rpc: Rpc = {
    cloudStatus: () => online,
    synchronized: () => session,
    refreshCloud: () => online,
    acknowledgeDelivery: () => null,
    resolveArchive: () => null,
    ...overrides,
  };
  return { pluginId: "devin", experimental_rpcContract: cloudContract, rpc };
}
function banner(id: string) {
  const registration = app.composerCustomizations.find((c) => c.id === id)?.banners?.[0];
  if (!registration) throw new Error("Missing banner " + id);
  return registration;
}
const toggle = banner("cloud-toggle");
const synced = banner("cloud-session");
const draft = (providerId: string) => ({
  scope: { kind: "new-thread" as const, projectId: "prj_1" },
  selection: { providerId },
});
const scope = (threadId: string) => ({
  kind: "thread" as const,
  threadId,
  projectId: "prj_1",
  environmentId: null,
});
const ready = (id: string) => ({
  status: "ready" as const,
  thread: {
    ...makeThreadResponse({ id, providerId: "devin-cloud", title: "Update the tests" }),
    workEnvironmentIds: [],
  },
});
const context = {
  composer: { scope: scope("thr_a"), selection: { providerId: "devin" } },
  threads: { thr_a: ready("thr_a"), thr_b: ready("thr_b") },
};
function renderSession(rpc: Partial<Rpc> = {}) {
  return renderSlot(synced, {}, { ...context, ...options(rpc) });
}
const click = async (element: HTMLElement) => {
  await act(async () => {
    fireEvent.click(element);
  });
};

test("the Cloud mark distinguishes synced jobs from local threads without a per-row read", () => {
  expect(app.providerIcons.find((item) => item.providerId === "devin-cloud")).toBeTruthy();
  expect(app.threadRowMetadata.find((item) => item.id === "cloud")?.component).toBe(CloudRowMark);
  const slot = renderSlot({ component: CloudRowMark }, { thread: { providerId: "devin-cloud" } });
  expect(slot.getByTitle("Devin Cloud").textContent).toBe("Devin Cloud");
  expect(slot.inspection.rpcCalls).toEqual([]);
  const local = renderSlot({ component: CloudRowMark }, { thread: { providerId: "devin" } });
  expect(local.container.childElementCount).toBe(0);
});

test("the thread header explains why a reassigned job stays settled without a composer", async () => {
  let current: Session = { ...session, access: "assigned-away", readOnly: true };
  const slot = renderSlot(
    { component: CloudThreadMark },
    { threadId: "thr_a" },
    options({ synchronized: () => current }),
  );
  await slot.findByText("Reassigned");
  expect(slot.getByTitle(/Saved history only/)).toBeTruthy();
  current = session;
  await slot.behavior.experimental_invalidateRpc([sessionTag("thr_a")]);
  await waitFor(() => expect(slot.queryByText("Reassigned")).toBeNull());
  expect(slot.getByTitle("Devin Cloud")).toBeTruthy();
});

test("a provider the picker declined never looks selected and can be retried", async () => {
  const Banner = toggle.component;
  function Picker() {
    const composer = useComposer();
    useEffect(() => {
      // The SDK test composer accepts every provider. BB can reconcile back
      // to the original one or reject a selection that is no longer possible.
      const pick = vi
        .spyOn(composer, "setSelection")
        .mockResolvedValueOnce({ providerId: "devin" })
        .mockRejectedValueOnce(new Error("no longer available"));
      return () => {
        pick.mockRestore();
      };
    }, [composer]);
    return <Banner />;
  }
  const slot = renderSlot({ component: Picker }, {}, { ...options(), composer: draft("devin") });
  const button = await slot.findByRole("button", { name: "Cloud" });
  for (let i = 0; i < 2; i++) {
    await click(button);
    expect(button.getAttribute("aria-pressed")).toBe("false");
    expect(slot.getByRole("alert").textContent).toContain("Couldn’t change");
  }
  await click(button);
  expect(button.getAttribute("aria-pressed")).toBe("true");
  expect(slot.queryByRole("alert")).toBeNull();
});

test("a selected draft offers setup, then a sync retry without changing providers", async () => {
  let value: Status = {
    ...online,
    configured: false,
    online: false,
    issue: "Connect Devin Cloud",
  };
  const slot = renderSlot(
    toggle,
    {},
    {
      ...options({ cloudStatus: () => value, refreshCloud: () => (value = online) }),
      composer: draft("devin-cloud"),
    },
  );
  await click(await slot.findByRole("button", { name: "Settings" }));
  expect(slot.inspection.navigateCalls).toEqual([{ method: "experimental_toSettings" }]);
  value = { ...online, partial: true };
  await slot.behavior.experimental_invalidateRpc([STATUS_TAG]);
  await slot.findByText("Partial sync");
  await click(slot.getByRole("button", { name: "Retry" }));
  await slot.findByText("Devin Cloud online");
  expect(slot.inspection.composer.selections).toEqual([]);
  expect(slot.inspection.rpcCalls.filter((c) => c.method === "refreshCloud")).toHaveLength(1);
});

test.each(["cloudStatus", "synchronized"] as const)(
  "Retry after a failed %s read returns to loading",
  async (method) => {
    const { read, retry } = failedRead();
    const slot = renderSession({ [method]: read });
    await slot.findByRole("button", { name: "Retry" });
    await act(() => retry(slot.container));
    expect(slot.container.querySelector(".animate-pulse")).not.toBeNull();
    expect(slot.inspection.rpcCalls.filter((call) => call.method === method)).toHaveLength(2);
    expect(slot.inspection.rpcCalls.filter((call) => call.method !== method)).toHaveLength(1);
    expect(slot.inspection.rpcCalls.some((call) => call.method === "refreshCloud")).toBe(false);
  },
);

test("offline, partial and read-only states coexist, and Retry refreshes the session", async () => {
  let remote = { ...online, online: false, partial: true };
  let current = { ...session, readOnly: true, incomplete: true };
  const slot = renderSession({
    cloudStatus: () => remote,
    synchronized: () => current,
    refreshCloud: () => {
      current = session;
      return (remote = online);
    },
  });
  await slot.findByText("Offline");
  for (const label of ["Stale", "Partial sync", "Read only", "Partial history"])
    expect(slot.getByText(label)).toBeTruthy();
  expect(slot.getByText(/^Last sync /)).toBeTruthy();
  await click(slot.getByRole("button", { name: "Retry" }));
  await slot.findByText("Online");
  await waitFor(() => expect(slot.queryByText("Read only")).toBeNull());
  expect(slot.queryByText("Retry")).toBeNull();
});

test("reassignment retains history without write or retry actions, revocation drops links", async () => {
  let current: Session = { ...session, access: "unverified", readOnly: true };
  const slot = renderSession({ synchronized: () => current });
  await slot.findByText("Access unverified");
  expect(slot.getByText("Read only")).toBeTruthy();
  expect(slot.getByText("Retry")).toBeTruthy();
  current = { ...current, access: "assigned-away", deliveryUncertain: true };
  await slot.behavior.experimental_invalidateRpc([sessionTag("thr_a")]);
  await slot.findByText("Reassigned");
  expect(slot.inspection.composer.inputLocked).toBe(false);
  expect(slot.getByText("Saved history only")).toBeTruthy();
  expect(slot.queryByRole("button")).toBeNull();
  current = { ...current, access: "revoked" };
  await slot.behavior.experimental_invalidateRpc([sessionTag("thr_a")]);
  await slot.findByText("Devin Cloud session unavailable");
  expect(slot.queryByRole("link")).toBeNull();
  expect(slot.queryByText("example/repo")).toBeNull();
});

test("only a confirmed delivery check removes the warning and pending clicks are guarded", async () => {
  let finish!: (result: null) => void;
  let uncertain = true;
  const slot = renderSlot(
    synced,
    {},
    {
      ...context,
      composer: { ...context.composer, selection: { providerId: "devin-cloud" } },
      ...options({
        synchronized: () => ({ ...session, deliveryUncertain: uncertain }),
        acknowledgeDelivery: () =>
          new Promise((resolve) => {
            finish = resolve;
          }),
      }),
    },
  );
  const check = await slot.findByRole("button", { name: "Checked" });
  await waitFor(() => expect(slot.inspection.composer.inputLocked).toBe(true));
  await click(check);
  await waitFor(() => expect(check.hasAttribute("disabled")).toBe(true));
  await click(check);
  expect(slot.inspection.rpcCalls.filter((c) => c.method === "acknowledgeDelivery")).toEqual([
    { method: "acknowledgeDelivery", input: { threadId: "thr_a" } },
  ]);
  uncertain = false;
  await act(async () => finish(null));
  await slot.behavior.experimental_invalidateRpc([sessionTag("thr_a")]);
  await waitFor(() => expect(slot.queryByText("Checked")).toBeNull());
  await waitFor(() => expect(slot.inspection.composer.inputLocked).toBe(false));
});

const waiting: Notice = {
  operationId: "op_a",
  threadId: "thr_a",
  deadline: online.serverTime + 10_000,
  notice: "Archiving puts this job and all running children to sleep. Includes 3 children.",
  phase: "waiting",
  error: null,
};

function renderOverlay(notice: Notice, resolveArchive: Rpc["resolveArchive"] = () => null) {
  const overlay = app.appOverlays.find((o) => o.id === "archive-notices");
  if (!overlay) throw new Error("Missing archive overlay");
  let value: Status = { ...online, notices: [notice] };
  const toaster = render(<Toaster theme="light" />);
  const slot = renderSlot(
    overlay,
    {},
    {
      ...options({ cloudStatus: () => value, resolveArchive }),
      threads: context.threads,
    },
  );
  return {
    slot,
    actions: () =>
      slot.inspection.rpcCalls
        .filter((call) => call.method === "resolveArchive")
        .map((call) => call.input),
    toastView: within(toaster.container),
    async update(notices: Notice[], serverTime = online.serverTime) {
      value = { ...value, notices, serverTime };
      await slot.behavior.experimental_invalidateRpc([STATUS_TAG]);
    },
  };
}

test.each([
  ["Keep open", "dismiss"],
  ["Settle again", "retry"],
])("a changed tree requires Review before %s", async (choice, action) => {
  const { toastView, actions, slot } = renderOverlay({
    ...waiting,
    phase: "conflict",
    error: "A child changed.",
  });
  await click(await toastView.findByRole("button", { name: "Review" }));
  const dialog = await slot.findByRole("alertdialog");
  expect(dialog.textContent).toContain("all running children to sleep");
  expect(actions()).toEqual([]);
  fireEvent.keyDown(dialog, { key: "Escape" });
  await waitFor(() => expect(slot.queryByRole("alertdialog")).toBeNull());
  expect(actions()).toEqual([]);
  await click(toastView.getByRole("button", { name: "Review" }));
  await click(slot.getByRole("button", { name: choice }));
  expect(actions()).toEqual([{ action, operationId: "op_a" }]);
});

test("an interrupted Undo keeps the same action available to retry", async () => {
  let calls = 0;
  const { toastView, actions } = renderOverlay(waiting, () => {
    if (++calls === 1) throw new Error("connection lost");
    return null;
  });
  await click(await toastView.findByRole("button", { name: "Undo" }));
  await toastView.findByText(/Couldn’t undo/);
  await click(await toastView.findByRole("button", { name: "Undo" }));
  expect(actions()).toEqual([
    { action: "undo", operationId: "op_a" },
    { action: "undo", operationId: "op_a" },
  ]);
});
