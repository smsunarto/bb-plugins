// @vitest-environment jsdom
// What was picked by hand against the preset row, in the real popup and page, over a stand-in
// that loses picks the way bb does (`test/bb-composer.tsx`).
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import type { ComposerSelection, NewThreadComposerProps } from "@get-bb/plugin-sdk/app";
import { useContext, type ComponentType } from "react";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import {
  BbComposer,
  BbHandle,
  bbWorld,
  EmbeddedComposer,
  personal,
  useBbComposer,
  worldSdk,
  type World,
} from "../../test/bb-composer";
import { stubMatchMedia } from "../../test-setup";
import { useComposerHandle } from "../composer-handle";
import { applyPick, PopupPicksContext } from "./saved-picks";

const { providers, stars } = vi.hoisted(() => ({
  providers: ["codex", "claude-code"].map((id) => ({
    id,
    available: true,
    reasoningLevels: [{ id: "medium" }, { id: "high" }],
  })),
  stars: [
    { providerId: "codex", model: "sol" },
    { providerId: "claude-code", model: "opus" },
  ],
}));
let world: World;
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
    return (
      <>
        {pick("sol", { providerId: "codex", model: "sol" })}
        {pick("sonnet", { providerId: "claude-code", model: "sonnet" })}
        {pick("high", { reasoningLevel: "high" })}
        {pick("fast", { serviceTier: "fast" })}
        {menu("bb full", { permissionMode: "full" })}
        {menu("bb mac", place("host_mac", "project-checkout"))}
        {menu("bb mac worktree", place("host_mac", "git-worktree"))}
        {menu("bb dotfiles", { projectId: "proj_dotfiles" })}
      </>
    );
  },
}));
vi.mock("@get-bb/plugin-sdk/app", async (original) => ({
  ...(await original<typeof import("@get-bb/plugin-sdk/app")>()),
  useSettings: () => ({ values: { newThreadPresets: JSON.stringify(presets) } }),
  useSdk: () => worldSdk(world),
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
beforeAll(() => Promise.all([import("./popup"), import("./preset-picker"), import("../../app")]));
beforeEach(() => {
  world = bbWorld();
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
  localStorage.clear();
  sessionStorage.clear();
  vi.unstubAllGlobals();
});

const press = (name: string) => fireEvent.click(screen.getByRole("button", { name }));
const preset = (name: string) => fireEvent.click(screen.getByRole("radio", { name }));
/** Waits until the composer has stopped changing, unless a provider is still loading. */
const settle = () =>
  act(async () => {
    const now = () => JSON.stringify([bb?.calls.length, bb?.selection, bb?.text]);
    for (let quiet = 0, last = now(); quiet < 8;) {
      // oxlint-disable-next-line no-await-in-loop -- each look follows the one before.
      await new Promise((resolve) => setTimeout(resolve, 10));
      quiet = now() === last ? quiet + 1 : 0;
      last = now();
    }
  });

async function popup(projectId = "proj_code") {
  const app = await loadPluginApp(() => import("../../app"));
  Renderer = app.composers[0]!.component;
  renderSlot(
    app.appOverlays.find(({ id }) => id === "new-thread")!,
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
    await screen.findByRole("radio", { name: "Chat" });
    await settle();
  };
  await open();
  return open;
}

async function page() {
  stubMatchMedia((query) => /max-width|coarse/.test(query));
  const app = await loadPluginApp(() => import("../../app"));
  Renderer = app.composers[0]!.component;
  bb = new BbComposer("page", world, { projectId: "proj_code" }, true);
  const view = render(
    <BbHandle.Provider value={bb}>
      <Renderer />
    </BbHandle.Provider>,
  );
  await screen.findByRole("radio", { name: "Chat" });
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
      expect(screen.getByRole("radio", { name, checked: true })).toBeTruthy();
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
  await waitFor(() => expect(screen.queryByRole("radio", { name: "Chat" })).toBeNull());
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
  await waitFor(() => expect(screen.queryByRole("radio", { name: "Chat" })).toBeNull());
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
  await waitFor(() => expect(screen.queryByRole("radio", { name: "Chat" })).toBeNull());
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
  await waitFor(() => expect(screen.queryByRole("radio", { name: "Chat" })).toBeNull());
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
  await waitFor(() => expect(screen.queryByRole("radio", { name: "Chat" })).toBeNull());
  await open();
  preset("Chat");
  await settle();
  expect(bb.selection.environment).toMatchObject({ machine: on("host_pc") });
});

it("keeps the picks of a draft whose send failed", async () => {
  started = async () => {
    throw new Error("Machine offline");
  };
  const open = await popup();
  press("bb mac");
  await settle();
  act(() => bb.type("draft"));
  press("Send");
  await settle();
  await act(async () => fireEvent.click(await screen.findByText(/Reopen|Edit/)));
  await settle();
  if (!screen.queryByRole("radio", { name: "Chat" })) await open();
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
