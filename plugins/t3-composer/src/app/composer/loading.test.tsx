// @vitest-environment jsdom
// What stands in for the composer's late parts until they arrive.
import { PROMPT_STASH_STORAGE_KEY } from "../templates/migrate";
import type { ComposerAttachment, ExperimentalThreadState } from "@get-bb/plugin-sdk/app";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { act, cleanup, fireEvent, screen } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vite-plus/test";
import { AttachmentRow } from "./AttachmentRow";
import { preloadChunks } from "./chunks";
import { ComposerHandleProvider } from "./composer-handle";
import { openPromptStashPicker } from "../templates/draft-templates";

import { SecretPasteTraySlot } from "../secrets/SecretPasteTraySlot";
import type { SecretPasteController } from "../secrets/useSecretPaste";
import { resetWindow } from "../../../test/reset-window";
import { shared } from "../window";

const chunk = vi.hoisted(() => ({ isOffline: false }));
vi.mock("../secrets/SecretPasteTray", async (original) => {
  if (chunk.isOffline) throw new Error("offline");
  return original();
});

const shimmers = (root: ParentNode = document) => root.querySelectorAll(".animate-pulse").length;

afterEach(() => {
  cleanup();
  resetWindow();
  localStorage.clear();
});

describe("the pasted-secrets tray", () => {
  const state = {
    hasPendingSecrets: true,
    stagedSecrets: [
      { id: "a", name: "API_KEY", masked: "sk-•••", value: "", provider: null },
      { id: "b", name: "OTHER_KEY", masked: "sk-•••", value: "", provider: null },
    ],
    revealedIds: new Set(),
    duplicateNames: new Set(),
  } as unknown as SecretPasteController;

  it("says when it could not load, and Retry loads it", async () => {
    chunk.isOffline = true;
    renderSlot({ component: () => <SecretPasteTraySlot state={state} /> }, {});
    await screen.findByText("Could not load the pasted secrets");
    expect(shimmers()).toBe(0);
    chunk.isOffline = false;
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(screen.queryByText("Could not load the pasted secrets")).toBeNull();
    // The heading, its buttons and a chip for each secret.
    expect(shimmers()).toBe(4);
    await screen.findByText("2 secrets intercepted");
    expect(shimmers()).toBe(0);
  });
});

describe("an attached image", () => {
  beforeAll(preloadChunks);
  const image: ComposerAttachment = {
    type: "localImage",
    path: "/a/shot.png",
    name: "shot.png",
    sizeBytes: 1,
  } as ComposerAttachment;
  it.each(["load", "error"] as const)("shimmers in its tile until its %s", (event) => {
    const slot = renderSlot(
      {
        component: () => (
          <ComposerHandleProvider>
            <AttachmentRow
              attachments={[image]}
              expandedImagePath={null}
              onExpandedImagePathChange={() => {}}
            />
          </ComposerHandleProvider>
        ),
      },
      {},
      {
        composer: { scope: { kind: "new-thread", projectId: "p1" }, text: "" },
        composerRenderer: { attachmentSrc: (path: string) => path } as never,
      },
    );
    const picture = slot.getByAltText("shot.png");
    expect(shimmers(picture.parentElement!)).toBe(1);
    fireEvent[event](picture);
    expect(shimmers(slot.container)).toBe(0);
  });
});

describe("the name in a started-thread toast", () => {
  async function toastFor(thread: ExperimentalThreadState) {
    const app = await loadPluginApp(() => import("../app"));
    const overlay = app.appOverlays.find(({ id }) => id === "new-thread")!;
    renderSlot(overlay, {}, { threads: { thr_1: thread } });
    act(() => {
      shared.toasts.push({ kind: "single-success", threadId: "thr_1" });
    });
    return (await screen.findByText("Started in background")).parentElement!;
  }
  it("shimmers while the thread loads", async () => {
    expect(shimmers(await toastFor({ status: "loading", thread: null }))).toBe(1);
  });
});

describe("prompt templates", () => {
  async function overlay() {
    const app = await loadPluginApp(() => import("../app"));
    return app.appOverlays.find(({ id }) => id === "prompt-stash")!;
  }
  const open = () =>
    act(async () => {
      openPromptStashPicker(null);
      await import("../templates/PromptStashDialog");
    });
  const entry = (title: string) => ({
    id: title,
    createdAt: 1,
    revision: 0,
    title,
    text: title,
    mentions: [],
    attachments: [],
    context: {},
  });

  it("shows that a second import of saved drafts is running", async () => {
    localStorage.setItem(PROMPT_STASH_STORAGE_KEY, JSON.stringify([entry("Old draft")]));
    let isHeld = false;
    const changeTemplates = () =>
      isHeld ? new Promise(() => {}) : Promise.reject(new Error("offline"));
    renderSlot(await overlay(), {}, { rpc: { templates: () => [], changeTemplates } });
    await open();
    const retry = await screen.findByRole("button", { name: "Retry importing saved drafts" });
    isHeld = true;
    fireEvent.click(retry);
    expect(retry.isConnected).toBe(true);
    expect(retry.getAttribute("aria-busy")).toBe("true");
    expect(retry.textContent).toBe("Importing saved drafts…");
  });
});
