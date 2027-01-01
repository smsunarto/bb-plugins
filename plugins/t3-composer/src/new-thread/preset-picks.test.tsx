// @vitest-environment jsdom
// What was picked by hand against the preset row, in the real popup and page, over a stand-in
// that loses picks the way bb does (`test/bb-composer.tsx`).
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import type { ComposerSelection, NewThreadComposerProps } from "@get-bb/plugin-sdk/app";
import { useContext, useRef, type ComponentType } from "react";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vite-plus/test";
import {
  BbComposer,
  BbHandle,
  bbWorld,
  editor,
  EmbeddedComposer,
  personal,
  useBbComposer,
  worldSdk,
  type World,
} from "../../test/bb-composer";
import { stubMatchMedia } from "../../test-setup";
import { useComposerHandle } from "../composer-handle";
import { useComposerDispatch } from "../background-fire/useComposerDispatch";
import { ComposerPermissionControl } from "../ComposerPermissionControl";
import { NewThreadMachineSheet } from "../machine-picker/NewThreadMachineSheet";
import { clearAllDispatchToasts } from "../background-fire/toast-store";
import { setFanoutTargets } from "../multi-model-fanout/store";
import { inTurn } from "./hand-picks";
import { noHandPicks } from "./pick-by-hand";
import { noteEdit } from "../composer-settings/useSettingKeywords";
import { applyPick, PopupPicksContext, savedPicks, savePicks } from "./saved-picks";
import { watchPicks } from "./watch-picks";

const { providers, permissions, stars } = vi.hoisted(() => ({
  providers: ["codex", "claude-code"].map((id) => ({
    id,
    available: true,
    reasoningLevels: [{ id: "medium" }, { id: "high" }, { id: "xhigh" }],
  })),
  permissions: {
    provider: { displayName: "Agent", modes: ["auto", "accept-edits", "full"] },
    ceiling: "full",
  },
  stars: [
    { providerId: "codex", model: "sol" },
    { providerId: "claude-code", model: "opus" },
  ],
}));
let world: World;
let sdk: ReturnType<typeof worldSdk>;
let bb: BbComposer;
let Renderer: ComponentType;
let presets: object[];
let started: (method: string) => Promise<unknown>;

const place = (hostId: string, environmentProviderId: string): ComposerSelection => ({
  environment: {
    type: "provider",
    environmentProviderId,
    inputs: null,
    machine: { type: "existing", hostId },
  },
});
const on = (hostId: string) => ({ type: "existing", hostId });

vi.mock("../machine-picker/machine-data", async (original) => ({
  ...(await original<typeof import("../machine-picker/machine-data")>()),
  useCurrentPlaces: () => ({ projects: world.projects, hosts: world.hosts }),
  currentPlaces: () => ({ projects: world.projects, hosts: world.hosts }),
  useHeldPlaces: () => {},
  usePlacesFailed: () => null,
  placesOnHand: () => ({ projects: world.projects, hosts: world.hosts }),
}));
vi.mock("../starred-models/useStarredModels", () => ({
  useStarredModels: () => ({
    models: stars,
    current: true,
    failed: false,
    refetch: async () => {},
  }),
}));
vi.mock("../captain-projects/useCaptainProjectGuard", () => ({ useCaptainProjectGuard: () => {} }));
vi.mock("../model-picker/catalog", async (original) => ({
  ...(await original<typeof import("../model-picker/catalog")>()),
  useListedProviders: () => providers,
  useCatalogRouting: () => null,
  usePermissionInfo: () => permissions,
}));
/** The plugin's pickers and bb's menus, each reduced to the call its row makes. */
vi.mock("../PromptBoxInternal", () => ({
  PromptBoxInternal: function PromptBox() {
    const composer = useComposerHandle();
    const popup = useContext(PopupPicksContext);
    const pick = (label: string, picked: ComposerSelection) => (
      <button onClick={() => void applyPick(composer, popup, composer.selection, picked)}>
        {label}
      </button>
    );
    const menu = (label: string, picked: ComposerSelection) => (
      <button onClick={() => bb.pick(picked)}>{label}</button>
    );
    /** A row of bb's machine menu, which names its value. */
    const row = (label: string, host: string, provider: string) => (
      <button
        cmdk-item=""
        data-value={`provider:${host}:${provider}`}
        onClick={() => bb.pick(place(host, provider))}
      >
        {label}
      </button>
    );
    const anchor = useRef<HTMLDivElement>(null);
    const { handleDispatchKeyDown, submitNewThread } = useComposerDispatch({
      surface: "new-thread",
      startsNewThread: true,
      composer,
      isRunning: false,
      hasModifierSubmit: false,
      primaryShortcut: undefined,
      canPrimarySubmit: true,
      canQueue: false,
      queued: false,
      submitPrompt: () => {},
      focusEditor: () => {},
    });
    return (
      <>
        {pick("sol", { providerId: "codex", model: "sol" })}
        {pick("sonnet", { providerId: "claude-code", model: "sonnet" })}
        {pick("high", { reasoningLevel: "high" })}
        {pick("fast", { serviceTier: "fast" })}
        {pick("personal", { projectId: personal })}
        {pick("edits", { permissionMode: "accept-edits" })}
        {menu("bb full", { permissionMode: "full" })}
        {row("bb mac", "host_mac", "project-checkout")}
        {row("bb mac worktree", "host_mac", "git-worktree")}
        {row("bb pc", "host_pc", "project-checkout")}
        {menu("bb dotfiles", { projectId: "proj_dotfiles" })}
        {menu("bb personal", { projectId: personal })}
        <ComposerPermissionControl />
        <div data-app-composer="" data-new-thread-footer="">
          <button aria-label="Machine">Machine</button>
          <div ref={anchor} />
          <NewThreadMachineSheet anchor={anchor} />
        </div>
        <button
          onClick={() =>
            handleDispatchKeyDown(new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true }))
          }
        >
          Fire
        </button>
        <button onClick={() => submitNewThread(false)}>Fan out</button>
      </>
    );
  },
}));
vi.mock("@get-bb/plugin-sdk/app", async (original) => ({
  ...(await original<typeof import("@get-bb/plugin-sdk/app")>()),
  useSettings: () => ({ values: { newThreadPresets: JSON.stringify(presets) } }),
  useSdk: () => sdk,
  experimental_machineIconName: () => "Monitor",
  experimental_ProviderIcon: () => null,
  useBbNavigate: () => ({ toThread: () => {} }),
  experimental_useProviders: () => ({ status: "ready", providers }),
  useComposer: useBbComposer,
  experimental_useComposerRenderer: () => ({
    showError: () => {},
    input: {
      surface: "new-thread",
      id: bb?.key === "page" ? "root-compose-prompt" : "popup",
      submission: {},
      voice: { state: "idle" },
    },
  }),
  experimental_useRpcMutation: ({ method }: { method: string }) => ({
    mutate: () => started(method),
  }),
  experimental_NewThreadComposer: (props: NewThreadComposerProps) => (
    <EmbeddedComposer
      {...props}
      world={world}
      onMount={(composer) => {
        bb = composer;
      }}
    >
      <Renderer />
      <button
        onClick={() => {
          bb.type("");
          void props.onSubmit({ ...bb.selection, input: [] } as never);
        }}
      >
        Send
      </button>
    </EmbeddedComposer>
  ),
}));

// The first import of these chunks takes longer than a query waits.
let loadedApp: Awaited<ReturnType<typeof loadPluginApp>>;
beforeAll(async () => {
  await Promise.all([import("./popup"), import("./preset-picker")]);
  loadedApp = await loadPluginApp(() => import("../../app"));
});
beforeEach(() => {
  world = bbWorld();
  editor.noteEdit = noteEdit;
  sdk = worldSdk(world);
  started = async () => ({ threadId: "thr_new" });
  const pc = { hostId: "host_pc", environmentProviderId: "project-checkout" };
  presets = [
    { id: "code", label: "Code", icon: "Code", projectId: "proj_code", ...pc },
    {
      id: "chat",
      label: "Chat",
      icon: "Chat",
      projectId: personal,
      hostId: "host_pc",
      environmentProviderId: "personal-workspace",
    },
    { id: "dotfiles", label: "Dotfiles", icon: "Settings", projectId: "proj_dotfiles", ...pc },
  ];
});
afterEach(() => {
  cleanup();
  clearAllDispatchToasts();
  localStorage.clear();
  sessionStorage.clear();
  vi.unstubAllGlobals();
});

const press = (name: string) => fireEvent.click(screen.getByRole("button", { name }));
const preset = (name: string) => fireEvent.click(screen.getByRole("button", { name }));
/** Waits until the composer has stopped changing, unless a provider is still loading. */
const settle = () =>
  act(async () => {
    const now = () => JSON.stringify([bb?.calls.length, bb?.selection, bb?.text, bb?.pending]);
    const isPending = () => !world.loading.size && (bb?.pending ?? 0) > 0;
    for (let quiet = 0, last = now(); quiet < 5 || isPending();) {
      // oxlint-disable-next-line no-await-in-loop -- each look follows the one before.
      await new Promise((resolve) => setTimeout(resolve, 4));
      const next = now();
      quiet = next === last && !isPending() ? quiet + 1 : 0;
      last = next;
    }
  });

async function popup(projectId = "proj_code") {
  Renderer = loadedApp.composers[0]!.component;
  renderSlot(
    loadedApp.appOverlays.find(({ id }) => id === "new-thread")!,
    {},
  );
  const open = async (project = projectId) => {
    act(() => {
      window.dispatchEvent(
        new CustomEvent("t3-composer:new-thread", {
          cancelable: true,
          detail: { projectId: project, source: "command" },
        }),
      );
    });
    await screen.findByRole("button", { name: "Chat" });
    await settle();
  };
  await open();
  return open;
}

/** Opens a failed send's prompt from its toast. */
async function reopen() {
  await act(async () => fireEvent.click(await screen.findByText("Reopen")));
  await screen.findByRole("button", { name: "Chat" });
  await settle();
}

async function page() {
  stubMatchMedia((query) => /max-width|coarse/.test(query));
  Renderer = loadedApp.composers[0]!.component;
  bb = new BbComposer("page", world, { projectId: "proj_code" }, true);
  const view = render(
    <BbHandle.Provider value={bb}>
      <Renderer />
    </BbHandle.Provider>,
  );
  await screen.findByRole("button", { name: "Chat" });
  await settle();
  return view;
}

for (const [where, open] of [
  ["popup", popup],
  ["phone page", page],
] as const) {
  it(`${where}: keeps the picked machine, provider, model, effort, speed and permission across presets`, async () => {
    await open();
    for (const name of ["bb mac", "sol", "high", "fast", "bb full"]) {
      press(name);
      await settle();
    }
    const picked = {
      providerId: "codex",
      model: "sol",
      reasoningLevel: "high",
      serviceTier: "fast",
      permissionMode: "full",
    };
    for (const [name, projectId] of [
      ["Chat", personal],
      ["Code", "proj_code"],
      ["Chat", personal],
    ] as const) {
      preset(name);
      await settle();
      expect(bb.selection).toMatchObject({
        projectId,
        environment: { machine: on("host_mac") },
        ...picked,
      });
      expect(screen.getByRole("button", { name, pressed: true })).toBeTruthy();
    }
  });

  it(`${where}: still sends a fresh Chat to the preset's machine`, async () => {
    await open();
    preset("Chat");
    await settle();
    expect(bb.selection).toMatchObject({
      projectId: personal,
      environment: { machine: on("host_pc"), environmentProviderId: "personal-workspace" },
    });
  });

  it(`${where}: a preset clicked while a pick is still being applied keeps it`, async () => {
    world.loading.add("codex");
    await open();
    press("bb full");
    press("sol");
    preset("Chat");
    await settle();
    act(() => bb.release("codex"));
    await settle();
    expect(bb.selection).toMatchObject({
      projectId: personal,
      providerId: "codex",
      model: "sol",
      permissionMode: "full",
    });
  });

  it(`${where}: does not take bb's stand-ins for a loading provider as picks`, async () => {
    await open();
    world.loading.add("claude-code");
    // The machine's catalog is loading: bb shows Full Access and no model.
    press("bb mac");
    expect(bb.selection.permissionMode).toBe("full");
    preset("Chat");
    await settle();
    act(() => bb.release("claude-code"));
    await settle();
    expect(bb.selection).toMatchObject({
      projectId: personal,
      environment: { machine: on("host_mac") },
      providerId: "claude-code",
      model: "opus",
      permissionMode: "auto",
    });
  });

  it(`${where}: changes nothing when the picked machine lacks the project, and names both`, async () => {
    await open();
    press("bb mac");
    press("sol");
    await settle();
    const before = bb.selection;
    const calls = bb.calls.length;
    preset("Dotfiles");
    await settle();
    expect(screen.getByRole("alert").textContent).toBe("dotfiles isn't checked out on Dev Mac.");
    expect(bb.selection).toEqual(before);
    expect(bb.calls).toHaveLength(calls);
  });

  it(`${where}: changes nothing when the preset's machine lacks the picked model, and says so`, async () => {
    world.models = (host, provider) =>
      provider === "codex" ? (host === "host_pc" ? ["astra"] : ["astra", "sol"]) : ["opus"];
    await open();
    await act(async () => void (await bb.setSelection({ projectId: "proj_mac" })));
    press("sol");
    await settle();
    const before = bb.selection;
    preset("Chat");
    await settle();
    expect(screen.getByRole("alert").textContent).toBe("sol isn't available in Chat on Dev PC.");
    expect(bb.selection).toEqual(before);
  });
}

it("uses another environment the picked machine offers, and the picked one again once it can", async () => {
  presets[0] = { ...presets[0], environmentProviderId: "gone" };
  await popup(personal);
  await act(async () => bb.pick({ projectId: "proj_code" }));
  press("bb mac worktree");
  preset("Chat");
  await settle();
  expect(bb.selection.environment).toMatchObject({
    environmentProviderId: "personal-workspace",
    machine: on("host_mac"),
  });
  preset("Code");
  await settle();
  expect(bb.selection.environment).toMatchObject({
    environmentProviderId: "git-worktree",
    machine: on("host_mac"),
  });
});

it("applies the last of several presets clicked at once", async () => {
  await popup();
  press("bb mac");
  preset("Chat");
  preset("Code");
  preset("Chat");
  await settle();
  expect(bb.selection).toMatchObject({
    projectId: personal,
    environment: { machine: on("host_mac") },
  });
});

it("counts a machine picked while the preset is being applied", async () => {
  world.loading.add("codex");
  await popup();
  press("sol");
  preset("Chat");
  await settle();
  press("bb mac");
  act(() => bb.release("codex"));
  await settle();
  expect(bb.selection).toMatchObject({
    projectId: personal,
    model: "sol",
    environment: { machine: on("host_mac") },
  });
});

it("does not count a model bb swapped on a new machine as picked", async () => {
  world.models = (host, provider) =>
    provider === "codex" ? ["astra", "sol"] : host === "host_mac" ? ["haiku"] : ["opus", "haiku"];
  await popup();
  press("bb mac");
  expect(bb.selection.model).toBe("haiku");
  presets[1] = { ...presets[1], providerId: "codex", model: "astra" };
  cleanup();
  await popup();
  press("bb mac");
  preset("Chat");
  await settle();
  expect(bb.selection.model).toBe("astra");
});

it.each(["#mac ", "#dmac "])(
  "keeps %s when the preset comes before it is applied",
  async (word) => {
    await popup();
    act(() => bb.type(word));
    preset("Chat");
    await waitFor(() => expect(bb.text).toBe(""));
    await settle();
    expect(bb.selection).toMatchObject({
      projectId: personal,
      environment: { machine: on("host_mac"), environmentProviderId: "personal-workspace" },
    });
  },
);

it("keeps #opus in a resumed draft when the preset comes before it is applied", async () => {
  const open = await popup(personal);
  act(() => bb.type("draft"));
  press("Close");
  await waitFor(() => expect(screen.queryByRole("button", { name: "Chat" })).toBeNull());
  await open();
  expect(bb.selection.model).toBe("astra");
  world.loading.add("claude-code");
  act(() => bb.type("draft #opus "));
  await settle();
  preset("Chat");
  await settle();
  act(() => bb.release("claude-code"));
  await settle();
  for (const name of ["Chat", "Code", "Chat"]) {
    preset(name);
    await settle();
    expect(bb.selection).toMatchObject({ providerId: "claude-code", model: "opus" });
  }
});

it("keeps the model, effort and permission set with words that are still being applied", async () => {
  const open = await popup();
  act(() => bb.type("draft"));
  press("Close");
  await waitFor(() => expect(screen.queryByRole("button", { name: "Chat" })).toBeNull());
  await open();
  world.loading.add("codex");
  for (const word of ["#full ", "#high ", "#sol "]) {
    act(() => bb.type(`draft ${word}`));
    await settle();
  }
  preset("Chat");
  await settle();
  act(() => bb.release("codex"));
  const picked = {
    providerId: "codex",
    model: "sol",
    reasoningLevel: "high",
    permissionMode: "full",
  };
  await waitFor(() => expect(bb.selection).toMatchObject({ projectId: personal, ...picked }));
  await settle();
  preset("Code");
  await settle();
  expect(bb.selection).toMatchObject({ projectId: "proj_code", ...picked });
});

it("keeps a model picked in a resumed draft while it is still being applied", async () => {
  const open = await popup();
  act(() => bb.type("draft"));
  press("Close");
  await waitFor(() => expect(screen.queryByRole("button", { name: "Chat" })).toBeNull());
  await open();
  world.loading.add("codex");
  press("sol");
  preset("Chat");
  await settle();
  act(() => bb.release("codex"));
  await settle();
  expect(bb.selection).toMatchObject({ projectId: personal, providerId: "codex", model: "sol" });
});

it("keeps the picks of a resumed draft", async () => {
  const open = await popup();
  press("bb mac");
  press("sol");
  await settle();
  act(() => bb.type("draft"));
  press("Close");
  await waitFor(() => expect(screen.queryByRole("button", { name: "Chat" })).toBeNull());
  await open("proj_dotfiles");
  expect(bb.text).toBe("draft");
  preset("Chat");
  await settle();
  expect(bb.selection).toMatchObject({
    projectId: personal,
    model: "sol",
    environment: { machine: on("host_mac") },
  });
});

it.each(["emptied", "sent"])("starts clean after an %s draft", async (how) => {
  const open = await popup();
  press("bb mac");
  await settle();
  press(how === "sent" ? "Send" : "Close");
  await waitFor(() => expect(screen.queryByRole("button", { name: "Chat" })).toBeNull());
  await open();
  preset("Chat");
  await settle();
  expect(bb.selection.environment).toMatchObject({ machine: on("host_pc") });
});

it("keeps the picks of a draft whose send failed", async () => {
  started = async () => {
    throw new Error("Machine offline");
  };
  await popup();
  press("bb mac");
  await settle();
  act(() => bb.type("draft"));
  press("Send");
  await settle();
  await reopen();
  preset("Chat");
  await settle();
  expect(bb.selection.environment).toMatchObject({ machine: on("host_mac") });
});

it("phone page: drops the picks once the draft is sent, or left empty", async () => {
  const view = await page();
  press("bb mac");
  act(() => bb.send());
  preset("Chat");
  await settle();
  expect(bb.selection.environment).toMatchObject({ machine: on("host_pc") });
  press("bb mac");
  view.unmount();
  await page();
  preset("Chat");
  await settle();
  expect(bb.selection.environment).toMatchObject({ machine: on("host_pc") });
});

const WORDS = "fix #full #mac #dotfiles #high now";
const seeded = { permissionMode: "auto", reasoningLevel: "medium" };
async function expectNothingPicked(projectId = "proj_code") {
  await settle();
  expect(bb.text).toBe(WORDS);
  expect(bb.selection).toMatchObject({
    projectId,
    ...seeded,
    environment: { machine: on("host_pc") },
  });
  preset("Chat");
  await settle();
  expect(bb.selection).toMatchObject({
    projectId: personal,
    ...seeded,
    environment: { machine: on("host_pc") },
  });
}

it("sets nothing from the words of a reopened prompt, and still from typed ones", async () => {
  started = async () => {
    throw new Error("Machine offline");
  };
  await popup();
  act(() => bb.replace({ text: WORDS }));
  await settle();
  press("Send");
  await settle();
  await reopen();
  await expectNothingPicked();
  act(() => bb.type(`${WORDS} #full `));
  await settle();
  expect(bb.selection.permissionMode).toBe("full");
  expect(bb.text).toBe(`${WORDS} `);
});

it.each(["open", "closed"])("sets nothing from a prompt link's words, popup %s", async (state) => {
  await popup();
  if (state === "closed") {
    press("Close");
    await waitFor(() => expect(screen.queryByRole("button", { name: "Chat" })).toBeNull());
  }
  let applied = false;
  const promptLink = {
    text: WORDS,
    projectId: "proj_code",
    signal: new AbortController().signal,
    onShown() {},
    onApplied() {
      applied = true;
    },
    onFailed() {},
  };
  act(() => {
    window.dispatchEvent(
      new CustomEvent("t3-composer:new-thread", {
        cancelable: true,
        detail: { projectId: "proj_code", source: "command", promptLink },
      }),
    );
  });
  await screen.findByRole("button", { name: "Chat" });
  await waitFor(() => expect(applied).toBe(true));
  await expectNothingPicked();
});

it.each([
  ["aria-disabled", { "aria-disabled": "true" }],
  ["data-disabled", { "data-disabled": "true" }],
  ["enabled", {}],
])("does not count a disabled row of bb's machine menu (%s)", (state, attributes) => {
  const hand = noHandPicks();
  const watching = watchPicks(hand);
  // The machine already on: a row for another one is never taken, disabled or not.
  watching.see(place("host_pc", "w"));
  const row = document.createElement("p");
  for (const [name, value] of Object.entries({
    "cmdk-item": "",
    "data-value": "provider:host_pc:w",
    ...attributes,
  }))
    row.setAttribute(name, value);
  document.body.append(row);
  fireEvent.click(row);
  watching.stop();
  row.remove();
  expect(hand.picked).toEqual(state === "enabled" ? { machine: "host_pc", workspace: "w" } : {});
});

it("counts the machine row already checked, from bb's data-value", async () => {
  presets[1] = { ...presets[1], hostId: "host_mac" };
  await popup();
  press("bb pc");
  preset("Chat");
  await settle();
  expect(bb.selection.environment).toMatchObject({ machine: on("host_pc") });
});

it.each([true, false])(
  "takes Enter on a machine row unless it ends a composition (%s)",
  (isComposing) => {
    const hand = noHandPicks();
    const watching = watchPicks(hand);
    const list = document.createElement("div");
    list.setAttribute("cmdk-root", "");
    list.innerHTML = `<input /><p cmdk-item data-selected="true" data-value="provider:host_mac:w">`;
    document.body.append(list);
    watching.see(place("host_pc", "w"));
    fireEvent.keyDown(list.firstElementChild!, { key: "Enter", isComposing });
    watching.see(place("host_mac", "w"));
    watching.stop();
    list.remove();
    expect(hand.picked).toEqual(isComposing ? {} : { machine: "host_mac", workspace: "w" });
  },
);

it("gives each press its own time to change the selection, and none after stop", () => {
  const timers = new Map<number, () => void>();
  let id = 0;
  vi.stubGlobal("setTimeout", (run: () => void) => (timers.set(++id, run), id));
  vi.stubGlobal("clearTimeout", (key: number) => timers.delete(key));
  const hand = noHandPicks();
  const watching = watchPicks(hand);
  watching.see({ permissionMode: "auto" });
  fireEvent.keyDown(document.body, { key: "a" });
  fireEvent.keyDown(document.body, { key: "Enter" });
  timers.get(1)?.();
  watching.see({ permissionMode: "full" });
  watching.stop();
  expect(hand.picked).toEqual({ permissionMode: "full" });
  expect(timers.size).toBe(0);
});

it("does not take a preset's own change for a pick when a key is pressed meanwhile", async () => {
  const hand = noHandPicks();
  const watching = watchPicks(hand);
  watching.see({ permissionMode: "auto" });
  await inTurn(hand, async () => {
    fireEvent.keyDown(document.body, { key: "a" });
    watching.see({ permissionMode: "full" });
  });
  watching.stop();
  expect(hand.picked).toEqual({});
});

it.each(["at once", "halfway"])(
  "settles a model picked %s while a preset applies, then keeps it or says why not",
  async (when) => {
    world.models = (host, provider) =>
      provider === "codex" ? (host === "host_pc" ? ["astra"] : ["astra", "sol"]) : ["opus"];
    await popup();
    await act(async () => void (await bb.setSelection({ projectId: "proj_mac" })));
    preset("Chat");
    if (when === "halfway") await waitFor(() => expect(bb.selection.projectId).toBe(personal));
    press("sol");
    await settle();
    expect(screen.getByRole("alert").textContent).toBe("sol isn't available in Chat on Dev PC.");
    expect(bb.selection).toMatchObject({
      projectId: "proj_mac",
      providerId: "codex",
      model: "sol",
    });
  },
);

it("lets a project typed after a preset have the last word", async () => {
  await popup();
  preset("Chat");
  act(() => bb.type("#dotfiles "));
  await waitFor(() => expect(bb.text).toBe(""));
  await settle();
  expect(bb.selection.projectId).toBe("proj_dotfiles");
});

it.each([
  ["effort", "high", "#xhigh ", "xhigh", { reasoningLevel: "low" }, { reasoningLevel: "high" }],
  [
    "mode",
    "edits",
    "#full ",
    "full",
    { permissionMode: "auto" },
    { permissionMode: "accept-edits" },
  ],
])("keeps the picked %s when bb refuses another", async (_, first, word, lacking, own, kept) => {
  world.lacks = (_model, value) => value === lacking;
  presets[1] = { ...presets[1], ...own };
  await popup();
  press(first);
  await settle();
  act(() => bb.type(word));
  await settle();
  preset("Chat");
  await settle();
  expect(bb.selection).toMatchObject({ projectId: personal, ...kept });
});

it("keeps the picked machine when bb refuses another", async () => {
  await popup("proj_mac");
  press("bb mac");
  await settle();
  act(() => bb.type("#dpc "));
  await settle();
  preset("Chat");
  await settle();
  expect(bb.selection.environment).toMatchObject({ machine: on("host_mac") });
});

it("leaves a hand-picked project alone after bb refused the preset's", async () => {
  presets[1] = { ...presets[1], reasoningLevel: "high" };
  await popup();
  world.uploading = true;
  preset("Chat");
  await settle();
  expect(screen.getByRole("alert")).toBeTruthy();
  world.uploading = false;
  press("bb personal");
  await settle();
  expect(bb.selection).toMatchObject({ projectId: personal, reasoningLevel: "medium" });
});

it.each(["#dotfiles ", "bb dotfiles"])("keeps the picks when %s sets the project", async (how) => {
  await popup();
  for (const name of ["bb pc", "sol", "high", "edits"]) {
    press(name);
    await settle();
  }
  if (how.startsWith("#")) act(() => bb.type(how));
  else press(how);
  await waitFor(() => expect(bb.selection.projectId).toBe("proj_dotfiles"));
  await settle();
  preset("Chat");
  await settle();
  expect(bb.selection).toMatchObject({
    projectId: personal,
    model: "sol",
    reasoningLevel: "high",
    permissionMode: "accept-edits",
  });
});

it("phone page: starts clean after a background send", async () => {
  await page();
  press("bb mac");
  await settle();
  act(() => bb.type("draft"));
  press("Fire");
  await settle();
  expect(bb.text).toBe("");
  preset("Chat");
  await settle();
  expect(bb.selection.environment).toMatchObject({ machine: on("host_pc") });
});

it.each([true, false])(
  "phone page: a fan-out send takes the picks, back if it fails (%s)",
  async (fails) => {
    started = async () => {
      if (fails) throw new Error("Machine offline");
      return new Promise(() => {});
    };
    await page();
    press("bb mac");
    await settle();
    act(() => bb.type("draft"));
    const target = (model: string) => ({ providerId: "codex", model, reasoningLevel: "medium" });
    setFanoutTargets("page", [target("astra"), target("sol")] as never);
    press("Fan out");
    await settle();
    expect(bb.text).toBe(fails ? "draft" : "");
    setFanoutTargets("page", []);
    preset("Chat");
    await settle();
    expect(bb.selection.environment).toMatchObject({ machine: on(fails ? "host_mac" : "host_pc") });
  },
);

async function pickInSheet(name: string) {
  const row = await screen.findByRole("button", { name: new RegExp(`^${name}`) });
  fireEvent.click(row);
}

it("phone page: keeps a machine picked in the sheet", async () => {
  await page();
  press("Machine");
  await pickInSheet("Dev Mac");
  await settle();
  preset("Chat");
  await settle();
  expect(bb.selection).toMatchObject({
    projectId: personal,
    environment: { machine: on("host_mac") },
  });
});

it.each(["at once", "halfway"])(
  "phone page: keeps a machine tapped in the sheet %s while a preset applies",
  async (when) => {
    await page();
    press("Machine");
    const row = await screen.findByRole("button", { name: /^Dev Mac/ });
    preset("Chat");
    if (when === "halfway") await waitFor(() => expect(bb.calls).toHaveLength(1));
    fireEvent.click(row);
    await settle();
    expect(bb.selection).toMatchObject({
      projectId: personal,
      environment: { machine: on("host_mac") },
    });
    expect(screen.queryByRole("alert")).toBeNull();
  },
);

it("phone page: finds the machine's environment for a project set since the tap", async () => {
  await page();
  press("Machine");
  const row = await screen.findByRole("button", { name: /^Dev Mac/ });
  press("personal");
  fireEvent.click(row);
  await settle();
  expect(bb.selection).toMatchObject({
    projectId: personal,
    environment: { machine: on("host_mac"), environmentProviderId: "personal-workspace" },
  });
});

for (const [where, open] of [
  ["popup", popup],
  ["phone page", page],
] as const)
  it(`${where}: keeps a permission mode picked in its menu`, async () => {
    presets[1] = { ...presets[1], permissionMode: "auto" };
    await open();
    fireEvent.keyDown(screen.getByRole("button", { name: /^Permission mode/ }), { key: "Enter" });
    if (where === "phone page") press("Permission mode: Approve for me");
    fireEvent.click(await screen.findByText(/Full Access|Full access/));
    await settle();
    expect(bb.selection.permissionMode).toBe("full");
    preset("Chat");
    await settle();
    expect(bb.selection).toMatchObject({ projectId: personal, permissionMode: "full" });
  });

/** Dev Mac runs no checkout of any project, though bb's menu lists it. */
function brokenMac() {
  for (const provider of world.providers)
    if (provider.id !== "personal-workspace")
      provider.machineAvailability["host_mac"] = { status: "unavailable", message: "No git." };
}

it.each(["bb runs elsewhere", "a machine picked meanwhile rules out"])(
  "saves no model of a preset %s",
  async (how) => {
    savePicks({}, { providerId: "claude-code", model: "opus" });
    for (const index of [0, 1])
      presets[index] = { ...presets[index], providerId: "codex", model: "astra" };
    const overtaken = how !== "bb runs elsewhere";
    await popup(overtaken ? personal : "proj_code");
    const start = bb.selection;
    const saved = savedPicks();
    if (overtaken) {
      brokenMac();
      preset("Code");
      await waitFor(() => expect(bb.selection.projectId).toBe("proj_code"));
      press("bb mac");
    } else {
      press("bb mac");
      await settle();
      const { setSelection } = bb;
      // bb ends on Dev PC whatever the preset asks for.
      bb.setSelection = async (change) => {
        const applied = await setSelection(change);
        return change.model === "astra" ? { ...applied, ...place("host_pc", "w") } : applied;
      };
      preset("Chat");
    }
    await settle();
    expect(screen.getByRole("alert")).toBeTruthy();
    expect(bb.selection).toMatchObject({ projectId: start.projectId, model: "opus" });
    expect(savedPicks()).toEqual(saved);
  },
);

it("saves the model of a preset that stands", async () => {
  presets[1] = { ...presets[1], providerId: "codex", model: "sol" };
  savePicks({}, { providerId: "claude-code", model: "opus" });
  await popup();
  preset("Chat");
  await settle();
  expect(savedPicks()).toMatchObject({ providerId: "codex", model: "sol" });
});

it.each([
  ["lacks the picked model", "sol isn't available in Code on Dev Mac."],
  ["can't run the preset", "Code can't run on Dev Mac: No git."],
])("returns to its first project when a machine picked meanwhile %s", async (how, reason) => {
  if (how === "can't run the preset") brokenMac();
  else
    world.models = (host, provider) =>
      provider === "codex" ? (host === "host_pc" ? ["astra", "sol"] : ["astra"]) : ["opus"];
  await popup(personal);
  press("sol");
  await settle();
  preset("Code");
  await waitFor(() => expect(bb.selection.projectId).toBe("proj_code"));
  press("bb mac");
  await settle();
  expect(screen.getByRole("alert").textContent).toBe(reason);
  expect(bb.selection).toMatchObject({
    projectId: personal,
    environment: { machine: on("host_mac") },
  });
});

it("keeps a machine picked in bb's menu while a preset that can run there applies", async () => {
  await popup(personal);
  preset("Code");
  await waitFor(() => expect(bb.selection.projectId).toBe("proj_code"));
  press("bb mac");
  await settle();
  expect(screen.queryByRole("alert")).toBeNull();
  expect(bb.selection).toMatchObject({
    projectId: "proj_code",
    environment: { machine: on("host_mac") },
  });
});

it("phone page: a pick made while a fan-out send fails joins the ones it puts back", async () => {
  let fail!: () => void;
  started = () =>
    new Promise((_, reject) => {
      fail = () => reject(new Error("Machine offline"));
    });
  await page();
  press("bb mac");
  await settle();
  act(() => bb.type("draft"));
  const target = (model: string) => ({ providerId: "codex", model, reasoningLevel: "medium" });
  setFanoutTargets("page", [target("astra"), target("sol")] as never);
  press("Fan out");
  press("bb full");
  await settle();
  await act(async () => fail());
  setFanoutTargets("page", []);
  await settle();
  preset("Chat");
  await settle();
  expect(bb.selection).toMatchObject({
    projectId: personal,
    permissionMode: "full",
    environment: { machine: on("host_mac") },
  });
});
