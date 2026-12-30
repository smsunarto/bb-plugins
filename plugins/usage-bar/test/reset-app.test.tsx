import { installDom } from "@bb-plugins/testing";
import { afterEach, beforeAll, describe, expect, vi, test } from "vite-plus/test";

installDom();
const { act, cleanup, fireEvent } = await import("@testing-library/react");
const { loadPluginApp, mountPluginContentScripts, renderSlot } =
  await import("@get-bb/plugin-sdk/testing/app");
const { default: definition } = await import("../src/app/app.tsx");
const { countdown } = await import("../src/app/countdown.ts");
const { badgeVariants } = await import("@bb-plugins/ui/badge");
const { createResetChip } = await import("../src/app/reset-chip.tsx");
const { createResetDetails } = await import("../src/app/reset-details.tsx");
const { createResetSetting } = await import("../src/app/reset-setting.tsx");
const { createResetStore } = await import("../src/app/reset-store.ts");
const { mountUnanswered } = await import("@bb-plugins/testing/unanswered");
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
  const badge = (element: Element) => element.querySelector('[data-slot="badge"]');
  const glyphs = (element: Element) =>
    [...element.querySelectorAll("[data-icon]")].map((icon) => icon.getAttribute("data-icon"));

  test("holds its glyph and words in the kit's small outlined badge", () => {
    const element = chip(counting());
    expect(badge(element)!.className).toBe(badgeVariants({ size: "sm", variant: "outline" }));
    expect(badge(element)!.textContent).toBe("Reset 21h");
    expect(glyphs(badge(element)!)).toEqual(["RotateCcw"]);
  });

  test("marks an old reading by its glyph, not by its shade alone", () => {
    expect(new Set(glyphs(chip(counting(announced, { isOld: true }))))).toEqual(
      new Set(["CloudOff"]),
    );
  });

  test("is a plain glyph wherever bb draws the item as an icon", () => {
    expect(badge(chip(counting()))!.getAttribute("style")).toBe(
      "display: var(--usage-bar-reset-chip, none);",
    );
    // "Customize footer" lists the item with no countdown too.
    const element = chip({ status: "none" });
    expect([badge(element), glyphs(element), element.textContent]).toEqual([
      null,
      ["RotateCcw"],
      "",
    ]);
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

  test("quote the promise and give each figure in the person's time zone", () => {
    const element = details(counting());
    expect(element.querySelector("h3")!.textContent).toBe("Promised within 21h");
    expect(element.querySelector("q")!.textContent).toBe("We will reset again tomorrow");
    expect(rows(element)).toEqual({
      "Due by": "Wed 2:59 AM",
      "Chance in 24h": "43%",
      "Chance in 48h": "67%",
      "Last reset": "Mon 6:32 PM",
      Read: "5:31 AM",
    });
    expect(element.querySelector("time")!.title).toMatch(/Wednesday, December 30, 2026.*EST/);
    const links = [...element.querySelectorAll("a")].map((link) => [link.textContent, link.href]);
    expect(links).toEqual([
      ["View post", "https://x.com/thsottiaux/status/2137714741552595054"],
      ["codex-reset.com", "https://codex-reset.com/"],
    ]);
    for (const link of element.querySelectorAll("a")) expect(link.rel).toBe("noopener noreferrer");
    expect(element.querySelector("q")!.dir).toBe("auto");
    expect(element.textContent).toContain("by a third party");
    expect(element.textContent).toContain("not your own weekly limit");
  });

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

  test("show the feed's text as text", () => {
    const summary = '<img src=x onerror="alert(1)"> [link](https://evil.example)';
    const element = details(
      counting({ ...announced, promise: { ...announced.promise!, summary, url: null } }),
    );
    expect(element.querySelector("q")!.textContent).toBe(summary);
    expect(element.querySelector("img")).toBeNull();
    expect([...element.querySelectorAll("a")].map((link) => link.textContent)).toEqual([
      "codex-reset.com",
    ]);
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

  test("close, and draw nothing, when there is no countdown", () => {
    for (const status of ["none", "off"] as const) {
      let dismissed = 0;
      const { container } = renderSlot(
        { component: createResetDetails(storeOf({ status })) },
        { dismiss: () => void dismissed++ },
      );
      expect([container.innerHTML, dismissed]).toEqual(["", 1]);
    }
  });
});

test("before the bb server answers, the chip has no words and claims nothing", async () => {
  const { container } = await mountUnanswered(
    renderSlot,
    live((store) => createResetChip(store, noLend)),
    {},
  );
  expect(container.querySelector('[data-slot="badge"]')).toBeNull();
  expect(container.textContent).toBe("");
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

  test("credits the site with the details' own link", () => {
    const link = renderSlot(
      { component: createResetSetting(storeOf(counting())) },
      {},
    ).container.querySelector("a")!;
    const other = [...details(counting()).querySelectorAll("a")].at(-1)!;
    expect(link.outerHTML).toBe(other.outerHTML);
    expect(link.className).toContain("focus-visible:ring-2");
  });
});

describe("what the footer's styles hide", () => {
  const key = "plugin:usage-bar/codex-reset";
  const icon = '<span data-icon="usage-bar/codex-reset"></span>';
  const FOOTER = `
    <li data-t="cell" data-footer-item="${key}"></li>
    <div role="menu"><div data-t="entry" role="menuitem">${icon}</div><div data-t="divider" role="separator"></div><div data-t="other" role="menuitem">Customize footer</div></div>
    <div data-persistent-drawer-content><button data-t="entry" role="menuitem">${icon}</button><hr data-t="divider"><button data-t="other" role="menuitem"></button></div>
    <div role="menu"><div data-t="other" role="menuitem"><span data-icon="Bug"></span></div><div data-t="entry" role="menuitem">${icon}</div><div data-t="other" role="separator"></div></div>
    <div role="menu"><div data-t="entry" role="menuitem">${icon}</div><div data-t="other" role="menuitem"></div><div data-t="other" role="separator"></div></div>
    <div data-testid="sidebar-footer-customize-inline"><ul><li data-t="editor"><button data-footer-icon="${key}"></button></li></ul><ul><li data-t="editor" data-footer-more-item="${key}"></li></ul></div>
    <li data-t="other" data-footer-item="builtin:mobile"></li>`;

  test.each<[string, ResetView, string[]]>([
    ["with a countdown, nothing", counting(), []],
    [
      "without one, the item in the row and the menu, and a divider left with nothing above it",
      { status: "none" },
      ["cell", "divider", "entry"],
    ],
    [
      "turned off, its place in the editor too",
      { status: "off" },
      ["cell", "divider", "editor", "entry"],
    ],
  ])("%s", (_, view, names) => {
    document.body.innerHTML = FOOTER;
    const stop = new AbortController();
    createFooterText(storeOf(view)).start(document, stop.signal);
    const parts = [...document.querySelectorAll<HTMLElement>("[data-t]")];
    const isHidden = (part: Element) => getComputedStyle(part).display === "none";
    const hidden = new Set(parts.filter(isHidden).map((part) => part.dataset.t!));
    const kept = new Set(parts.filter((part) => !isHidden(part)).map((part) => part.dataset.t!));
    expect([...hidden].sort()).toEqual(names);
    // Every one of a kind, or none.
    expect(names.filter((name) => kept.has(name))).toEqual([]);
    stop.abort();
    expect(document.querySelector("[data-usage-bar-footer]")).toBeNull();
    document.body.innerHTML = "";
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

  test("keeps an inert that was there before", () => {
    const { entry, stop, footer, icon, show } = menu(true);
    footer.start(document, stop.signal);
    const takeBack = footer.lend(icon);
    show(counting());
    expect(entry.inert).toBe(true);
    show({ status: "none" });
    takeBack();
    footer.lend(icon);
    stop.abort();
    expect(entry.inert).toBe(true);
  });
});

describe("the app entry", () => {
  test("registers the footer item with its own icon", async () => {
    const app = await loadPluginApp(definition);
    expect(app.experimentalSidebarFooterItems).toMatchObject([
      {
        id: "codex-reset",
        kind: "disclosure",
        label: "Codex reset",
        icon: "usage-bar/codex-reset",
      },
    ]);
    expect(app.icons.map(({ name }) => name)).toEqual(["usage-bar/codex-reset"]);
    expect(app.contentScripts).toHaveLength(1);
  });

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

  test("registers nothing, and does not fail, on a bb without these APIs", () => {
    const calls: string[] = [];
    const older = {
      contentScripts: { register: () => calls.push("script") },
      slots: { settingsSection: () => calls.push("settings") },
    };
    for (const app of [older, { ...older, experimental_icons: {} }]) {
      definition.setup(app as never);
    }
    expect(calls).toEqual([]);
  });
});
