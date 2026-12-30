import { installDom } from "@bb-plugins/testing";
import { afterEach, beforeEach, describe, expect, jest, setSystemTime, test } from "bun:test";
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
const { failedRead, mountUnanswered } = await import("@bb-plugins/testing/unanswered");
const { render } = await import("@testing-library/react");
type Overview = import("../src/shared/contract.ts").Overview;
type Machine = import("../src/shared/contract.ts").Machine;
type Store = import("../src/app/store.ts").Store;

const app = await loadPluginApp(definition);
const page = app.navPanels[0]!;

beforeEach(() => void setSystemTime(NOW));
afterEach(() => {
  cleanup();
  jest.useRealTimers();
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
  const slot = renderSlot({ ...page, component: createPage(store) } as never, { subPath } as never);
  await settle();
  return slot;
};
const renderPanel = async (store: Store) => {
  const dismissed = jest.fn();
  const Panel = createPanel(store);
  const slot = renderSlot(
    { ...page, component: () => <Panel dismiss={dismissed} /> } as never,
    { subPath: "" } as never,
  );
  await settle();
  return { ...slot, dismissed };
};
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
    const { read, retry } = failedRead();
    const store = await storeOf(read);
    const slot = surface === "page" ? await renderPage(store) : await renderPanel(store);
    await retry(slot.container);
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
    const guess = { ...load, threads: [], folder: "shop" };
    const top = { ...personalMac.top!, threads: [load, guess] };
    await renderPage(await showing({ ...personalMac, top }));
    const [list] = within(sectionOf("Personal Mac")).getAllByRole("list");
    expect(within(list!).getAllByRole("link")).toHaveLength(2);
    expect(list!.textContent).toContain("An agent in shop");
  });

  test("only the number that is short turns amber, with words for it", async () => {
    await renderPage(await showing(personalMac));
    const section = sectionOf("Personal Mac");
    const amber = [...section.querySelectorAll("span.text-warning")].map(
      (element) => element.textContent,
    );
    expect(amber).toEqual(["Memory nearly gone", "94%"]);
  });

  test("a machine that is away keeps its numbers and says since when", async () => {
    await renderPage(await showing(devMac));
    const section = sectionOf("Dev Mac");
    expect(section.textContent).toContain("Offline for 38m");
    expect(section.textContent).toContain("44%");
    expect(section.querySelector(".animate-pulse")).toBeNull();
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
    problem = null;
    done();
    await settle();
    expect(section.textContent).not.toContain("Couldn’t read");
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
});

describe("the footer's panel", () => {
  test("has a line for each machine, which opens the page there", async () => {
    const { container, dismissed, inspection } = await renderPanel(
      await showing(devPc, personalMac, devMac),
    );
    const rows = within(container as HTMLElement).getAllByRole("listitem");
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
    fireEvent.click(within(container as HTMLElement).getByRole("button", { name: "Details" }));
    expect(keys).toEqual([]);
    container.setAttribute("role", "dialog");
    container.setAttribute("data-sidebar", "panel");
    fireEvent.click(within(container as HTMLElement).getByRole("button", { name: "Details" }));
    expect(keys).toEqual(["Escape"]);
  });

  test("makes only the short number amber", async () => {
    const { container } = await renderPanel(await showing(devPc, personalMac));
    const amber = [...container.querySelectorAll(".text-warning")];
    expect(amber.map((element) => element.textContent)).toEqual(["94%"]);
  });
});

/** bb's own button around the icon, which draws its tooltip into the body. */
async function footerIcon(store: Store) {
  const words = createFooterWords(store);
  const script = new AbortController();
  const Icon = createFooterIcon(store, words);
  const draw = (tick: number) => (
    <div data-footer-item="plugin:machines/machines">
      <button type="button" aria-label="Machines" data-tick={tick}>
        <span aria-hidden="true">
          <Icon />
        </span>
        <span className="sr-only">Machines</span>
      </button>
    </div>
  );
  const { container, rerender } = render(draw(0));
  words.start(script.signal);
  await settle();
  return {
    container,
    button: container.querySelector("button")!,
    rerender: () => rerender(draw(1)),
    stopScript: () => script.abort(),
  };
}
const wordsOf = (button: Element) => button.getAttribute("aria-description");
const amberMeters = (container: Element) =>
  [...container.querySelectorAll("g")].map((meter) => meter.classList.contains("text-warning"));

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
    jest.useFakeTimers();
    const asked: boolean[] = [];
    const store = createStore({
      ask: async (detail) => {
        asked.push(detail);
        return overview([]);
      },
    });
    const stop = new AbortController();
    let visibility = "visible";
    const listeners = new Set<() => void>();
    const page = {
      get visibilityState() {
        return visibility;
      },
      addEventListener: (_: string, listener: () => void) => listeners.add(listener),
      removeEventListener: (_: string, listener: () => void) => listeners.delete(listener),
    } as unknown as Document;
    const pass = async (seconds: number) => {
      for (let index = 0; index < seconds; index++) {
        jest.advanceTimersByTime(1000);
        await Promise.resolve();
        await Promise.resolve();
      }
      return asked.splice(0);
    };
    store.start(page, stop.signal);
    expect(await pass(61)).toEqual([false, false, false]);
    const leave = store.look();
    expect(await pass(16)).toEqual([true, true, true, true]);
    leave();
    await pass(10);
    expect(await pass(60)).toEqual([false, false]);
    visibility = "hidden";
    for (const listener of listeners) listener();
    expect(await pass(300)).toEqual([]);
    visibility = "visible";
    for (const listener of listeners) listener();
    expect(await pass(1)).toEqual([false]);
    stop.abort();
    expect(await pass(300)).toEqual([]);
    expect(listeners.size).toBe(0);
  });

  test("a late answer does not replace a newer one", async () => {
    const answers: ((overview: Overview) => void)[] = [];
    const store = await storeOf(() => new Promise((resolve) => answers.push(resolve)));
    void store.reload();
    answers[1]!(overview([personalMac]));
    await settle();
    answers[0]!(overview([devPc]));
    await settle();
    expect(store.getView().machines!.map(({ id }) => id)).toEqual(["host_mac"]);
  });
});

test("the app registers one page and one footer item that share a store", () => {
  expect(app.navPanels.map(({ path, title }) => [path, title])).toEqual([["machines", "Machines"]]);
});
