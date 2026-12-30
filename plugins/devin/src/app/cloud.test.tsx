import { afterEach, expect, test, vi } from "vite-plus/test";
import { installDom } from "@bb-plugins/testing";
import { failedRead, mountUnanswered } from "@bb-plugins/testing/unanswered";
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

test("native Cloud changes only this draft, keeps its button and never reads or writes an intent", async () => {
  const local = renderSlot(toggle, {}, { ...options(), composer: draft("devin") });
  const other = renderSlot(toggle, {}, { ...options(), composer: draft("devin") });
  const button = await within(local.container).findByRole("button", { name: "Cloud" });
  const sibling = await within(other.container).findByRole("button", { name: "Cloud" });
  expect(button.getAttribute("aria-pressed")).toBe("false");
  await click(button);
  expect(button.getAttribute("aria-pressed")).toBe("true");
  expect(sibling.getAttribute("aria-pressed")).toBe("false");
  expect(local.getByText("Devin Cloud online")).toBeTruthy();
  await click(button);
  expect(button.getAttribute("aria-pressed")).toBe("false");
  expect(button.isConnected).toBe(true);
  expect(local.inspection.composer.selections).toEqual([
    { providerId: "devin-cloud" },
    { providerId: "devin" },
  ]);
  expect(other.inspection.composer.selections).toEqual([]);
  expect(local.inspection.rpcCalls.map((c) => c.method)).toEqual(["cloudStatus"]);
});

test("native draft is already selected while its first status is unanswered", async () => {
  const slot = await mountUnanswered(
    renderSlot,
    toggle,
    {},
    { pluginId: "devin", composer: draft("devin-cloud") },
  );
  expect(slot.getByRole("button", { name: "Cloud" }).getAttribute("aria-pressed")).toBe("true");
  expect(slot.container.querySelector(".animate-pulse")).not.toBeNull();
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

test("a submitting draft cannot switch to another target", async () => {
  const slot = renderSlot(
    toggle,
    {},
    { ...options(), composer: { ...draft("devin-cloud"), isSubmitting: true } },
  );
  await slot.findByText("Devin Cloud online");
  const button = slot.getByRole("button", { name: "Cloud" });
  expect(button.hasAttribute("disabled")).toBe(true);
  await click(button);
  expect(slot.inspection.composer.selections).toEqual([]);
});

test("a selected draft keeps the cloud target while retrying a failed status read", async () => {
  const { read, retry } = failedRead();
  const slot = renderSlot(
    toggle,
    {},
    { ...options({ cloudStatus: read }), composer: draft("devin-cloud") },
  );
  await slot.findByRole("button", { name: "Retry" });
  await act(() => retry(slot.container));
  expect(slot.container.querySelector(".animate-pulse")).not.toBeNull();
  expect(slot.getByRole("button", { name: "Cloud" }).getAttribute("aria-pressed")).toBe("true");
});

test("missing native capability never falls back to a global intent, even after an error", async () => {
  const { read, retry } = failedRead();
  const slot = renderSlot(
    toggle,
    {},
    { ...options({ cloudStatus: read }), composer: draft("devin") },
  );
  await slot.findByRole("button", { name: "Retry" });
  await act(() => retry(slot.container));
  expect(slot.queryByRole("button", { name: "Cloud" })).toBeNull();
  expect(slot.inspection.rpcCalls.map((c) => c.method)).toEqual(["cloudStatus", "cloudStatus"]);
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

test("loading a thread never substitutes its picker’s target or asks the legacy banner", async () => {
  const slot = renderSlot(
    synced,
    {},
    { ...options(), ...context, threads: { thr_a: { status: "loading", thread: null } } },
  );
  expect(slot.inspection.rpcCalls).toEqual([]);
  expect(slot.container.textContent).toBe("");
});

test("a cold native session makes no connection claims until the two reads answer", async () => {
  const slot = await mountUnanswered(renderSlot, synced, {}, { pluginId: "devin", ...context });
  expect(slot.container.querySelector(".animate-pulse")).not.toBeNull();
  expect(slot.container.textContent).toBe("");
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

test("online history has readable state, one background task and working session and PR links", async () => {
  const repo = "example/" + "long-name".repeat(15);
  const pr = "https://example.com/" + repo + "/pull/45";
  const slot = renderSession({
    synchronized: () => ({ ...session, background: 1, repos: [repo], prs: [pr, pr] }),
  });
  await slot.findByText("Online");
  expect(slot.getByText("Waiting for user")).toBeTruthy();
  expect(slot.getByText("1 background task")).toBeTruthy();
  expect(slot.getByText(repo).title).toBe(repo);
  expect(slot.getByRole("link", { name: "Open in Devin" }).getAttribute("href")).toBe(
    "https://app.devin.ai/sessions/123abc",
  );
  expect(slot.getByRole("link", { name: pr }).getAttribute("href")).toBe(pr);
  expect(slot.getByText(pr).classList.contains("truncate")).toBe(true);
  expect(slot.queryByText("Retry")).toBeNull();
});

test("retained history locks only the current Cloud composer until reassignment", async () => {
  let current: Session = { ...session, access: "assigned-away", readOnly: true };
  const slot = renderSlot(
    synced,
    {},
    {
      ...context,
      ...options({ synchronized: () => current }),
      composer: { ...context.composer, selection: { providerId: "devin-cloud" } },
    },
  );
  await slot.findByText("Saved history only");
  await waitFor(() => expect(slot.inspection.composer.inputLocked).toBe(true));
  current = session;
  await slot.behavior.experimental_invalidateRpc([sessionTag("thr_a")]);
  await slot.findByText("Online");
  await waitFor(() => expect(slot.inspection.composer.inputLocked).toBe(false));
});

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

test("cached history stays usable and is marked stale across disconnects and failed refreshes", async () => {
  let fail = false;
  const slot = renderSession({
    synchronized: () => {
      if (fail) throw new Error("unreachable");
      return session;
    },
  });
  await slot.findByText("Online");
  await slot.behavior.setRealtimeConnectionState("reconnecting");
  expect(slot.getByText("Stale")).toBeTruthy();
  expect(slot.queryByText("Online")).toBeNull();
  await slot.behavior.setRealtimeConnectionState("connected");
  await slot.findByText("Online");
  fail = true;
  await slot.behavior.experimental_invalidateRpc([sessionTag("thr_a")]);
  await slot.findByText("Stale");
  expect(slot.getByText("example/repo")).toBeTruthy();
  fail = false;
  await click(slot.getByRole("button", { name: "Retry" }));
  await slot.findByText("Online");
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

test("an absent session can become available on a manual retry", async () => {
  let current: Session | null = null;
  const slot = renderSession({
    synchronized: () => current,
    refreshCloud: () => {
      current = session;
      return online;
    },
  });
  await click(await slot.findByRole("button", { name: "Retry" }));
  await slot.findByText("Online");
});

test("a late session read cannot replace a newer thread's banner", async () => {
  let finish!: (data: Session) => void;
  const slow = new Promise<Session>((resolve) => {
    finish = resolve;
  });
  const slot = renderSession({
    synchronized: ({ threadId }) =>
      threadId === "thr_a" ? slow : { ...session, repos: ["second/repo"] },
  });
  await slot.behavior.setComposerScope(scope("thr_b"));
  await slot.findByText("second/repo");
  await act(async () => finish(session));
  expect(slot.queryByText("example/repo")).toBeNull();
  expect(slot.getByText("second/repo")).toBeTruthy();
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

test("the global overlay renders Pending and a real Sonner Undo for this operation", async () => {
  const { toastView, actions, update } = renderOverlay(waiting);
  const undo = await toastView.findByRole("button", { name: "Undo" });
  expect(toastView.getByText("Pending · Devin archive")).toBeTruthy();
  expect(toastView.getByText(/Includes 3 children/)).toBeTruthy();
  expect(toastView.getByText(/all running children to sleep/).textContent).toContain(
    "Update the tests",
  );
  await update([waiting], online.serverTime + 1_000);
  expect(toastView.getByRole("button", { name: "Undo" })).toBe(undo);
  await click(undo);
  expect(actions()).toEqual([{ action: "undo", operationId: "op_a" }]);
  await waitFor(() => expect(toastView.queryByText("Undo")).toBeNull());
});

test("Undo expires on the device even if the next server update is delayed", async () => {
  const { toastView, actions } = renderOverlay({ ...waiting, deadline: online.serverTime + 700 });
  await toastView.findByText("Undo");
  await waitFor(() => expect(toastView.queryByText("Undo")).toBeNull(), { timeout: 3000 });
  expect(toastView.getByText("Pending · Devin archive")).toBeTruthy();
  expect(actions()).toEqual([]);
});

test("after the server deadline or while sending or uncertain, a pending archive has no Undo", async () => {
  const { toastView, update, actions } = renderOverlay(waiting);
  await toastView.findByText("Undo");
  await update([waiting], waiting.deadline);
  await waitFor(() => expect(toastView.queryByText("Undo")).toBeNull());
  for (const phase of ["sending", "uncertain"] as const) {
    await update([{ ...waiting, phase }], waiting.deadline + 1);
    await toastView.findByText(
      phase === "uncertain" ? "Pending · Checking Devin archive" : "Pending · Devin archive",
    );
    expect(toastView.queryByRole("button")).toBeNull();
  }
  await update([]);
  await waitFor(() => expect(toastView.queryByText(/^Pending/)).toBeNull());
  expect(actions()).toEqual([]);
});

test("a failed archive retries directly without a confirmation", async () => {
  const { toastView, actions } = renderOverlay({
    ...waiting,
    phase: "failed",
    error: "Check access.",
  });
  await click(await toastView.findByRole("button", { name: "Retry" }));
  expect(actions()).toEqual([{ action: "retry", operationId: "op_a" }]);
  expect(document.querySelector('[role="alertdialog"]')).toBeNull();
});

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
