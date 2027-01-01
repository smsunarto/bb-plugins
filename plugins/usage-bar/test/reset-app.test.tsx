import { installDom } from "@bb-plugins/testing";
import { afterEach, beforeAll, describe, expect, vi, test } from "vite-plus/test";

installDom();
const { act, cleanup, fireEvent } = await import("@testing-library/react");
const { loadPluginApp, mountPluginContentScripts, renderSlot } =
  await import("@get-bb/plugin-sdk/testing/app");
const { default: definition } = await import("../src/app/app.tsx");
const { countdown } = await import("../src/app/countdown.ts");
const { createResetChip } = await import("../src/app/reset-chip.tsx");
const { createResetDetails } = await import("../src/app/reset-details.tsx");
const { createResetSetting } = await import("../src/app/reset-setting.tsx");
const { createResetStore } = await import("../src/app/reset-store.ts");
const { useEffect } = await import("react");
const { createFooterText } = await import("../src/app/footer-text.ts");
const { parseForecast } = await import("../src/server/lib/codex-reset.ts");
const { default: feed } = await import("./fixtures/codex-reset-forecast.json");
type ResetStore = import("../src/app/reset-store.ts").ResetStore;
type ResetView = import("../src/app/reset-store.ts").ResetView;
type ResetReading = import("../src/shared/codex-reset-contract.ts").ResetReading;

const NOW = Date.parse("2026-12-29T10:31:00Z");
const announced = parseForecast(feed);

beforeAll(() => {
  process.env.TZ = "America/New_York";
  vi.setSystemTime(NOW);
});
afterEach(cleanup);

const counting = (
  reading: ResetReading = announced,
  extra: Partial<Extract<ResetView, { status: "countdown" }>> = {},
): ResetView => ({
  status: "countdown",
  reading,
  readAt: NOW,
  at: NOW,
  countdown: countdown(reading, NOW)!,
  isOld: false,
  isFailed: false,
  ...extra,
});

function storeOf(view: ResetView, retry = () => Promise.resolve()) {
  return { subscribe: () => () => {}, getView: () => view, retry } as unknown as ResetStore;
}
const noLend = () => () => {};
const chip = (view: ResetView) =>
  renderSlot({ component: createResetChip(storeOf(view), noLend) }, {}).container;
const details = (view: ResetView, retry?: () => Promise<void>) =>
  renderSlot({ component: createResetDetails(storeOf(view, retry)) }, { dismiss() {} }).container;
type Ask = NonNullable<NonNullable<Parameters<typeof createResetStore>[0]>["ask"]>;

/** A component beside the real store, which runs while the component is on screen. */
function live<Props extends object>(
  create: (store: ResetStore) => (props: Props) => React.ReactNode,
  ask?: Ask,
) {
  const store = createResetStore({
    ...(ask && { ask }),
    storage: { getItem: () => null, setItem() {}, removeItem() {} },
  });
  const Component = create(store);
  return {
    store,
    component: (props: Props) => {
      useEffect(() => {
        const stop = new AbortController();
        store.start(document, stop.signal);
        return () => stop.abort();
      }, []);
      return <Component {...props} />;
    },
  };
}

describe("the chip", () => {
  const glyphs = (element: Element) =>
    [...element.querySelectorAll("[data-icon]")].map((icon) => icon.getAttribute("data-icon"));

  test("marks an old reading by its glyph, not by its shade alone", () => {
    expect(new Set(glyphs(chip(counting(announced, { isOld: true }))))).toEqual(
      new Set(["CloudOff"]),
    );
  });
});

describe("the details", () => {
  const rows = (element: Element) =>
    Object.fromEntries(
      [...element.querySelectorAll("dl > div")].map((row) => [
        row.querySelector("dt")!.textContent,
        row.querySelector("dd")!.textContent!.replaceAll("\u202f", " "),
      ]),
    );

  test("give a reset long ago by its day, and a far target by day and time", () => {
    const day = 86_400_000;
    const element = details(
      counting({
        ...announced,
        lastResetAt: NOW - 20 * day,
        promise: { ...announced.promise!, targetAt: NOW + 10 * day },
      }),
    );
    expect(rows(element)).toMatchObject({ "Due by": "Jan 8, 5:31 AM", "Last reset": "Dec 9" });
  });

  test("say that a reading is old, with Retry after a failure only", async () => {
    let retries = 0;
    const retry = async () => void retries++;
    const old = details(counting(announced, { isOld: true, isFailed: true }), retry);
    expect(old.querySelector("output")!.textContent).toContain("This reading is old.");
    await act(async () => void fireEvent.click(old.querySelector("button")!));
    expect(retries).toBe(1);
    expect(details(counting()).querySelector("button")).toBeNull();
    // Old without a failure is the site's own delay, which reading again does not cure.
    expect(details(counting(announced, { isOld: true })).querySelector("button")).toBeNull();
  });
});

describe("the setting", () => {
  const answer = (enabled: boolean) =>
    enabled
      ? ({ enabled, reading: announced, ageMs: 0, failed: false, pending: false } as const)
      : ({ enabled } as const);

  test("applies at once, both ways, and closes the open details", async () => {
    let isOn = true;
    const ask: Ask = async () => answer(isOn);
    const { store, component } = live(createResetSetting, ask);
    const setting = renderSlot({ component }, {});
    await act(async () => {});
    let dismissed = 0;
    const open = renderSlot(
      { component: createResetDetails(store) },
      { dismiss: () => void dismissed++ },
    );
    expect([store.getView().status, open.container.querySelector("h3") !== null]).toEqual([
      "countdown",
      true,
    ]);
    isOn = false;
    await setting.behavior.emitRealtime("codex-reset-setting", null);
    expect([store.getView().status, open.container.innerHTML, dismissed]).toEqual(["off", "", 1]);
    isOn = true;
    await setting.behavior.emitRealtime("codex-reset-setting", null);
    expect(store.getView().status).toBe("countdown");
  });
});

describe("the More menu's entry", () => {
  function menu(isInert = false) {
    document.body.innerHTML =
      '<button role="menuitem"><span data-icon="usage-bar/codex-reset"><i></i></span></button>';
    const entry = document.querySelector("button")!;
    entry.inert = isInert;
    let view: ResetView = { status: "none" };
    let notify = () => {};
    const store = {
      getView: () => view,
      subscribe(listener: () => void) {
        notify = listener;
        return () => {};
      },
    } as unknown as ResetStore;
    const stop = new AbortController();
    return {
      entry,
      stop,
      footer: createFooterText(store),
      icon: document.querySelector("i")!,
      show(next: ResetView) {
        view = next;
        notify();
      },
    };
  }

  test("is inert only while the script runs, the icon is there and no countdown is known", () => {
    const { entry, stop, footer, icon, show } = menu();
    // The icon may be there before the script or come later.
    const takeBack = footer.lend(icon);
    expect(entry.inert).toBe(false);
    footer.start(document, stop.signal);
    expect(entry.inert).toBe(true);
    show(counting());
    expect(entry.inert).toBe(false);
    show({ status: "off" });
    expect(entry.inert).toBe(true);
    takeBack();
    expect(entry.inert).toBe(false);
    footer.lend(icon);
    expect(entry.inert).toBe(true);
    stop.abort();
    expect(entry.inert).toBe(false);
  });
});

describe("the app entry", () => {
  test("its script undoes everything, and does nothing once stopped", async () => {
    const app = await loadPluginApp(definition);
    const styles = () => document.querySelectorAll("[data-usage-bar-footer]").length;
    const realFetch = globalThis.fetch;
    let asked = 0;
    globalThis.fetch = (async () => {
      asked++;
      return Response.json({ ok: true, result: { enabled: false } });
    }) as unknown as typeof fetch;
    const wake = () => document.dispatchEvent(new document.defaultView!.Event("visibilitychange"));
    try {
      const { mount } = app.contentScripts[0]!;
      const context = (signal: AbortSignal) => ({ pluginId: "usage-bar", generation: 1, signal });
      await mount(context(AbortSignal.abort()));
      wake();
      expect([styles(), asked]).toEqual([0, 0]);
      // The disposer alone, without the signal, is enough.
      const dispose = (await mount(context(new AbortController().signal))) as () => void;
      await act(async () => {});
      expect([styles(), asked]).toEqual([1, 1]);
      dispose();
      vi.setSystemTime(NOW + 3_600_000);
      wake();
      expect([styles(), asked]).toEqual([0, 1]);
      const scripts = await mountPluginContentScripts(app, { pluginId: "usage-bar" });
      expect(styles()).toBe(1);
      await scripts.lifecycle.dispose();
      expect(styles()).toBe(0);
    } finally {
      globalThis.fetch = realFetch;
      vi.setSystemTime(NOW);
      localStorage.clear();
    }
  });
});
