// @vitest-environment jsdom
// What was picked by hand against the preset row, in the real popup and page, over a stand-in
// that loses picks the way bb does (`test/bb-composer.tsx`).
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import type { ComposerSelection, NewThreadComposerProps } from "@get-bb/plugin-sdk/app";
import { useRef, type ComponentType } from "react";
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
} from "../../../test/bb-composer";
import { stubMatchMedia } from "../../../test-setup";
import { useComposerController, useComposerHandle } from "../composer/composer-handle";
import { useSubmission } from "../submission/useSubmission";
import { ComposerPermissionControl } from "../composer/ComposerPermissionControl";
import { NewThreadMachineSheet } from "../machine-picker/NewThreadMachineSheet";
import { noHandPicks } from "./pick-by-hand";
import { applyPick, useDraftPicks } from "../bb/saved-picks";
import { fakePlaces } from "../../../test/fake-places";
import { watchPicks } from "../bb/watch-picks";
import { resetWindow } from "../../../test/reset-window";
import { shared } from "../window";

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

vi.mock("../model-picker/useStarredModels", () => ({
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
vi.mock("../composer/PromptBox", () => ({
  PromptBox: function PromptBox() {
    const composer = useComposerHandle();
    const picks = useDraftPicks();
    const pick = (label: string, picked: ComposerSelection) => (
      <button onClick={() => void applyPick(composer, picks, composer.selection, picked)}>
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
    const controller = useComposerController();
    editor.noteEdit = (...edit) => controller.editor.typed.note(...edit);
    useSubmission({
      input: {
        id: "root-compose-prompt",
        surface: "new-thread",
        submission: { enter: { requiresInput: false, run: () => {} }, modifier: null },
        attachments: {},
      } as unknown as Parameters<typeof useSubmission>[0]["input"],
      place: "page",
      formRef: useRef(null),
      inputLocked: false,
      isVoiceActive: false,
      secrets: { hasPendingSecrets: false, warnPendingSubmit: () => {} },
      showError: () => {},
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
        <button onClick={() => void controller.submit({ kind: "background" })}>Fire</button>
        <button onClick={() => void controller.submit({ kind: "send" })}>Fan out</button>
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
  loadedApp = await loadPluginApp(() => import("../app"));
});
beforeEach(() => {
  world = bbWorld();
  resetWindow({ places: fakePlaces(() => ({ projects: world.projects, hosts: world.hosts })) });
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
  resetWindow();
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
      shared.popup.host.current!.open({ projectId: project, isCommand: true });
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
    shared.popup.host.current!.open({ projectId: "proj_code", isCommand: true, promptLink });
  });
  await screen.findByRole("button", { name: "Chat" });
  await waitFor(() => expect(applied).toBe(true));
  await expectNothingPicked();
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
  shared.fanout.set("page", [target("astra"), target("sol")] as never);
  press("Fan out");
  press("bb full");
  await settle();
  await act(async () => fail());
  shared.fanout.set("page", []);
  await settle();
  preset("Chat");
  await settle();
  expect(bb.selection).toMatchObject({
    projectId: personal,
    permissionMode: "full",
    environment: { machine: on("host_mac") },
  });
});
