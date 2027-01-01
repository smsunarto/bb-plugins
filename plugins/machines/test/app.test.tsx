import { installDom } from "@bb-plugins/testing";
import { afterEach, beforeEach, describe, expect, vi, test } from "vite-plus/test";
import { devMac, devPc, NOW, overview, personalMac } from "./fixtures/overview.ts";

installDom();
const { act, cleanup, fireEvent, screen, within } = await import("@testing-library/react");
const { loadPluginApp, renderSlot } = await import("@get-bb/plugin-sdk/testing/app");
const { default: definition } = await import("../src/app/app.tsx");
const { createFooterIcon } = await import("../src/app/footer-icon.tsx");
const { createFooterWords } = await import("../src/app/footer-words.ts");
const { createPage } = await import("../src/app/page.tsx");
const { createPanel } = await import("../src/app/panel.tsx");
const { createStore } = await import("../src/app/store.ts");
const { useEffect, useState } = await import("react");
type Overview = import("../src/shared/contract.ts").Overview;
type Machine = import("../src/shared/contract.ts").Machine;
type Store = import("../src/app/store.ts").Store;

const app = await loadPluginApp(definition);
const page = app.navPanels[0]!;

beforeEach(() => void vi.setSystemTime(NOW));
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const stops: (() => void)[] = [];
afterEach(() => stops.splice(0).forEach((stop) => stop()));
const settle = () => act(async () => void (await new Promise((resolve) => setTimeout(resolve, 5))));

/** The store with an answer in it, as it is once the window has asked. */
async function storeOf(
  ask: (detail: boolean) => Promise<Overview>,
  askRetry: (id: string) => Promise<unknown> = async () => {},
): Promise<Store> {
  const store = createStore({ ask, askRetry });
  const stop = new AbortController();
  stops.push(() => stop.abort());
  store.start(document, stop.signal);
  await settle();
  return store;
}
const showing = (...machines: Machine[]) => storeOf(async () => overview(machines));

const renderPage = async (store: Store, subPath = "") => {
  const slot = renderSlot({ ...page, component: createPage(store) }, { subPath });
  await settle();
  return slot;
};
const renderPanel = async (store: Store) => {
  const dismissed = vi.fn();
  const Panel = createPanel(store);
  const slot = renderSlot(
    { ...page, component: () => <Panel dismiss={dismissed} /> },
    {
      subPath: "",
    },
  );
  await settle();
  return { ...slot, dismissed };
};
const sectionOf = (name: string) => screen.getByRole("heading", { name }).closest("section")!;

describe("before bb answers", () => {
  test.each(["page", "panel"])("a failed first read on the %s goes back to it", async (surface) => {
    let fails = true;
    const store = await storeOf(() =>
      fails ? Promise.reject(new Error("no")) : new Promise(() => {}),
    );
    const slot = surface === "page" ? await renderPage(store) : await renderPanel(store);
    expect(slot.container.textContent).toContain("Couldn’t reach bb.");
    expect(slot.container.querySelector(".animate-pulse")).toBeNull();
    fails = false;
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await settle();
    expect(slot.container.textContent).not.toContain("Couldn’t reach bb.");
    expect(slot.container.querySelector(".animate-pulse")).not.toBeNull();
  });
});

describe("the page", () => {
  test("lists threads first, each a link to itself, and shows all on demand", async () => {
    await renderPage(await showing(devPc));
    const section = sectionOf("Dev PC");
    const lists = within(section).getAllByRole("list");
    expect(within(lists[0]!).getAllByRole("listitem")).toHaveLength(5);
    const link = within(lists[0]!).getByRole("link", { name: /Fix stale review count/ });
    expect(link.getAttribute("href")).toContain("thr_1");
    expect(lists[1]!.textContent).toContain("chrome×37");
    fireEvent.click(within(section).getByRole("button", { name: "Show all 7" }));
    expect(within(lists[0]!).getAllByRole("listitem")).toHaveLength(7);
  });

  test("says in one line that there is no machine", async () => {
    const store = await showing();
    expect((await renderPage(store)).container.textContent).toBe(
      "No machines of your own are connected to bb.",
    );
    cleanup();
    const { container } = await renderPanel(store);
    expect(container.textContent).toContain("No machines of your own are connected to bb.");
    expect(container.querySelector("ul")).toBeNull();
  });

  test("a machine never read shimmers until its Retry has answered, not until the next poll", async () => {
    const cold = { ...devPc, reading: null, history: null, top: null };
    let done = () => {};
    const store = await storeOf(
      async () => overview([{ ...cold, problem: "it is asleep" }]),
      () => new Promise<void>((resolve) => (done = resolve)),
    );
    await renderPage(store);
    const section = sectionOf("Dev PC");
    fireEvent.click(within(section).getByRole("button", { name: "Retry" }));
    for (let poll = 0; poll < 3; poll++) {
      await act(() => store.reload());
      expect(section.querySelector(".animate-pulse")).not.toBeNull();
      expect(section.textContent).not.toContain("asleep");
    }
    done();
    await settle();
    expect(section.querySelector(".animate-pulse")).toBeNull();
    expect(section.textContent).toContain("Couldn’t read: it is asleep");
  });

  test("processes that can't be read say why, beside good numbers, with the age of the last list", async () => {
    const topProblem = "ps failed";
    await renderPage(
      await showing({ ...devPc, topProblem }, { ...personalMac, top: null, topProblem }),
    );
    const warm = sectionOf("Dev PC");
    expect(warm.textContent).toContain(
      "Couldn’t read the processes: ps failed. These are from 9s ago.",
    );
    expect(warm.textContent).toContain("Fix stale review count");
    const cold = sectionOf("Personal Mac");
    expect(cold.textContent).toContain("14%");
    expect(cold.textContent).not.toContain("ago");
    expect(cold.querySelector(".animate-pulse")).toBeNull();
    fireEvent.click(within(cold).getByRole("button", { name: "Retry" }));
    expect(cold.querySelector(".animate-pulse")).not.toBeNull();
    await settle();
  });

  test("opens at the machine in its address, once", async () => {
    const tops: Record<string, number> = { host_pc: 0, host_mac: 700, host_devmac: 1400 };
    const original = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetTop")!;
    Object.defineProperty(HTMLElement.prototype, "offsetTop", {
      configurable: true,
      get(this: HTMLElement) {
        return tops[this.dataset["machine"] ?? ""] ?? 0;
      },
    });
    stops.push(() => Object.defineProperty(HTMLElement.prototype, "offsetTop", original));
    const store = await showing(devPc, personalMac, devMac);
    await renderPage(store, "host_mac");
    const scroller = document.querySelector<HTMLElement>(".\\@container")!;
    expect(scroller.scrollTop).toBe(700);
    // New numbers must not pull the person back.
    scroller.scrollTop = 20;
    await act(() => store.reload());
    expect(scroller.scrollTop).toBe(20);
  });
});

describe("the footer's panel", () => {
  test("has a line for each machine, which opens the page there", async () => {
    const { container, dismissed, inspection } = await renderPanel(
      await showing(devPc, personalMac, devMac),
    );
    const rows = within(container).getAllByRole("listitem");
    expect(rows.map((row) => row.textContent)).toEqual([
      "Dev PC46%76%",
      "Personal Mac14%94%",
      "Dev MacOffline for 38m",
    ]);
    fireEvent.click(within(rows[1]!).getByRole("button"));
    expect(dismissed).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(inspection.navigateCalls)).toContain("host_mac");
  });
});

/** bb's own control around the icon: its footer button, or its line in the More menu. */
async function footerIcon(store: Store, place: "button" | "menuitem" = "button", late = false) {
  const words = createFooterWords(store);
  const script = new AbortController();
  const Icon = createFooterIcon(store, words);
  const icon = (
    <span aria-hidden="true">
      <Icon />
    </span>
  );
  let rerender = () => {};
  function Footer() {
    const [tick, setTick] = useState(0);
    useEffect(() => void (rerender = () => act(() => setTick((last) => last + 1))), []);
    return place === "menuitem" ? (
      <div role="menuitem" data-tick={tick}>
        {icon}
        Machines
      </div>
    ) : (
      <div data-footer-item="plugin:machines/machines">
        <button type="button" aria-label="Machines" data-tick={tick}>
          {icon}
          <span className="sr-only">Machines</span>
        </button>
      </div>
    );
  }
  if (late) words.start(script.signal);
  const slot = renderSlot({ ...page, component: Footer }, { subPath: "" });
  if (!late) words.start(script.signal);
  await settle();
  return {
    behavior: slot.behavior,
    container: slot.container,
    button: slot.container.querySelector<HTMLElement>('button, [role="menuitem"]')!,
    rerender: () => rerender(),
    stopScript: () => script.abort(),
  };
}
const wordsOf = (button: Element) => button.getAttribute("aria-description");
const amberMeters = (container: Element) =>
  [...container.querySelectorAll("g")].map((meter) =>
    meter.classList.contains("text-warning-text"),
  );

describe("the footer icon", () => {
  test("shows the machine that is short, amber on that meter alone, and says it in words", async () => {
    const { container, button } = await footerIcon(await showing(devPc, personalMac, devMac));
    expect(wordsOf(button)).toBe("Personal Mac: CPU 14%, memory 94%");
    expect(amberMeters(container)).toEqual([false, true]);
    expect(container.querySelector(".animate-pulse")).toBeNull();
  });
});

describe("asking", () => {
  test("stops while bb is disconnected, and is done at once when it is back", async () => {
    let asked = 0;
    let cpu = 0.46;
    const store = await storeOf(async () => {
      asked++;
      return overview([{ ...devPc, reading: { ...devPc.reading!, cpu } }]);
    });
    const { behavior, button } = await footerIcon(store);
    const Panel = createPanel(store);
    const panel = renderSlot(
      { ...page, component: () => <Panel dismiss={() => {}} /> },
      {
        subPath: "",
      },
    );
    await settle();
    vi.useFakeTimers();
    await behavior.setRealtimeConnectionState("reconnecting");
    await panel.behavior.setRealtimeConnectionState("reconnecting");
    asked = 0;
    // The panel closes meanwhile, which must not start it again.
    panel.unmount();
    act(() => vi.advanceTimersByTime(300_000));
    expect(asked).toBe(0);
    // Numbers that nobody can renew must not pass for current ones.
    expect(wordsOf(button)).toBe("Dev PC: CPU 46%, memory 76%, 5m ago");
    cpu = 0.9;
    await behavior.setRealtimeConnectionState("connected");
    expect(asked).toBe(1);
    expect(store.getView().machines![0]!.reading!.cpu).toBe(0.9);
  });

  test("reads what bb says only when it is bb that answers", async () => {
    const real = globalThis.fetch;
    stops.push(() => void (globalThis.fetch = real));
    let parsed = 0;
    const answer = (ok: boolean, body: unknown) =>
      (globalThis.fetch = (async () => ({
        ok,
        status: ok ? 200 : 502,
        json: async () => {
          parsed++;
          return body;
        },
      })) as never);
    const store = createStore();
    const stop = new AbortController();
    stops.push(() => stop.abort());
    store.start(document, stop.signal);
    answer(false, {});
    await store.reload();
    expect([parsed, store.getView().failed]).toEqual([0, true]);
    answer(true, { ok: true, result: overview([devPc]) });
    await store.reload();
    expect([store.getView().failed, store.getView().machines!.length]).toEqual([false, 1]);
  });
});

test("the app registers its page, its footer item with an icon and a panel, and its script", async () => {
  expect(app.navPanels.map(({ path, title }) => [path, title])).toEqual([["machines", "Machines"]]);
  const [icon, ...moreIcons] = app.icons;
  const [item, ...moreItems] = app.experimentalSidebarFooterItems;
  const [script, ...moreScripts] = app.contentScripts;
  expect([moreIcons, moreItems, moreScripts]).toEqual([[], [], []]);
  expect(item).toMatchObject({ kind: "disclosure", label: "Machines", icon: icon!.name });
  expect(script!.id).toBe("machines");
  // They share one store: the script starts it, and the page then shows what it learned.
  const real = globalThis.fetch;
  const stop = new AbortController();
  stops.push(
    () => stop.abort(),
    () => void (globalThis.fetch = real),
  );
  globalThis.fetch = async () => Response.json({ ok: true, result: overview([devPc]) });
  const dispose = await script!.mount({ pluginId: "machines", generation: 1, signal: stop.signal });
  renderSlot(page, { subPath: "" });
  await settle();
  expect(sectionOf("Dev PC").textContent).toContain("46%");
  await dispose?.();
});
