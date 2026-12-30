// @vitest-environment jsdom
// The model picker's contents before, between and after its reads answer.
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { failedRead, mountUnanswered } from "@bb-plugins/testing/unanswered";
import { renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { Profiler } from "react";
import { afterEach, beforeEach, expect, it } from "vite-plus/test";
import { ComposerHandleProvider, usePickerComposer } from "../composer-handle";
import { starKey } from "../starred-models/contract";
import { resetStarredModelsForTest } from "../starred-models/useStarredModels";
import { forgetCatalogs, useModelCatalog } from "./catalog";
import { ModelPickerContent } from "./ModelPicker";

const provider = (id: string, displayName: string) => ({
  id,
  displayName,
  available: true,
  logoUrl: null,
  capabilities: { permissionModes: ["auto"] },
});
const PROVIDERS = [
  provider("codex", "Codex"),
  provider("claude", "Claude"),
  provider("devin", "Devin"),
];
const MODELS: Record<string, string[]> = {
  codex: ["Luna", "Sol"],
  claude: ["Opus", "Sonnet"],
  devin: ["Swift"],
};
type Args = { providerId: string };
type Read = (args: Args) => Promise<unknown>;

const answer = ({ providerId }: Args, names = MODELS[providerId]!) => ({
  models: names.map((name) => ({ id: name, model: name, displayName: name })),
  selectedOnlyModels: [],
  modelLoadError: null,
  permissionCeiling: "full",
  providers: PROVIDERS,
});

/** Providers named in `held` answer when released, or fail with `release(id, false)`. */
function machine(...held: string[]) {
  const waiting = new Map<string, { resolve(value: unknown): void; reject(cause: Error): void }>();
  const listeners = new Map<string, (event: never) => void>();
  const read: Read = (args) =>
    held.includes(args.providerId)
      ? new Promise((resolve, reject) => waiting.set(args.providerId, { resolve, reject }))
      : Promise.resolve(answer(args));
  return {
    held,
    read,
    subscribe: (args: { event: string; callback(event: never): void }) => {
      listeners.set(args.event, args.callback);
      return () => {};
    },
    configChanged: () =>
      act(async () => listeners.get("system:changed")?.({ changes: ["config-changed"] } as never)),
    release: (providerId: string, ok = true) =>
      act(async () => {
        const read = waiting.get(providerId)!;
        if (ok) read.resolve(answer({ providerId }));
        else read.reject(new Error(`${providerId} is down`));
      }),
  };
}

let picks: string[];
let renders = 0;
const PICKER = { component: Picker };
function Picker() {
  return (
    <ComposerHandleProvider>
      <Content />
    </ComposerHandleProvider>
  );
}
function Content() {
  const catalog = useModelCatalog(usePickerComposer(), true);
  return (
    <>
      <button onClick={catalog.loadAll}>Load all</button>
      <Profiler id="picker" onRender={() => (renders += 1)}>
        <ModelPickerContent
          catalog={catalog}
          providerId="claude"
          model="Opus"
          sheet={false}
          onSelect={(_, model) => picks.push(model)}
        />
      </Profiler>
    </>
  );
}
const composer = {
  scope: { kind: "new-thread" as const, projectId: "p" },
  selection: { providerId: "claude", model: "Opus" },
};
const starred = (...models: [string, string][]) => ({
  starredModels: () => ({ models: models.map(([providerId, model]) => ({ providerId, model })) }),
});

async function open(host: ReturnType<typeof machine>, rpc: object, projectId = "p") {
  const slot = renderSlot(PICKER as never, {}, {
    composer: { ...composer, selection: { ...composer.selection, projectId } },
    rpc,
    sdk: { providers: { models: host.read }, subscribe: host.subscribe },
  } as never);
  await screen.findByRole("listbox");
  await act(async () => new Promise((resolve) => setTimeout(resolve, 20)));
  fireEvent.click(screen.getByText("Load all"));
  await act(async () => {});
  return slot;
}

const rows = () => screen.queryAllByRole("option").map((row) => row.textContent ?? "");
const shimmers = () => screen.getByRole("listbox").querySelectorAll(".animate-pulse").length;
const search = () => screen.getByPlaceholderText("Search models...");
const pressed = () =>
  document.querySelector('[data-t3-rail-tab] [aria-pressed="true"]')?.getAttribute("aria-label");
/** The model each jump key is shown on. */
const jumps = () =>
  screen
    .queryAllByRole("option")
    .map((row) => [row.querySelector("kbd")?.textContent, row.textContent]);

beforeEach(() => {
  picks = [];
  localStorage.clear();
  forgetCatalogs();
  resetStarredModelsForTest();
});
afterEach(async () => {
  cleanup();
  // The reads a test held fail now, before the next one starts afresh.
  await new Promise((resolve) => setTimeout(resolve, 20));
});

it("claims nothing before its reads answer, and holds a full list's height", async () => {
  const slot = await mountUnanswered(renderSlot, PICKER, {}, { composer });
  expect(shimmers()).toBeGreaterThan(5);
  expect(document.querySelector("[data-t3-model-picker-rail] .animate-pulse")).not.toBeNull();
  const box = slot.container.querySelector<HTMLElement>("[data-t3-model-picker]")!;
  // 86 units of 4px, and the list's 1px border, or all the room the popover has.
  expect(box.style.minHeight).toBe(
    "min(345px, var(--radix-popover-content-available-height, 100dvh))",
  );
});

it("holds a place for each favorite whose provider is still loading, then fills it", async () => {
  const host = machine("codex");
  await open(host, starred(["codex", "Luna"]));
  expect(screen.queryByText("No favorites yet")).toBeNull();
  // One two-line row.
  expect(shimmers()).toBe(2);
  await host.release("codex");
  expect(rows()).toHaveLength(1);
  expect(shimmers()).toBe(0);
});

it("says why a favorite is missing once its provider failed, and Retry shows it trying", async () => {
  const host = machine("codex", "devin");
  await open(host, starred(["codex", "Luna"], ["devin", "Swift"]));
  await host.release("codex", false);
  // One failed and one unfinished is still loading.
  expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
  expect(shimmers()).toBeGreaterThan(0);
  await host.release("devin");
  expect(screen.getByText("Couldn’t load models from Codex.")).toBeTruthy();
  expect(shimmers()).toBe(0);
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  await act(async () => {});
  expect(screen.queryByText(/Couldn’t load/)).toBeNull();
  expect(shimmers()).toBe(2);
});

it("does not call a search empty while a provider that may match is loading", async () => {
  const host = machine("codex");
  await open(host, starred());
  fireEvent.change(search(), { target: { value: "luna" } });
  expect(screen.queryByText("No models found")).toBeNull();
  // As tall as the rows to come, which name their provider on a second line.
  expect(shimmers()).toBeGreaterThan(0);
  for (const bar of screen.getByRole("listbox").querySelectorAll(".animate-pulse")) {
    expect(bar.parentElement!.childElementCount).toBe(2);
    expect(bar.parentElement!.classList).toContain("h-11.5");
  }
  await host.release("codex");
  expect(rows()).toHaveLength(1);
  fireEvent.change(search(), { target: { value: "zzz" } });
  expect(screen.getByText("No models found")).toBeTruthy();
});

it("adds late rows after the ones on show, under the same highlight and jump keys", async () => {
  const host = machine("codex");
  await open(host, starred(["codex", "Luna"], ["claude", "Opus"], ["claude", "Sonnet"]));
  const before = jumps();
  expect(before).toHaveLength(2);
  const highlighted = search().getAttribute("aria-activedescendant");
  const model = document.getElementById(highlighted!)!.textContent;
  await host.release("codex");
  expect(jumps().slice(0, 2)).toEqual(before);
  expect(rows()[2]).toContain("Luna");
  // Another tab and back keeps them too.
  fireEvent.click(screen.getByRole("button", { name: "Codex" }));
  expect(rows()[1]).not.toContain("Sonnet");
  fireEvent.click(screen.getByRole("button", { name: "Favorites" }));
  expect(jumps().slice(0, 2)).toEqual(before);
  fireEvent.keyDown(search(), { key: "Enter" });
  expect(model).toContain(picks[0]);
  fireEvent.keyDown(window, { key: "2", ctrlKey: true });
  expect(before[1]![1]).toContain(picks[1]);
});

/** The model Enter picks and the star shortcut stars. */
const highlighted = () =>
  document.getElementById(search().getAttribute("aria-activedescendant") ?? "")?.textContent;

it("opens a tab on the current model below its first row, so Enter there keeps it", async () => {
  await open(machine(), starred(["claude", "Sonnet"]));
  fireEvent.click(screen.getByRole("button", { name: "Claude" }));
  expect(rows()[0]).toContain("Sonnet");
  expect(highlighted()).toContain("Opus");
  fireEvent.keyDown(search(), { key: "Enter" });
  expect(picks).toEqual(["Opus"]);
});

it.each([
  { tab: "Codex", stars: [], first: "Luna", second: "Sol" },
  {
    tab: "Favorites",
    stars: [
      ["codex", "Sol"],
      ["devin", "Swift"],
    ],
    first: "Sol",
    second: "Swift",
  },
] as { tab: string; stars: [string, string][]; first: string; second: string }[])(
  "opens $tab, which does not list the current model, on its first row",
  async ({ tab, stars, first, second }) => {
    const changes: unknown[] = [];
    await open(machine(), {
      ...starred(...stars),
      changeStarredModels: (input: unknown) => {
        changes.push(input);
        return new Promise(() => {});
      },
    });
    fireEvent.click(screen.getByRole("button", { name: tab }));
    expect(highlighted()).toContain(first);
    fireEvent.keyDown(search(), { key: "Enter" });
    expect(picks).toEqual([first]);
    fireEvent.keyDown(search(), { key: "ArrowDown" });
    expect(highlighted()).toContain(second);
    fireEvent.keyDown(search(), { key: "ArrowUp" });
    fireEvent.keyDown(search(), { key: "d", ctrlKey: true });
    await waitFor(() => expect(JSON.stringify(changes)).toContain(first));
  },
);

it("picks no other model when the current one leaves Favorites", async () => {
  await open(machine(), {
    ...starred(["claude", "Opus"], ["claude", "Sonnet"]),
    changeStarredModels: () => new Promise(() => {}),
  });
  expect(highlighted()).toContain("Opus");
  fireEvent.keyDown(search(), { key: "d", ctrlKey: true });
  await waitFor(() => expect(rows()).toHaveLength(1));
  fireEvent.keyDown(search(), { key: "Enter" });
  expect(picks).toEqual([]);
});

it("picks no other model when the highlighted one leaves", async () => {
  const host = machine();
  await open(host, starred(["codex", "Luna"], ["devin", "Swift"]));
  expect(highlighted()).toContain("Luna");
  const [codex] = PROVIDERS.splice(0, 1);
  try {
    await host.configChanged();
    await waitFor(() => expect(rows()).toHaveLength(1));
    fireEvent.keyDown(search(), { key: "Enter" });
    fireEvent.keyDown(window, { key: "1", ctrlKey: true });
    expect(picks).toEqual([]);
    fireEvent.keyDown(window, { key: "2", ctrlKey: true });
    expect(picks).toEqual(["Swift"]);
  } finally {
    PROVIDERS.unshift(codex!);
  }
});

it("holds a row for a favorite no listed provider has, while the machine is read again", async () => {
  const host = machine();
  await open(host, starred(["other", "Ghost"]));
  host.held.push("claude");
  await host.configChanged();
  expect(rows()).toHaveLength(0);
  expect(shimmers()).toBe(2);
});

it("shows no other machine's models while a list that failed here is retried", async () => {
  await open(machine(), starred());
  cleanup();
  const host = machine("codex");
  await open(host, starred(), "another");
  fireEvent.click(screen.getByRole("button", { name: "Codex" }));
  expect(rows()).toHaveLength(2);
  await host.release("codex", false);
  expect(rows()).toHaveLength(0);
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  await act(async () => {});
  expect(rows()).toHaveLength(0);
  expect(shimmers()).toBeGreaterThan(0);
});

it("draws nothing again for a pointer moving over the highlighted row", async () => {
  await open(machine(), starred());
  const second = screen.getAllByRole("option")[1]!;
  fireEvent.pointerMove(second);
  // React may still render once before it sees that nothing changed.
  fireEvent.pointerMove(second);
  const before = renders;
  fireEvent.pointerMove(second);
  fireEvent.pointerMove(second);
  expect(renders).toBe(before);
});

it("keeps the rail and rows on show, unpickable, while the machine's list is read again", async () => {
  const host = machine();
  await open(host, starred());
  expect(rows()).toHaveLength(2);
  host.held.push("claude");
  await host.configChanged();
  expect(rows()).toHaveLength(2);
  expect(screen.getByRole("button", { name: "Codex" }).getAttribute("aria-disabled")).toBe("true");
  fireEvent.click(screen.getAllByRole("option")[1]!);
  fireEvent.keyDown(search(), { key: "Enter" });
  fireEvent.keyDown(window, { key: "2", ctrlKey: true });
  expect(picks).toEqual([]);
  await host.release("claude");
  fireEvent.click(screen.getAllByRole("option")[1]!);
  expect(picks).toEqual(["Sonnet"]);
});

it("takes a failure down while its Retry runs, with or without models on show", async () => {
  const host = machine();
  await open(host, starred());
  host.held.push("claude");
  await host.configChanged();
  await host.release("claude", false);
  expect(screen.getByText("claude is down")).toBeTruthy();
  expect(rows()).toHaveLength(2);
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  await act(async () => {});
  expect(screen.queryByText("claude is down")).toBeNull();
  expect(rows()).toHaveLength(2);
  expect(shimmers()).toBeGreaterThan(0);
  await host.release("claude", false);
  expect(screen.getByText("claude is down")).toBeTruthy();
});

it("waits for the stars before it picks a starting tab or calls Favorites empty", async () => {
  let release!: () => void;
  const stars = new Promise((resolve) => {
    release = () => resolve({ models: [{ providerId: "claude", model: "Sonnet" }] });
  });
  await open(machine(), { starredModels: () => stars });
  expect(pressed()).toBeUndefined();
  expect(shimmers()).toBeGreaterThan(5);
  await act(async () => release());
  await waitFor(() => expect(pressed()).toBe("Favorites"));
  expect(rows()).toHaveLength(1);
});

it("keeps a tab pressed before the stars arrive", async () => {
  let release!: () => void;
  const stars = new Promise((resolve) => {
    release = () => resolve({ models: [{ providerId: "claude", model: "Sonnet" }] });
  });
  await open(machine(), { starredModels: () => stars });
  fireEvent.click(screen.getByRole("button", { name: "Codex" }));
  await act(async () => release());
  expect(pressed()).toBe("Codex");
});

it("says only that BB could not be reached when a new device's stars fail, with Retry", async () => {
  const { read, retry } = failedRead();
  const slot = await open(machine(), { starredModels: read });
  await waitFor(() => expect(pressed()).toBe("Claude"));
  fireEvent.click(screen.getByRole("button", { name: "Favorites" }));
  expect(screen.queryByText("No favorites yet")).toBeNull();
  expect(screen.getByText("BB could not be reached.")).toBeTruthy();
  await retry(slot.container);
  expect(shimmers()).toBeGreaterThan(5);
});

it("keeps this device's stars while the server's are read", async () => {
  localStorage.setItem(
    "bb-plugin:t3-composer:model-favorites",
    JSON.stringify([starKey("claude", "Sonnet")]),
  );
  await open(machine(), { starredModels: () => new Promise(() => {}) });
  expect(pressed()).toBe("Favorites");
  expect(rows()).toHaveLength(1);
});
