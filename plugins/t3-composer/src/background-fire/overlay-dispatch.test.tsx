// @vitest-environment jsdom
import { createContext, useContext, useMemo, useState, type ComponentType } from "react";
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import type {
  ComposerSelection,
  NewThreadComposerProps,
  NewThreadRequest,
  PluginCommandContext,
} from "@get-bb/plugin-sdk/app";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { clearAllFanoutTargets, setFanoutTargets } from "../multi-model-fanout/store";
import { NewThreadPopupDispatchContext } from "./context";
import { clearAllDispatchToasts } from "./toast-store";

const { mutate, toThread } = vi.hoisted(() => ({ mutate: vi.fn(), toThread: vi.fn() }));

let Renderer: ComponentType;
const TestHandle = createContext<{ selection: ComposerSelection; isEmpty: boolean } | null>(null);
vi.mock("../PromptBoxInternal", () => ({ PromptBoxInternal: () => null }));
vi.mock("../composer-settings/useSettingKeywords", () => ({ useSettingKeywords: () => {} }));
vi.mock("../captain-projects/useCaptainProjectGuard", () => ({ useCaptainProjectGuard: () => {} }));
vi.mock("../machine-picker/machine-data", () => ({
  useCurrentPlaces: () => ({ projects: [], hosts: [] }),
}));

function FakeOverlayComposer(props: NewThreadComposerProps) {
  const popupDispatch = useContext(NewThreadPopupDispatchContext);
  const [text, setText] = useState("");
  const [selection] = useState<ComposerSelection>(() => ({
    projectId: props.defaultProjectId ?? "proj_alpha",
    providerId: "anthropic",
    model: "claude-opus-4-6",
    reasoningLevel: "high",
    permissionMode: "auto",
    environment: {
      type: "host",
      hostId: "host_1",
      workspace: { type: "managed-worktree", baseBranch: { kind: "named", name: "main" } },
    },
  }));
  const handle = useMemo(
    () => ({ selection, isEmpty: text.trim().length === 0 }),
    [selection, text],
  );

  const submit = async (background: boolean) => {
    if (background) popupDispatch?.armBackgroundFire();
    const request: NewThreadRequest = {
      projectId: selection.projectId!,
      providerId: selection.providerId!,
      model: selection.model!,
      reasoningLevel: selection.reasoningLevel!,
      permissionMode: selection.permissionMode!,
      environment: selection.environment!,
      input: [{ type: "text", text, mentions: [] }],
      executionInputSources: { providerId: "explicit", model: "explicit" },
    };
    const prev = text;
    setText("");
    try {
      await props.onSubmit(request);
    } catch {
      setText(prev);
    }
  };

  return (
    <>
      <TestHandle.Provider value={handle}>
        <Renderer />
      </TestHandle.Provider>
      <div data-testid="selection-summary">
        {selection.projectId}|{selection.providerId}|{selection.model}
      </div>
      <textarea
        data-draft-key={props.draftKey}
        aria-label="Prompt"
        value={text}
        onChange={(event) => setText(event.target.value)}
      />
      <button type="button" onClick={() => void submit(false)}>
        Send
      </button>
      <button type="button" onClick={() => void submit(true)}>
        Background fire
      </button>
    </>
  );
}

vi.mock("@get-bb/plugin-sdk/app", async (original) => ({
  ...(await original<typeof import("@get-bb/plugin-sdk/app")>()),
  useSettings: () => ({ values: {} }),
  useComposer: () => useContext(TestHandle),
  experimental_useComposerRenderer: () => ({ input: {} }),
  useBbNavigate: () => ({ toThread, toPluginPanel: vi.fn() }),
  experimental_useRpcMutation: ({ method }: { method: string }) => ({
    mutate: (request: unknown) => mutate(method, request),
  }),
  experimental_NewThreadComposer: FakeOverlayComposer,
}));

afterEach(() => {
  cleanup();
  clearAllDispatchToasts();
  clearAllFanoutTargets();
  vi.clearAllMocks();
});

async function mountOverlay() {
  const app = await loadPluginApp(() => import("../../app"));
  Renderer = app.composers[0]!.component;
  const command = app.commands.find((c) => c.id === "new-thread")!;
  const slot = renderSlot(
    app.appOverlays.find((s) => s.id === "new-thread")!,
    {},
  );
  onTestFinished(() => slot.lifecycle.unmount());
  return async (projectId = "proj_alpha") => {
    await act(async () => {
      await command.run({
        projectId,
        navigate: { toCompose: vi.fn() },
      } as unknown as PluginCommandContext);
    });
  };
}

describe("NewThreadOverlay background fire and fan-out flows", () => {
  it("fires multiple prompts back-to-back in background without closing or navigating while preserving selections", async () => {
    mutate
      .mockResolvedValueOnce({ threadId: "thr_bg_first" })
      .mockResolvedValueOnce({ threadId: "thr_bg_second" });

    const open = await mountOverlay();
    await open("proj_alpha");

    const prompt = (await screen.findByLabelText("Prompt")) as HTMLTextAreaElement;
    fireEvent.change(prompt, { target: { value: "First background task" } });
    fireEvent.click(screen.getByRole("button", { name: "Background fire" }));

    // Draft clears immediately, dialog stays open, selection preserved, no navigation
    expect(prompt.value).toBe("");
    expect(screen.getByRole("dialog")).toBeTruthy();
    expect(screen.getByTestId("selection-summary").textContent).toBe(
      "proj_alpha|anthropic|claude-opus-4-6",
    );
    expect(toThread).not.toHaveBeenCalled();

    // Fire a second task immediately back-to-back
    fireEvent.change(prompt, { target: { value: "Second background task" } });
    fireEvent.click(screen.getByRole("button", { name: "Background fire" }));
    expect(prompt.value).toBe("");

    await waitFor(() => expect(mutate).toHaveBeenCalledTimes(2));
    expect(mutate).toHaveBeenNthCalledWith(
      1,
      "startThread",
      expect.objectContaining({
        projectId: "proj_alpha",
        input: [{ type: "text", text: "First background task", mentions: [] }],
      }),
    );
    expect(mutate).toHaveBeenNthCalledWith(
      2,
      "startThread",
      expect.objectContaining({
        projectId: "proj_alpha",
        input: [{ type: "text", text: "Second background task", mentions: [] }],
      }),
    );

    // Non-blocking toast with link closes overlay and opens thread when clicked
    const openLinks = await screen.findAllByRole("button", { name: "Open" });
    expect(openLinks.length).toBeGreaterThanOrEqual(1);
    fireEvent.click(openLinks[0]!);
    expect(toThread).toHaveBeenCalledWith("thr_bg_first");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("dispatches startThreads in overlay when 2+ fan-out targets are selected and shows partial failure", async () => {
    mutate.mockResolvedValueOnce({
      results: [
        { providerId: "anthropic", model: "claude-opus-4-6", threadId: "thr_a" },
        { providerId: "openai", model: "gpt-5.4", error: "Provider unavailable" },
      ],
    });

    const open = await mountOverlay();
    await open("proj_alpha");
    const prompt = (await screen.findByLabelText("Prompt")) as HTMLTextAreaElement;
    const draftKey = prompt.dataset.draftKey!;

    act(() => {
      setFanoutTargets(draftKey, [
        {
          providerId: "anthropic",
          model: "claude-opus-4-6",
          reasoningLevel: "high",
          label: "Opus 4.6",
        },
        {
          providerId: "openai",
          model: "gpt-5.4",
          reasoningLevel: "medium",
          label: "GPT-5.4",
        },
      ]);
    });

    fireEvent.change(prompt, { target: { value: "Solve this both ways" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));

    await waitFor(() => expect(mutate).toHaveBeenCalledWith("startThreads", expect.anything()));
    await waitFor(() => expect(toThread).toHaveBeenCalledWith("thr_a"));
    expect(await screen.findByText("Started 1 of 2 threads")).toBeTruthy();
    expect(screen.getByText("Provider unavailable")).toBeTruthy();
  });

  it("restores draft and keeps dialog open when every model in fan-out fails", async () => {
    mutate.mockResolvedValueOnce({
      results: [
        { providerId: "anthropic", model: "claude-opus-4-6", error: "Auth expired" },
        { providerId: "openai", model: "gpt-5.4", error: "Offline" },
      ],
    });

    const open = await mountOverlay();
    await open("proj_alpha");
    const prompt = (await screen.findByLabelText("Prompt")) as HTMLTextAreaElement;
    const draftKey = prompt.dataset.draftKey!;

    act(() => {
      setFanoutTargets(draftKey, [
        {
          providerId: "anthropic",
          model: "claude-opus-4-6",
          reasoningLevel: "high",
          label: "Opus 4.6",
        },
        {
          providerId: "openai",
          model: "gpt-5.4",
          reasoningLevel: "medium",
          label: "GPT-5.4",
        },
      ]);
    });

    fireEvent.change(prompt, { target: { value: "Keep this prompt on total failure" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Auth expired");
    expect(alert.textContent).toContain("Offline");
    expect(prompt.value).toBe("Keep this prompt on total failure");
    expect(toThread).not.toHaveBeenCalled();
  });
});
