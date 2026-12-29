import { installDom } from "@bb-plugins/testing";
import { failedRead, mountUnanswered } from "@bb-plugins/testing/unanswered";
import { afterEach, expect, test } from "bun:test";
installDom();
HTMLElement.prototype.scrollIntoView ??= () => {};
const { cleanup, fireEvent, waitFor } = await import("@testing-library/react");
const { installTestPluginRuntime, loadPluginApp, renderSlot } =
  await import("@get-bb/plugin-sdk/testing/app");
installTestPluginRuntime();
afterEach(cleanup);

const forever = () => new Promise<never>(() => {});
const thread = (id: string, displayTitle: string, more = {}) => ({
  id,
  displayTitle,
  providerId: "agent",
  latestAttentionAt: 1,
  hasPendingInteraction: false,
  ...more,
});
const asking = thread("thr_agent", "Agent row", { hasPendingInteraction: true });
const ask = {
  kind: "ask",
  askKind: "decision",
  id: "a1",
  key: "ask:a1",
  text: "Choose storage",
  detail: "",
  options: ["Disk", "Memory"],
  since: 1,
  answer: null,
};
const captain = (status: string) => ({ plugins: [{ id: "captain", enabled: true, status }] });
type World = {
  threads?: object;
  plugins?: () => unknown;
  subscribe?: (listener: { callback: (event: object) => void }) => () => void;
  rpc?: object;
};
/** The Inbox with its own cache, one Captain and nothing pending unless `world` says otherwise. */
async function open({ threads, plugins, subscribe, rpc }: World) {
  const entry = "../src/app.tsx?loading-" + Math.random();
  const app = await loadPluginApp(() => import(entry));
  const slot = renderSlot(
    app.navPanels[0]!,
    { subPath: "" },
    {
      sidebarThreads: { threads: [thread("thr_a", "Atlas")], ...threads } as never,
      sdk: {
        plugins: { list: async () => (plugins ? plugins() : captain("running")) },
        subscribe: subscribe ?? (() => () => {}),
      } as never,
      rpc: {
        pending: () => ({ time: 1, body: "" }),
        captains: () => ({ ids: ["thr_a"] }),
        asks: () => ({ items: [ask] }),
        ...rpc,
      } as never,
    },
  );
  await slot.findByRole("application");
  return slot;
}
type Slot = Awaited<ReturnType<typeof open>>;
const shimmers = ({ container }: Slot) => container.querySelectorAll(".animate-pulse").length;
const chip = (slot: Slot, source: string) => slot.getByTitle(source).textContent;

test("the page claims nothing before anything answers", async () => {
  const app = await loadPluginApp(() => import("../src/app.tsx?unanswered" as string));
  const slot = await mountUnanswered(renderSlot, app.navPanels[0]!, { subPath: "" });
  expect(slot.container.querySelectorAll("section .animate-pulse").length).toBeGreaterThan(1);
  expect(slot.queryByText(/Nothing needs you/) === null).toBe(true);
  expect(slot.getByTitle("Agents").textContent).toContain("–");
});

test("bb's thread list loading or failing is not an empty Inbox", async () => {
  const none = { plugins: () => ({ plugins: [] }) };
  const loading = await open({ ...none, threads: { status: "loading", threads: [] } });
  await waitFor(() => expect(chip(loading, "Captain")).toContain("0"));
  expect(chip(loading, "Agents")).toContain("–");
  expect(loading.queryByText("Nothing needs you.") === null).toBe(true);
  expect(shimmers(loading)).toBeGreaterThan(1);
  cleanup();
  const failed = await open({ ...none, threads: { status: "error", threads: [] } });
  await failed.findByText("Agents unavailable · Retry");
  await waitFor(() => expect(chip(failed, "Captain")).toContain("0"));
  expect(failed.queryByText("Nothing needs you.") === null).toBe(true);
  expect(shimmers(failed)).toBe(0);
});

test("Retry reads bb's thread list again", async () => {
  type Hook = (options: { experimental_enabled?: boolean }) => object;
  const { pluginSdkApp } = (
    globalThis as unknown as {
      __bbPluginRuntime: { pluginSdkApp: { experimental_useSidebarThreads: Hook } };
    }
  ).__bbPluginRuntime;
  const original = pluginSdkApp.experimental_useSidebarThreads;
  // Like bb's: it says nothing while it is off, and reads again once it is back on.
  const threads = [asking];
  let wentOff = false;
  pluginSdkApp.experimental_useSidebarThreads = ({ experimental_enabled }) => {
    if (experimental_enabled === false) {
      wentOff = true;
      return { status: "loading", threads: [] };
    }
    return wentOff ? { status: "ready", threads } : { status: "error", threads: [] };
  };
  try {
    const slot = await open({ plugins: () => ({ plugins: [] }) });
    fireEvent.click(await slot.findByText("Agents unavailable · Retry"));
    await slot.findByText("Agent row");
    expect(slot.queryByText(/Agents unavailable/) === null).toBe(true);
  } finally {
    cleanup();
    pluginSdkApp.experimental_useSidebarThreads = original;
  }
});

test("a source with one failed read still waits for the others", async () => {
  const oneFails = (id: string) => {
    if (id === "thr_a") throw new Error("offline");
    return forever();
  };
  const captains = await open({
    rpc: {
      captains: () => ({ ids: ["thr_a", "thr_b"] }),
      asks: ({ captainId }: { captainId: string }) => oneFails(captainId),
    },
  });
  await captains.findByText("Captain unavailable · Retry");
  expect(shimmers(captains)).toBeGreaterThan(1);
  cleanup();
  const pending = { hasPendingInteraction: true };
  const threads = [thread("thr_a", "Atlas", pending), thread("thr_b", "Borealis", pending)];
  const agents = await open({
    threads: { threads },
    rpc: { pending: ({ threadId }: { threadId: string }) => oneFails(threadId) },
  });
  await agents.findByText("Agents unavailable · Retry");
  await agents.findByText("Choose storage");
  expect(agents.getByTitle("Needs you").textContent).toBe("Needs you");
});

test("a Captain that is starting is not an empty one", async () => {
  const slot = await open({ plugins: () => captain("starting") });
  await waitFor(() => expect(chip(slot, "Agents")).toContain("0"));
  expect(chip(slot, "Captain")).toContain("–");
  expect(slot.queryByText("Nothing needs you.") === null).toBe(true);
  expect(shimmers(slot)).toBeGreaterThan(1);
});

test("a Captain that restarts keeps its rows and an open answer", async () => {
  let status = "running";
  let reads = 0;
  const listeners: ((event: object) => void)[] = [];
  const slot = await open({
    plugins: () => {
      reads++;
      return captain(status);
    },
    subscribe: ({ callback }) => {
      listeners.push(callback);
      return () => {};
    },
  });
  fireEvent.click(await slot.findByText("Choose storage"));
  await slot.findByRole("heading");
  status = "starting";
  for (const listener of listeners) listener({ changes: ["plugins-changed"] });
  await waitFor(() => expect(reads).toBe(2));
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(slot.getByRole("heading").textContent).toBe("Choose storage");
});

test("a ship preview shimmers until it answers, and can be read again when it fails", async () => {
  const ship = { ...ask, askKind: "ship", head: "1234567", text: "Ship it" };
  const { read, retry } = failedRead();
  const slot = await open({ rpc: { asks: () => ({ items: [ship] }), shipReview: read } });
  fireEvent.click(await slot.findByText("Ship it"));
  expect(slot.queryByText(/Preview unavailable/) === null).toBe(true);
  expect(shimmers(slot)).toBe(1);
  await slot.findByText(/Preview unavailable/);
  expect(shimmers(slot)).toBe(0);
  await retry(slot.container);
  expect(shimmers(slot)).toBe(1);
});

test("an access request sends nobody away before the crew is known", async () => {
  const access = { ...ask, askKind: "access", task: "T-1", text: "Sign in" };
  const slot = await open({ rpc: { asks: () => ({ items: [access] }), crew: forever } });
  fireEvent.click(await slot.findByText("Sign in"));
  expect(slot.queryByText(/Continue in the Captain thread/) === null).toBe(true);
  expect(shimmers(slot)).toBe(access.options.length);
});

test("an opened message never shows its excerpt as the conversation", async () => {
  const excerpt = "The first words of a long mess";
  const { read, retry } = failedRead();
  const slot = await open({
    threads: { threads: [asking] },
    rpc: { pending: () => ({ time: 1, body: excerpt }), history: read },
  });
  fireEvent.click(await slot.findByText("Agent row"));
  expect(slot.queryByText(excerpt) === null).toBe(true);
  expect(shimmers(slot)).toBe(1);
  await retry(slot.container);
  expect(slot.queryByText(excerpt) === null).toBe(true);
  expect(shimmers(slot)).toBe(1);
});

test("a Captain without a known name shimmers instead of showing its thread id", async () => {
  const loading = await open({ threads: { status: "loading", threads: [] } });
  fireEvent.click(await loading.findByText("Choose storage"));
  expect(loading.container.innerHTML).not.toContain("thr_a");
  expect(loading.container.querySelector("header .animate-pulse") !== null).toBe(true);
  cleanup();
  const missing = await open({ threads: { threads: [] } });
  await missing.findByText("Choose storage");
  expect(missing.container.innerHTML).not.toContain("thr_a");
  expect(shimmers(missing)).toBe(0);
});

test("In progress keeps its section control while it loads", async () => {
  const slot = await open({ rpc: { captains: forever } });
  fireEvent.click(slot.getByTitle("In progress"));
  expect(slot.getByText(/Waiting for a reply – · Sent/) !== null).toBe(true);
  expect(shimmers(slot)).toBeGreaterThan(1);
});

test("the tab count waits for every source", async () => {
  let answer: ((asks: object) => void) | undefined;
  const slot = await open({
    threads: { threads: [asking, thread("thr_a", "Atlas")] },
    rpc: { asks: () => new Promise((resolve) => (answer = resolve)) },
  });
  await slot.findByText("Agent row");
  await waitFor(() => expect(answer !== undefined).toBe(true));
  expect(slot.getByTitle("Needs you").textContent).toBe("Needs you");
  answer!({ items: [ask] });
  await waitFor(() => expect(slot.getByTitle("Needs you").textContent).toBe("Needs you2"));
});

test("retrying an unavailable Captain goes back to loading", async () => {
  let reads = 0;
  const slot = await open({
    rpc: {
      asks: () => {
        if (++reads === 1) throw new Error("offline");
        return forever();
      },
    },
  });
  const retry = await slot.findByText("Captain unavailable · Retry");
  expect(shimmers(slot)).toBe(0);
  fireEvent.click(retry);
  await waitFor(() => expect(shimmers(slot)).toBeGreaterThan(1));
  expect(slot.queryByText(/Captain unavailable/) === null).toBe(true);
  expect(chip(slot, "Captain")).toContain("–");
});

test("a retry keeps the rows already shown and says that it is trying", async () => {
  let failures = 0;
  const slot = await open({
    threads: { threads: [asking, { ...asking, id: "thr_late", displayTitle: "Late row" }] },
    rpc: {
      captains: () => ({ ids: [] }),
      pending: ({ threadId }: { threadId: string }) => {
        if (threadId === "thr_agent") return { time: 1, body: "" };
        if (failures++ === 0) throw new Error("offline");
        return forever();
      },
    },
  });
  fireEvent.click(await slot.findByText("Agents unavailable · Retry"));
  expect((slot.getByText("Agents unavailable · Retrying…") as HTMLButtonElement).disabled).toBe(
    true,
  );
  expect(slot.queryByText("Agent row") !== null).toBe(true);
});
