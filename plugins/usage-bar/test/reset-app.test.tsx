import { installDom } from "@bb-plugins/testing";
import { afterEach, beforeAll, describe, expect, setSystemTime, test } from "bun:test";

installDom();
const { act, cleanup, fireEvent } = await import("@testing-library/react");
const { loadPluginApp, mountPluginContentScripts, renderSlot } =
  await import("@get-bb/plugin-sdk/testing/app");
const { default: definition } = await import("../src/app/app.tsx");
const { chipState } = await import("../src/app/chip-state.ts");
const { createResetChip } = await import("../src/app/reset-chip.tsx");
const { createResetDetails } = await import("../src/app/reset-details.tsx");
const { createResetSetting } = await import("../src/app/reset-setting.tsx");
const { createResetStore } = await import("../src/app/reset-store.ts");
const { failedRead, mountUnanswered } = await import("@bb-plugins/testing/unanswered");
const { useEffect } = await import("react");
const { mountFooterText } = await import("../src/app/footer-text.ts");
const { parseForecast } = await import("../src/server/lib/codex-reset.ts");
const { default: feed } = await import("./fixtures/codex-reset-forecast.json");
type ResetStore = import("../src/app/reset-store.ts").ResetStore;
type ResetView = import("../src/app/reset-store.ts").ResetView;
type ResetReading = import("../src/shared/codex-reset-contract.ts").ResetReading;

const NOW = Date.parse("2026-12-29T10:31:00Z");
const announced = parseForecast(feed);

beforeAll(() => {
  process.env.TZ = "America/New_York";
  setSystemTime(NOW);
});
afterEach(cleanup);

const ready = (
  reading: ResetReading = announced,
  extra: Partial<Extract<ResetView, { status: "ready" }>> = {},
): ResetView => ({
  status: "ready",
  reading,
  readAt: NOW,
  at: NOW,
  chip: chipState(reading, NOW),
  isOld: false,
  isFailed: false,
  ...extra,
});

function storeOf(view: ResetView, retry = () => Promise.resolve()) {
  return { subscribe: () => () => {}, getView: () => view, retry } as unknown as ResetStore;
}
const chip = (view: ResetView) =>
  renderSlot({ component: createResetChip(storeOf(view)) }, {}).container;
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
const long = (element: Element) =>
  element.querySelector('[data-usage-bar-text="long"]')!.textContent;
const short = (element: Element) =>
  element.querySelector('[data-usage-bar-text="short"]')!.textContent;

describe("the chip", () => {
  const landedAt = NOW - 2 * 3_600_000;
  test.each<[string, ResetView, string, string]>([
    ["an announced reset", ready(), "Reset 21h", "21h"],
    [
      "a target that passed",
      ready({ ...announced, promise: { ...announced.promise!, targetAt: NOW - 1 } }),
      "Reset due",
      "due",
    ],
    ["a confirmed reset", ready({ ...announced, lastResetAt: landedAt }), "Reset 2h ago", "2h ago"],
    [
      "a reset minutes ago",
      ready({ ...announced, lastResetAt: NOW - 59 * 60_000 }),
      "Reset 59m ago",
      "0h ago",
    ],
    [
      "nothing announced",
      ready({ ...announced, promise: null, lastResetAt: NOW - 86_400_000 }),
      "Reset 43%",
      "43%",
    ],
    ["no reading", { status: "unread" }, "Couldn’t read", "Unread"],
  ])("says %s", (_, view, words, tile) => {
    const element = chip(view);
    expect([long(element), short(element)]).toEqual([words, tile]);
  });

  test("loads as a skeleton, with no words", () => {
    const element = chip({ status: "loading" });
    const bars = [...element.querySelectorAll(".animate-pulse")];
    // Its usual words are there for their width only.
    expect(bars.map((bar) => bar.innerHTML)).toEqual([
      '<span class="invisible">Reset 21h</span>',
      '<span class="invisible">21h</span>',
    ]);
  });

  test("marks an old reading by its glyph, not by its shade alone", () => {
    const glyph = (view: ResetView) => chip(view).querySelector("[data-icon]")!;
    const fresh = glyph(ready()).getAttribute("data-icon");
    const old = glyph(ready(announced, { isOld: true })).getAttribute("data-icon");
    expect([fresh, old]).toEqual(["RotateCcw", "CloudOff"]);
  });

  test("hides its words wherever bb draws the item as an icon", () => {
    for (const span of chip(ready()).querySelectorAll<HTMLElement>("[data-usage-bar-text]")) {
      expect(span.getAttribute("style")).toMatch(/display: var\(--usage-bar-reset-\w+, none\)/);
    }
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
    const element = details(ready());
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
      ready({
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
      ready({ ...announced, promise: { ...announced.promise!, summary, url: null } }),
    );
    expect(element.querySelector("q")!.textContent).toBe(summary);
    expect(element.querySelector("img")).toBeNull();
    expect([...element.querySelectorAll("a")].map((link) => link.textContent)).toEqual([
      "codex-reset.com",
    ]);
  });

  test("say that a reading is old, or that there is none, with Retry", async () => {
    let retries = 0;
    const retry = async () => void retries++;
    const old = details(ready(announced, { isOld: true, isFailed: true }), retry);
    expect(old.querySelector("output")!.textContent).toContain("This reading is old.");
    await act(async () => void fireEvent.click(old.querySelector("button")!));
    const none = details({ status: "unread" }, retry);
    expect(none.textContent).toContain("Couldn’t read the forecast.");
    await act(async () => void fireEvent.click(none.querySelector("button")!));
    expect(retries).toBe(2);
    expect(details(ready()).querySelector("button")).toBeNull();
    // Old without a failure is the site's own delay, which reading again does not cure.
    expect(details(ready(announced, { isOld: true })).querySelector("button")).toBeNull();
  });

  test("show nothing of a promise once a reset kept it", () => {
    const hour = 3_600_000;
    const promise = { ...announced.promise!, saidAt: NOW - 30 * hour };
    for (const [ago, words] of [
      [2 * hour, "Codex reset 2h ago"],
      [8 * hour, "No reset time announced"],
    ] as const) {
      const element = details(ready({ ...announced, promise, lastResetAt: NOW - ago }));
      expect(element.querySelector("h3")!.textContent).toBe(words);
      expect(element.querySelector("q")).toBeNull();
      expect(Object.keys(rows(element))).toEqual([
        "Chance in 24h",
        "Chance in 48h",
        "Last reset",
        "Read",
      ]);
      expect(element.textContent).not.toContain("View post");
    }
  });

  test("claim nothing while loading", () => {
    const element = details({ status: "loading" });
    expect(element.querySelector(".animate-pulse")).not.toBeNull();
    expect(element.querySelector("dl")).toBeNull();
    expect(element.textContent).not.toMatch(/%|Couldn|No reset/);
  });
});

describe("before the bb server answers", () => {
  test("the chip and its details load, and claim nothing", async () => {
    const drawn = [
      await mountUnanswered(renderSlot, live(createResetChip), {}),
      await mountUnanswered(renderSlot, live(createResetDetails), { dismiss() {} }),
    ];
    for (const { container } of drawn) {
      expect(container.querySelector(".animate-pulse")).not.toBeNull();
    }
  });

  test("a Retry after a failed first read goes back to loading", async () => {
    const { read, retry } = failedRead();
    const slot = renderSlot(live(createResetDetails, read), { dismiss() {} });
    await act(() => retry(slot.container));
    expect(slot.container.querySelector(".animate-pulse")).not.toBeNull();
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
    let dismissed = 0;
    const open = renderSlot(
      { component: createResetDetails(store) },
      { dismiss: () => void dismissed++ },
    );
    await act(async () => {});
    expect([store.getView().status, open.container.querySelector("h3") !== null]).toEqual([
      "ready",
      true,
    ]);
    isOn = false;
    await setting.behavior.emitRealtime("codex-reset-setting", null);
    expect([store.getView().status, open.container.innerHTML, dismissed]).toEqual(["off", "", 1]);
    isOn = true;
    await setting.behavior.emitRealtime("codex-reset-setting", null);
    expect(store.getView().status).toBe("ready");
  });

  test("credits the site with the details' own link", () => {
    const link = renderSlot(
      { component: createResetSetting(storeOf(ready())) },
      {},
    ).container.querySelector("a")!;
    const other = [...details(ready()).querySelectorAll("a")].at(-1)!;
    expect(link.outerHTML).toBe(other.outerHTML);
    expect(link.className).toContain("focus-visible:ring-2");
  });
});

test("turned off, the item is hidden in the footer, the More menu and its editor", () => {
  const key = "plugin:usage-bar/codex-reset";
  document.body.innerHTML = `
    <li class="chip" data-footer-item="${key}"></li>
    <div role="menu"><div class="chip" role="menuitem"><span data-icon="usage-bar/codex-reset"></span></div></div>
    <div data-persistent-drawer-content><button class="chip" role="menuitem"><span data-icon="usage-bar/codex-reset"></span></button></div>
    <li class="chip" data-footer-more-item="${key}"></li>
    <div data-testid="sidebar-footer-customize-inline"><ul><li class="chip"><button data-footer-icon="${key}"></button></li></ul></div>
    <li class="other"><button data-footer-icon="${key}"></button></li>
    <li class="other" data-footer-item="builtin:settings"></li>
    <div class="other" role="menuitem"><span data-icon="Bug"></span>Report a bug</div>`;
  const hidden = (selector: string) =>
    [...document.querySelectorAll(selector)].filter(
      (element) => getComputedStyle(element).display === "none",
    ).length;
  const off = new AbortController();
  mountFooterText(document, storeOf({ status: "off" }), off.signal);
  expect([hidden(".chip"), hidden(".other")]).toEqual([5, 0]);
  off.abort();
  expect(document.querySelector("[data-usage-bar-footer]")).toBeNull();
  const on = new AbortController();
  mountFooterText(document, storeOf(ready()), on.signal);
  expect(hidden(".chip")).toBe(0);
  on.abort();
  document.body.innerHTML = "";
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
      setSystemTime(NOW + 3_600_000);
      wake();
      expect([styles(), asked]).toEqual([0, 1]);
      const scripts = await mountPluginContentScripts(app, { pluginId: "usage-bar" });
      expect(styles()).toBe(1);
      await scripts.lifecycle.dispose();
      expect(styles()).toBe(0);
    } finally {
      globalThis.fetch = realFetch;
      setSystemTime(NOW);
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
