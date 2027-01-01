// @vitest-environment jsdom
// The model picker's contents before, between and after its reads answer.
import { act, cleanup, fireEvent, screen } from "@testing-library/react";
import { renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { Profiler } from "react";
import { afterEach, beforeEach, expect, it } from "vite-plus/test";
import { ComposerHandleProvider, usePickerComposer } from "../composer/composer-handle";
import { useModelCatalog } from "./catalog";
import { ModelPickerContent } from "./ModelPickerContent";
import { resetWindow } from "../../../test/reset-window";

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

beforeEach(() => {
  picks = [];
  localStorage.clear();
  resetWindow();
});
afterEach(async () => {
  cleanup();
  // The reads a test held fail now, before the next one starts afresh.
  await new Promise((resolve) => setTimeout(resolve, 20));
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
