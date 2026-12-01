// @vitest-environment jsdom
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetFakeComposer } from "../../test/permission-test-composer";

const MODELS = [
  {
    id: "opus",
    model: "opus",
    displayName: "Opus",
    isDefault: true,
    supportedReasoningEfforts: [],
  },
];
const STORAGE_KEY = "bb-plugin:t3-composer:listed-models";

/** The machine's model list, which stays unanswered until a test answers it. */
const machine = {
  answer: null as null | (() => void),
};

const sdk = {
  threads: {
    get: async ({ threadId }: { threadId: string }) => ({
      id: threadId,
      environmentId: "env-mac",
      environment: { id: "env-mac", hostId: "mac" },
    }),
  },
  environments: { get: async () => ({ id: "env-mac", hostId: "mac" }) },
  hosts: { get: async () => ({ id: "mac", maxPermissionMode: "full", status: "connected" }) },
  system: { config: async () => ({ primaryHostId: "mac" }) },
  providers: {
    models: async () => {
      await new Promise<void>((resolve) => (machine.answer = resolve));
      return {
        permissionCeiling: "full",
        providers: [{ id: "claude-code", displayName: "Claude Code", capabilities: {} }],
        models: MODELS,
        modelLoadError: null,
      };
    },
  },
  subscribe: () => () => {},
};

vi.mock(
  "../composer-handle",
  async () => (await import("../../test/permission-test-composer")).composerHandleMock,
);
vi.mock("@get-bb/plugin-sdk/app", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@get-bb/plugin-sdk/app")>()),
  useSdk: () => sdk,
  experimental_useProviders: () => ({
    status: "ready",
    providers: [{ id: "claude-code", displayName: "Claude Code" }],
  }),
}));

const { ComposerModelControls } = await import("./ComposerModelControls");
const { forgetCatalogs } = await import("./catalog");
const { lastListedModels, rememberListedModels, forgetListedModels } =
  await import("./listed-models");

function renderControls() {
  return render(
    <ComposerModelControls fallback={<span data-testid="bb-picker">BB's picker</span>} />,
  );
}

function storeList(value: unknown) {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(value));
}

describe("the composer's model controls before the machine lists models", () => {
  beforeEach(() => {
    forgetCatalogs();
    machine.answer = null;
    resetFakeComposer();
  });
  afterEach(() => {
    cleanup();
    forgetCatalogs();
  });

  it("draw t3's pickers at once from the list an earlier page load kept", () => {
    storeList({ version: 1, providers: { "claude-code": MODELS } });

    renderControls();

    expect(screen.queryByTestId("bb-picker")).toBeNull();
    const trigger = document.querySelector("[data-t3-model-picker-label]");
    expect(trigger?.textContent).toBe("Opus");
  });

  it("show BB's picker on a first load, with no list kept", () => {
    renderControls();

    expect(screen.getByTestId("bb-picker")).toBeTruthy();
    expect(document.querySelector("[data-t3-model-picker-trigger]")).toBeNull();
  });

  it("keep the machine's answer for the next page load", async () => {
    renderControls();
    await vi.waitFor(() => expect(machine.answer).not.toBeNull());

    await act(async () => machine.answer!());

    const stored = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "null");
    expect(stored).toEqual({ version: 1, providers: { "claude-code": MODELS } });
    expect(document.querySelector("[data-t3-model-picker-label]")?.textContent).toBe("Opus");
  });
});

describe("the kept model lists", () => {
  beforeEach(() => forgetListedModels());
  afterEach(() => {
    forgetListedModels();
    vi.restoreAllMocks();
  });

  it("ignore a list kept in another shape", () => {
    storeList({ version: 2, providers: { "claude-code": MODELS } });
    expect(lastListedModels("claude-code")).toBeUndefined();

    forgetListedModels();
    storeList({ version: 1, providers: { "claude-code": [{ id: "opus", model: "opus" }] } });
    expect(lastListedModels("claude-code")).toBeUndefined();
  });

  it("write nothing when the machine answers with the list already kept", () => {
    storeList({ version: 1, providers: { "claude-code": MODELS } });
    const write = vi.spyOn(Storage.prototype, "setItem");

    rememberListedModels("claude-code", structuredClone(MODELS) as never);

    expect(write).not.toHaveBeenCalled();
    expect(lastListedModels("claude-code")).toEqual(MODELS);
  });
});
