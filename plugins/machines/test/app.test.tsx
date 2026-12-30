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
const { mountUnanswered } = await import("@bb-plugins/testing/unanswered");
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
/** A window that listens to nothing but what a test does to it. */
function fakeWindow() {
  let visibility = "visible";
  const listeners = new Set<() => void>();
  const page = {
    get visibilityState() {
      return visibility;
    },
    addEventListener: (_: string, listener: () => void) => listeners.add(listener),
    removeEventListener: (_: string, listener: () => void) => listeners.delete(listener),
  } as unknown as Document;
  const turn = (to: "visible" | "hidden") => {
    visibility = to;
    for (const listener of listeners) listener();
  };
  return { page, listeners, turn };
}
const sectionOf = (name: string) => screen.getByRole("heading", { name }).closest("section")!;

describe("before bb answers", () => {
  test.each(["page", "panel"])("the %s shimmers and claims nothing", async (surface) => {
    const store = await storeOf(() => new Promise(() => {}));
    const Panel = createPanel(store);
    const slot = await mountUnanswered(
      renderSlot as never,
      {
        ...page,
        component: surface === "page" ? createPage(store) : () => <Panel dismiss={() => {}} />,
      },
      { subPath: "" },
    );
    expect(slot.container.querySelector(".animate-pulse")).not.toBeNull();
    expect(slot.container.textContent).not.toMatch(/\d%/);
  });

  test("a machine that has not answered shimmers beside the others' numbers", async () => {
    const waiting: Machine = { ...personalMac, reading: null, pressure: null, history: null };
    await renderPage(await showing(devPc, { ...waiting, top: null }));
    expect(sectionOf("Dev PC").textContent).toContain("46%");
    const mac = sectionOf("Personal Mac");
    expect(mac.querySelector(".animate-pulse")).not.toBeNull();
    expect(mac.textContent).not.toMatch(/\d+%/);
  });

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
  test("has each machine's four numbers, and graphs for all but the disk", async () => {
    await renderPage(await showing(devPc));
    const section = sectionOf("Dev PC");
    for (const text of ["46%", "of 16 cores", "76%", "15 GB free", "83%", "510 GB free"])
      expect(section.textContent).toContain(text);
    expect(section.textContent).toContain("your programs");
    expect(within(section).getAllByRole("img")).toHaveLength(3);
    expect(within(section).queryByRole("img", { name: /Disk/ })).toBeNull();
  });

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

  test("a line on a Mac can name two threads, each its own link, or only a folder", async () => {
    const load = personalMac.top!.threads[0]!;
    const guess = { ...load, threads: [], folder: { id: "f1", name: "shop" } };
    const top = { ...personalMac.top!, threads: [load, guess] };
    await renderPage(await showing({ ...personalMac, top }));
    const [list] = within(sectionOf("Personal Mac")).getAllByRole("list");
    expect(within(list!).getAllByRole("link")).toHaveLength(2);
    expect(list!.textContent).toContain("An agent in shop");
  });

  test("only the number that is short turns amber, with words for it", async () => {
    await renderPage(await showing(personalMac));
    const section = sectionOf("Personal Mac");
    const amber = [...section.querySelectorAll("span.text-warning-text")].map(
      (element) => element.textContent,
    );
    expect(amber).toEqual(["Memory nearly gone", "94%"]);
    // The colour of warning marks is too pale for text in light mode.
    expect(document.querySelector(".text-warning")).toBeNull();
  });

  test("a machine that is away keeps its numbers and says how old they are", async () => {
    // Its numbers can be older than its absence, and bb may not know since when it is gone.
    const reading = { ...devMac.reading!, at: NOW - 50 * 60_000 };
    const never = { ...devMac, id: "h9", name: "New Mac", reading: null, top: null };
    await renderPage(await showing({ ...devMac, seenAt: null, reading }, never));
    const section = sectionOf("Dev Mac");
    expect(section.textContent).toContain("Offline, numbers from 50m ago");
    expect(sectionOf("New Mac").textContent).toContain("Offline for 38m");
    expect(section.textContent).toContain("44%");
    expect(section.querySelector(".animate-pulse")).toBeNull();
  });

  test("old numbers stay as readable as other quiet text, and Retry is not dimmed", async () => {
    const reading = { ...devPc.reading!, at: NOW - 5 * 60_000 };
    await renderPage(await showing(devMac, { ...devPc, reading, topProblem: "ps failed" }));
    expect(document.querySelector('[class*="opacity-"]')).toBeNull();
    const button = within(sectionOf("Dev PC")).getByRole("button", { name: "Retry" });
    expect(button.closest(".text-muted-foreground")).not.toBeNull();
  });

  test("what a phone taps is 44 pixels wide, however short its title, and states take one line", async () => {
    const load = { ...devPc.top!.threads[0]!, threads: [{ id: "thr_ci", title: "CI" }] };
    await renderPage(
      await showing({ ...devPc, pressure: "cpu", top: { ...devPc.top!, threads: [load] } }),
    );
    const link = within(sectionOf("Dev PC")).getByRole("link", { name: "CI" });
    expect(link.className).toContain("max-md:min-w-11");
    expect(link.className).toContain("pointer-coarse:min-w-11");
    const state = within(sectionOf("Dev PC")).getByText("CPU full for minutes");
    expect(state.className).toContain("truncate");
    expect(state.getAttribute("title")).toBe("CPU full for minutes");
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

  test("old numbers of a machine that is there are marked with their age", async () => {
    const reading = { ...devPc.reading!, at: NOW - 5 * 60_000 };
    await renderPage(await showing({ ...devPc, reading }));
    expect(sectionOf("Dev PC").textContent).toContain("Numbers from 5m ago");
  });

  test("a machine that can't be read says why, and Retry asks for it alone", async () => {
    const asked: string[] = [];
    let problem: string | null = "it didn’t answer in 15 seconds";
    let done = () => {};
    const store = await storeOf(
      async () => overview([{ ...devPc, problem }, personalMac]),
      (id) => {
        asked.push(id);
        return new Promise<void>((resolve) => (done = resolve));
      },
    );
    await renderPage(store);
    const section = sectionOf("Dev PC");
    expect(section.textContent).toContain("Couldn’t read: it didn’t answer in 15 seconds");
    expect(section.textContent).toContain("46%");
    fireEvent.click(within(section).getByRole("button", { name: "Retry" }));
    await settle();
    expect(asked).toEqual(["host_pc"]);
    expect(section.textContent).not.toContain("Couldn’t read");
    // Whatever is asked meanwhile still holds the old failure, and must not bring it back.
    await act(() => store.reload());
    expect(section.textContent).not.toContain("Couldn’t read");
    problem = "it is still asleep";
    done();
    await settle();
    expect(section.textContent).toContain("Couldn’t read: it is still asleep");
    fireEvent.click(within(section).getByRole("button", { name: "Retry" }));
    problem = null;
    done();
    await settle();
    expect(section.textContent).not.toContain("Couldn’t read");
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

  test("keeps its numbers when bb stops answering, and says they are its last", async () => {
    let fails = false;
    const store = await storeOf(async () => {
      if (fails) throw new Error("offline");
      return overview([devPc]);
    });
    await renderPage(store);
    fails = true;
    await act(() => store.reload());
    expect(document.body.textContent).toContain("These are its last numbers.");
    expect(sectionOf("Dev PC").textContent).toContain("46%");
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

  test("opens at the same machine again after the plain page", async () => {
    const original = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetTop")!;
    Object.defineProperty(HTMLElement.prototype, "offsetTop", {
      configurable: true,
      get: () => 700,
    });
    stops.push(() => Object.defineProperty(HTMLElement.prototype, "offsetTop", original));
    const store = await showing(devPc, personalMac);
    const Page = createPage(store);
    let go: (subPath: string) => void = () => {};
    function At() {
      const [subPath, setSubPath] = useState("host_mac");
      useEffect(() => void (go = setSubPath), []);
      return <Page subPath={subPath} />;
    }
    renderSlot({ ...page, component: At }, { subPath: "" });
    await settle();
    const scroller = document.querySelector<HTMLElement>(".\\@container")!;
    expect(scroller.scrollTop).toBe(700);
    act(() => go(""));
    scroller.scrollTop = 0;
    act(() => go("host_mac"));
    expect(scroller.scrollTop).toBe(700);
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

  test("closes the phone's drawer it is in, so the page is not left behind it", async () => {
    const { container } = await renderPanel(await showing(devPc));
    const keys: string[] = [];
    const onKey = (event: Event) => keys.push((event as KeyboardEvent).key);
    container.addEventListener("keydown", onKey);
    fireEvent.click(within(container).getByRole("button", { name: "Details" }));
    expect(keys).toEqual([]);
    container.setAttribute("role", "dialog");
    container.setAttribute("data-sidebar", "panel");
    fireEvent.click(within(container).getByRole("button", { name: "Details" }));
    expect(keys).toEqual(["Escape"]);
  });

  test("makes only the short number amber", async () => {
    const { container } = await renderPanel(await showing(devPc, personalMac));
    const amber = [...container.querySelectorAll(".text-warning-text")];
    expect(amber.map((element) => element.textContent)).toEqual(["94%"]);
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

  test("is plain with nothing short, on the fullest machine that is there", async () => {
    const calm = { ...personalMac, pressure: null, reading: { ...personalMac.reading!, cpu: 0.1 } };
    calm.reading.memory = { used: 1, total: 4 };
    const full = { ...devMac, reading: { ...devMac.reading!, cpu: 1 } };
    const { container, button } = await footerIcon(await showing(calm, devPc, full));
    expect(wordsOf(button)).toBe("Dev PC: CPU 46%, memory 76%");
    expect(amberMeters(container)).toEqual([false, false]);
  });

  test("a full CPU colours the left meter", async () => {
    const { container } = await footerIcon(await showing({ ...devPc, pressure: "cpu" }));
    expect(amberMeters(container)).toEqual([true, false]);
  });

  test("waits without words or a zero", async () => {
    const { container, button } = await footerIcon(await storeOf(() => new Promise(() => {})));
    expect(wordsOf(button)).toBeNull();
    expect(container.querySelector(".animate-pulse")).not.toBeNull();
  });

  test("stays easy to see with every machine away, and claims no number", async () => {
    const { container, button } = await footerIcon(await showing(devMac));
    expect(wordsOf(button)).toBeNull();
    expect(container.querySelector('[class*="opacity-"]')).toBeNull();
    const meters = [...container.querySelectorAll("rect")];
    expect(
      meters.map((meter) => [meter.getAttribute("fill"), meter.getAttribute("stroke")]),
    ).toEqual([
      ["none", "currentColor"],
      ["none", "currentColor"],
    ]);
    expect(meters.every((meter) => !meter.hasAttribute("opacity"))).toBe(true);
  });

  test("says how old its numbers are once that matters", async () => {
    const reading = { ...devPc.reading!, at: NOW - 5 * 60_000 };
    const { button } = await footerIcon(await showing({ ...devPc, reading }));
    expect(wordsOf(button)).toBe("Dev PC: CPU 46%, memory 76%, 5m ago");
  });

  test.each(["button", "menuitem"] as const)(
    "has its words on bb's %s too when that is drawn after the script began",
    async (place) => {
      const { button, stopScript } = await footerIcon(await showing(devPc), place, true);
      expect(wordsOf(button)).toBe("Dev PC: CPU 46%, memory 76%");
      stopScript();
      expect(wordsOf(button)).toBeNull();
    },
  );

  test("writes nothing into the page while there is nothing to say", async () => {
    const store = await storeOf(() => new Promise(() => {}));
    const setText = vi.spyOn(Node.prototype, "textContent", "set");
    stops.push(() => setText.mockRestore());
    await footerIcon(store);
    const before = setText.mock.calls.length;
    await act(async () => void store.reload());
    expect(setText.mock.calls.slice(before)).toEqual([]);
  });

  test("puts its words into bb's tooltip, once, for as long as that is open", async () => {
    let cpu = 0.46;
    const store = await storeOf(async () =>
      overview([{ ...devPc, reading: { ...devPc.reading!, cpu } }]),
    );
    const { button, rerender } = await footerIcon(store);
    const tooltip = document.createElement("div");
    tooltip.id = "radix-1";
    tooltip.append("Machines");
    document.body.append(tooltip);
    stops.push(() => tooltip.remove());
    button.setAttribute("aria-describedby", "radix-1");
    await settle();
    expect(tooltip.textContent).toBe("MachinesDev PC: CPU 46%, memory 76%");
    rerender();
    cpu = 0.5;
    await act(() => store.reload());
    expect(tooltip.textContent).toBe("MachinesDev PC: CPU 50%, memory 76%");
    button.removeAttribute("aria-describedby");
    await settle();
    expect(tooltip.textContent).toBe("Machines");
  });

  test("leaves bb's button as it was, when the script stops or the icon goes", async () => {
    const store = await showing(devPc);
    const first = await footerIcon(store);
    expect(wordsOf(first.button)).not.toBeNull();
    first.stopScript();
    expect(first.button.hasAttribute("aria-description")).toBe(false);
    await act(() => store.reload());
    expect(first.button.hasAttribute("aria-description")).toBe(false);
    cleanup();
    const second = await footerIcon(store);
    cleanup();
    expect(second.button.hasAttribute("aria-description")).toBe(false);
  });
});

describe("asking", () => {
  test("is rare for the footer, often for someone who looks, and stops for a hidden window", async () => {
    vi.useFakeTimers();
    const asked: boolean[] = [];
    const store = createStore({
      ask: async (detail) => {
        asked.push(detail);
        return overview([]);
      },
    });
    const stop = new AbortController();
    const { page, listeners, turn } = fakeWindow();
    const pass = async (seconds: number) => {
      for (let index = 0; index < seconds; index++) {
        vi.advanceTimersByTime(1000);
        await Promise.resolve();
        await Promise.resolve();
      }
      return asked.splice(0);
    };
    store.start(page, stop.signal);
    // The footer can have the icon in its More menu, where nobody sees it.
    expect(await pass(61)).toEqual([]);
    const hide = store.watch(false);
    expect(await pass(61)).toEqual([false, false, false]);
    const leave = store.watch(true);
    expect(await pass(16)).toEqual([true, true, true, true]);
    leave();
    await pass(10);
    expect(await pass(60)).toEqual([false, false]);
    turn("hidden");
    expect(await pass(300)).toEqual([]);
    turn("visible");
    expect(await pass(1)).toEqual([false]);
    hide();
    expect(await pass(300)).toEqual([]);
    store.watch(false);
    expect(await pass(1)).toEqual([false]);
    stop.abort();
    expect(await pass(300)).toEqual([]);
    expect(listeners.size).toBe(0);
  });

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

  test("numbers are old at once on what opens while bb is disconnected, with one timer for all", async () => {
    const store = await storeOf(async () => overview([devPc]));
    const leave = store.watch(false);
    await settle();
    leave();
    vi.useFakeTimers();
    vi.advanceTimersByTime(600_000);
    const old = store.getView().now;
    let shown = 0;
    store.subscribe(() => shown++);
    const closeIcon = store.age();
    expect(store.getView().now - old).toBeGreaterThanOrEqual(600_000);
    const closePanel = store.age();
    shown = 0;
    vi.advanceTimersByTime(30_000);
    expect(shown).toBe(1);
    closeIcon();
    closeIcon();
    vi.advanceTimersByTime(30_000);
    expect(shown).toBe(2);
    closePanel();
    vi.advanceTimersByTime(300_000);
    expect(shown).toBe(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  test("numbers are old at once on what opens or comes back, before bb has answered", async () => {
    vi.useFakeTimers();
    const answers: ((overview: Overview) => void)[] = [];
    const store = createStore({ ask: () => new Promise((resolve) => answers.push(resolve)) });
    const stop = new AbortController();
    stops.push(() => stop.abort());
    const { page, turn } = fakeWindow();
    store.start(page, stop.signal);
    const close = store.watch(false);
    answers.shift()!(overview([devPc]));
    await vi.advanceTimersByTimeAsync(0);
    const read = store.getView().now;
    close();
    vi.advanceTimersByTime(600_000);
    store.watch(true);
    expect([store.getView().now - read, answers.length]).toEqual([600_000, 1]);
    turn("hidden");
    vi.advanceTimersByTime(600_000);
    turn("visible");
    expect([store.getView().now - read, answers.length]).toEqual([1_200_000, 2]);
  });

  test("no timer is left once its window ends while bb is disconnected", async () => {
    vi.useFakeTimers();
    const store = createStore({ ask: async () => overview([devPc]) });
    const stop = new AbortController();
    store.start(fakeWindow().page, stop.signal);
    const close = store.age();
    expect(vi.getTimerCount()).toBe(1);
    stop.abort();
    expect(vi.getTimerCount()).toBe(0);
    close();
    store.age();
    expect(vi.getTimerCount()).toBe(0);
  });

  test("ends for good with its window: no late answer, Retry or reload changes anything", async () => {
    const answers: ((overview: Overview) => void)[] = [];
    const store = createStore({
      ask: () => new Promise((resolve) => answers.push(resolve)),
      askRetry: async () => {},
    });
    const stop = new AbortController();
    store.start(document, stop.signal);
    store.watch(false);
    answers[0]!(overview([{ ...devPc, problem: "asleep" }]));
    await settle();
    void store.reload();
    const before = store.getView();
    let changes = 0;
    store.subscribe(() => changes++);
    stop.abort();
    answers[1]!(overview([]));
    await store.retry("host_pc");
    await store.reload();
    store.watch(true);
    await settle();
    expect([changes, answers.length]).toEqual([0, 2]);
    expect(store.getView()).toBe(before);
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

  test("a late answer does not replace a newer one", async () => {
    const answers: ((overview: Overview) => void)[] = [];
    const store = await storeOf(() => new Promise((resolve) => answers.push(resolve)));
    store.watch(false);
    void store.reload();
    answers[1]!(overview([personalMac]));
    await settle();
    answers[0]!(overview([devPc]));
    await settle();
    expect(store.getView().machines!.map(({ id }) => id)).toEqual(["host_mac"]);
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
