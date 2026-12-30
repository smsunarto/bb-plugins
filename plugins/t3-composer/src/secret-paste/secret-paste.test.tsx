// @vitest-environment jsdom
import { act, fireEvent, waitFor } from "@testing-library/react";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import type {
  ExperimentalComposerInput,
  ExperimentalComposerRendererApi,
  PluginComposerScope,
} from "@get-bb/plugin-sdk/app";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { PENDING_SECRETS_SUBMIT_BLOCKED_REASON } from "./useSecretPaste";

const ANTHROPIC_KEY = ["sk", "ant", "api03", "abcdefghijklmnopqrstuvwxyz1234"].join("-");
const OPENAI_KEY = ["sk", "proj", "abcdefghijklmnopqrstuvwxyz5678"].join("-");

type RpcStub = (input: unknown) => unknown | Promise<unknown>;

async function mountThreadComposer(
  options: {
    scope?: PluginComposerScope;
    storeEphemeralSecrets?: RpcStub;
  } = {},
) {
  const submitRun = vi.fn();
  const input: ExperimentalComposerInput = {
    surface: "thread",
    executionControls: <button type="button">Host model picker</button>,
    mentionTriggers: ["@"],
    commandTriggers: ["/"],
    resolveMentionLink: () => null,
    mentionMenuPlacement: "top",
    submission: {
      enter: {
        kind: "send",
        requiresInput: true,
        shortcut: { label: "Enter", ariaKeyshortcuts: "Enter" },
        run: submitRun,
      },
      modifier: null,
      showModifierInMenu: false,
    },
  };
  const renderer: ExperimentalComposerRendererApi = {
    input,
    inputLocked: false,
    focusComposerShortcut: null,
    decorationSources: [],
    threadLinks: { parse: () => null, cached: () => null, resolve: async () => {} },
    clipboard: {
      readMessage: () => null,
      readMessageImage: async () => new File([], "message.png"),
    },
    dispatchAppCommandKey: () => false,
    showError: vi.fn(),
    attachmentSrc: (path) => path,
  };

  const app = await loadPluginApp(() => import("../../app"));
  const composer = app.composers[0];
  if (!composer) throw new Error("Composer replacement was not registered");

  const storeMock =
    options.storeEphemeralSecrets ??
    vi.fn((raw: unknown) => {
      const payload = raw as { secrets: Array<{ name: string; value: string }> };
      return {
        stored: payload.secrets.map((secret) => ({
          name: secret.name,
          filePath: `/tmp/ephemeral/${secret.name}-123.secret`,
          expiresAt: Date.now() + 24 * 60 * 60 * 1000,
        })),
      };
    });

  const slot = renderSlot(
    composer,
    {},
    {
      composer: {
        scope: options.scope ?? {
          kind: "thread",
          threadId: "thr_secret_test",
          projectId: "proj_1",
          environmentId: "env_1",
        },
        text: "",
      },
      composerRenderer: renderer,
      rpc: {
        storeEphemeralSecrets: storeMock,
      },
    },
  );

  await waitFor(() => expect(slot.container.querySelector(".ProseMirror")).not.toBeNull());
  const editorEl = slot.container.querySelector(".ProseMirror") as HTMLElement;
  return { slot, editorEl, submitRun, storeMock };
}

function dispatchPaste(target: HTMLElement, plainText: string) {
  const event = new Event("paste", { bubbles: true, cancelable: true }) as ClipboardEvent;
  Object.defineProperty(event, "clipboardData", {
    value: {
      items: [],
      getData: (type: string) => (type === "text/plain" ? plainText : ""),
    },
  });
  act(() => {
    target.dispatchEvent(event);
  });
  return event;
}

const maskedPreviews = (container: HTMLElement) =>
  [...container.querySelectorAll("[data-t3-secret-preview]")].map((value) => value.textContent);

function localStorageSnapshot(): string {
  const entries: string[] = [];
  for (let i = 0; i < localStorage.length; i += 1) {
    const key = localStorage.key(i);
    if (key) entries.push(`${key}=${localStorage.getItem(key) ?? ""}`);
  }
  return entries.join("\n");
}

describe("t3-composer paste-secret interception", () => {
  const unmounts: Array<() => void> = [];

  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    while (unmounts.length > 0) {
      unmounts.pop()?.();
    }
  });

  it("intercepts pasted secrets into chips, keeps non-secret lines in draft, and never stores raw secrets in draft or localStorage", async () => {
    const { slot, editorEl, submitRun } = await mountThreadComposer();
    unmounts.push(() => slot.lifecycle.unmount());

    const pasted = [
      "Please wire up Anthropic:",
      ANTHROPIC_KEY,
      "VITE_PUBLIC_URL=https://example.com",
    ].join("\n");

    const event = dispatchPaste(editorEl, pasted);
    expect(event.defaultPrevented).toBe(true);

    // Chip is visible with masked preview; raw secret is NOT in draft or localStorage.
    expect(await slot.findByText("1 secret intercepted")).toBeTruthy();
    expect(slot.getByText("ANTHROPIC_API_KEY")).toBeTruthy();
    expect(maskedPreviews(slot.container)).toContain("sk-ant-•••1234");
    expect(editorEl.textContent).toContain("Please wire up Anthropic:");
    expect(editorEl.textContent).toContain("VITE_PUBLIC_URL=https://example.com");
    expect(editorEl.textContent).not.toContain(ANTHROPIC_KEY);
    expect(localStorageSnapshot()).not.toContain(ANTHROPIC_KEY);

    // Reveal locally and hide again without mutating the draft.
    fireEvent.click(slot.getByRole("button", { name: "Reveal ANTHROPIC_API_KEY value" }));
    expect(slot.getByText(ANTHROPIC_KEY)).toBeTruthy();
    expect(editorEl.textContent).not.toContain(ANTHROPIC_KEY);

    fireEvent.click(slot.getByRole("button", { name: "Hide ANTHROPIC_API_KEY value" }));
    expect(maskedPreviews(slot.container)).toContain("sk-ant-•••1234");

    // Accidental submission is blocked while secrets are pending.
    fireEvent.keyDown(editorEl, { key: "Enter" });
    expect(submitRun).not.toHaveBeenCalled();
    expect(slot.getByRole("alert").textContent).toContain(PENDING_SECRETS_SUBMIT_BLOCKED_REASON);
  });

  it("bypasses secret interception on Cmd/Ctrl+Shift+V so raw paste works", async () => {
    const { slot, editorEl } = await mountThreadComposer();
    unmounts.push(() => slot.lifecycle.unmount());

    fireEvent.keyDown(editorEl, { key: "v", metaKey: true, shiftKey: true });
    dispatchPaste(editorEl, ANTHROPIC_KEY);

    expect(slot.queryByText("1 secret intercepted")).toBeNull();
    expect(editorEl.textContent).toContain(ANTHROPIC_KEY);
  });

  it("secures keys via scott-secrets RPC and inserts clean file references", async () => {
    const storeSpy = vi.fn((raw: unknown) => {
      const payload = raw as {
        threadId?: string;
        environmentId?: string;
        secrets: Array<{ name: string; value: string }>;
      };
      return {
        stored: payload.secrets.map((secret) => ({
          name: secret.name,
          filePath: `/host/ephemeral/${secret.name}.secret`,
          expiresAt: 1_900_000_000_000,
        })),
      };
    });

    const { slot, editorEl } = await mountThreadComposer({ storeEphemeralSecrets: storeSpy });
    unmounts.push(() => slot.lifecycle.unmount());

    dispatchPaste(editorEl, `${ANTHROPIC_KEY}\n${OPENAI_KEY}`);
    expect(await slot.findByText("2 secrets intercepted")).toBeTruthy();

    fireEvent.click(slot.getByRole("button", { name: "Secure all" }));

    await waitFor(() => expect(slot.queryByText("2 secrets intercepted")).toBeNull());
    expect(storeSpy).toHaveBeenCalledTimes(1);
    expect(storeSpy.mock.calls[0]?.[0]).toMatchObject({
      threadId: "thr_secret_test",
      environmentId: "env_1",
      secrets: [
        { name: "ANTHROPIC_API_KEY", value: ANTHROPIC_KEY },
        { name: "OPENAI_API_KEY", value: OPENAI_KEY },
      ],
    });

    expect(editorEl.textContent).toContain(
      "ANTHROPIC_API_KEY (stored in /host/ephemeral/ANTHROPIC_API_KEY.secret, expires in 24h)",
    );
    expect(editorEl.textContent).toContain(
      "OPENAI_API_KEY (stored in /host/ephemeral/OPENAI_API_KEY.secret, expires in 24h)",
    );
    expect(editorEl.textContent).not.toContain(ANTHROPIC_KEY);
    expect(editorEl.textContent).not.toContain(OPENAI_KEY);
  });

  it("handles renaming, duplicate conflict resolution (Rename / Replace existing), and removal", async () => {
    const { slot, editorEl } = await mountThreadComposer();
    unmounts.push(() => slot.lifecycle.unmount());

    dispatchPaste(editorEl, `API_KEY=${ANTHROPIC_KEY}\nOTHER_KEY=${OPENAI_KEY}`);
    expect(await slot.findByText("2 secrets intercepted")).toBeTruthy();

    // Rename OTHER_KEY to API_KEY -> triggers duplicate conflict UI.
    fireEvent.click(slot.getByRole("button", { name: "Rename OTHER_KEY" }));
    const renameInput = slot.getByLabelText("Rename variable OTHER_KEY");
    fireEvent.change(renameInput, { target: { value: "API_KEY" } });
    fireEvent.click(slot.getByRole("button", { name: "Save" }));

    expect(slot.getByText("API_KEY already exists")).toBeTruthy();

    // Choose "Rename" -> assigns unique API_KEY_2.
    fireEvent.click(slot.getByRole("button", { name: "Rename" }));
    expect(slot.getByText("API_KEY_2")).toBeTruthy();
    expect(slot.queryByText("API_KEY already exists")).toBeNull();

    // Rename API_KEY_2 back to API_KEY and choose "Replace existing".
    fireEvent.click(slot.getByRole("button", { name: "Rename API_KEY_2" }));
    const renameInput2 = slot.getByLabelText("Rename variable API_KEY_2");
    fireEvent.change(renameInput2, { target: { value: "API_KEY" } });
    fireEvent.click(slot.getByRole("button", { name: "Save" }));
    fireEvent.click(slot.getByRole("button", { name: "Replace existing" }));

    expect(slot.getByText("1 secret intercepted")).toBeTruthy();
    expect(maskedPreviews(slot.container)).toContain("sk-proj-•••5678");

    // Remove the remaining chip.
    fireEvent.click(slot.getByRole("button", { name: "Remove API_KEY" }));
    expect(slot.queryByText("1 secret intercepted")).toBeNull();
  });

  it("requires explicit confirmation before Paste as is inserts raw secrets", async () => {
    const { slot, editorEl } = await mountThreadComposer();
    unmounts.push(() => slot.lifecycle.unmount());

    dispatchPaste(editorEl, ANTHROPIC_KEY);
    fireEvent.click(await slot.findByRole("button", { name: "Paste as is" }));

    // Raw secret is still not in draft until confirmed.
    expect(slot.getByText("Paste raw secret into prompt?")).toBeTruthy();
    expect(editorEl.textContent).not.toContain(ANTHROPIC_KEY);

    // Cancelling keeps chips staged.
    fireEvent.click(slot.getByRole("button", { name: "Cancel" }));
    expect(slot.getByText("1 secret intercepted")).toBeTruthy();
    expect(editorEl.textContent).not.toContain(ANTHROPIC_KEY);

    // Confirming inserts raw secret and clears chips.
    fireEvent.click(slot.getByRole("button", { name: "Paste as is" }));
    fireEvent.click(slot.getByRole("button", { name: "Confirm paste" }));
    expect(slot.queryByText("1 secret intercepted")).toBeNull();
    expect(editorEl.textContent).toContain(ANTHROPIC_KEY);
  });

  it("keeps chips staged and shows sanitized error when secure RPC fails", async () => {
    const { slot, editorEl } = await mountThreadComposer({
      storeEphemeralSecrets: () => {
        throw new Error(`host offline while storing ${ANTHROPIC_KEY}`);
      },
    });
    unmounts.push(() => slot.lifecycle.unmount());

    dispatchPaste(editorEl, ANTHROPIC_KEY);
    fireEvent.click(await slot.findByRole("button", { name: "Secure key" }));

    await waitFor(() => expect(slot.getByRole("alert")).toBeTruthy());
    expect(slot.getByText("1 secret intercepted")).toBeTruthy();
    expect(slot.getByRole("alert").textContent).not.toContain(ANTHROPIC_KEY);
  });
});
