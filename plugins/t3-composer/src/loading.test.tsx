// @vitest-environment jsdom
// What stands in for the composer's late parts until they arrive.
import { failedRead, mountUnanswered } from "@bb-plugins/testing/unanswered";
import type { ComposerAttachment, ExperimentalThreadState } from "@get-bb/plugin-sdk/app";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { renderWithPortals } from "../test/portals";
import { useEffect } from "react";
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { AttachmentPreview } from "./AttachmentPreview";
import { clearAllDispatchToasts, pushDispatchToast } from "./background-fire/toast-store";
import { ComposerHandleProvider } from "./composer-handle";
import { emitIncomingPromptLink } from "./prompt-links/events";
import { parsePromptLinkUrl } from "./prompt-links/url";
import { OPEN_PROMPT_STASH_EVENT } from "./prompt-stash/events";
import { PROMPT_STASH_STORAGE_KEY } from "./prompt-stash/store";
import { SecretPasteTraySlot } from "./secret-paste/SecretPasteTraySlot";
import type { SecretPasteController } from "./secret-paste/useSecretPaste";

const chunk = vi.hoisted(() => ({ isOffline: false }));
vi.mock("./secret-paste/SecretPasteTray", async (original) => {
  if (chunk.isOffline) throw new Error("offline");
  return original();
});

const shimmers = (root: ParentNode = document) => root.querySelectorAll(".animate-pulse").length;

afterEach(() => {
  cleanup();
  clearAllDispatchToasts();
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
            <AttachmentPreview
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
      pushDispatchToast({ kind: "single-success", threadId: "thr_1" });
    });
    return (await screen.findByText("Started in background")).parentElement!;
  }
  it("shimmers while the thread loads", async () => {
    expect(shimmers(await toastFor({ status: "loading", thread: null }))).toBe(1);
  });
  it.each(["error", "notFound"] as const)("leaves no empty line after %s", async (status) => {
    const text = await toastFor({ status, thread: null });
    expect(text.childElementCount).toBe(1);
  });
});

describe("a prompt link opened before bb is ready", () => {
  it("shimmers with the link's text, and claims nothing", async () => {
    const link = "https://bb.local/plugins/docs#bb-prompt?prompt=Fix+it&repo=bb/bb&provider=codex";
    emitIncomingPromptLink(parsePromptLinkUrl(link)!);
    const app = await loadPluginApp(() => import("../app"));
    const overlay = app.appOverlays.find(({ id }) => id === "prompt-links")!;
    const until = "[data-t3-prompt-link-banner] .animate-pulse";
    await mountUnanswered(renderWithPortals, overlay, {}, { until });
    const banners = document.querySelectorAll("[data-t3-prompt-link-banner]");
    expect([...banners].map((banner) => banner.textContent)).toEqual(["Opening prompt linkFix it"]);
  });
});

describe("prompt templates", () => {
  async function overlay() {
    const app = await loadPluginApp(() => import("../app"));
    return app.appOverlays.find(({ id }) => id === "prompt-stash")!;
  }
  const open = () =>
    act(async () => {
      window.dispatchEvent(new CustomEvent(OPEN_PROMPT_STASH_EVENT, { detail: null }));
      await import("./prompt-stash/PromptStashDialog");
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

  it("claims nothing before the templates arrive", async () => {
    const { component: Overlay } = await overlay();
    function OpenOverlay() {
      useEffect(() => {
        window.dispatchEvent(new CustomEvent(OPEN_PROMPT_STASH_EVENT, { detail: null }));
      }, []);
      return <Overlay />;
    }
    const until = "[data-t3-prompt-stash-dialog] .animate-pulse";
    await mountUnanswered(renderWithPortals, { component: OpenOverlay }, {}, { until });
    // Five rows, each a title and its Edit button.
    expect(shimmers(screen.getByRole("dialog"))).toBe(10);
  });

  it("says a first read failed, and shimmers again on Retry", async () => {
    const { read, retry } = failedRead();
    renderSlot(await overlay(), {}, { rpc: { templates: read } });
    await open();
    const dialog = await screen.findByRole("dialog");
    await screen.findByText("Could not load templates");
    expect(shimmers(dialog)).toBe(0);
    await act(() => retry(dialog));
    expect(shimmers(dialog)).toBe(10);
  });

  it("keeps the templates through a failed refresh, and shows that Retry is trying", async () => {
    let answer: () => Promise<unknown> = () => Promise.resolve([entry("Fix the login")]);
    const slot = renderSlot(await overlay(), {}, { rpc: { templates: () => answer() } });
    await open();
    await screen.findByText("Fix the login");
    answer = () => Promise.reject(new Error("offline"));
    await act(() => slot.behavior.setRealtimeConnectionState("reconnecting"));
    await act(() => slot.behavior.setRealtimeConnectionState("connected"));
    const retry = await screen.findByRole("button", { name: "Refresh failed · Retry" });
    screen.getByText("Fix the login");
    await waitFor(() => expect(retry.getAttribute("aria-busy")).toBe("false"));
    answer = () => new Promise(() => {});
    fireEvent.click(retry);
    await waitFor(() => expect(retry.getAttribute("aria-busy")).toBe("true"));
    expect(retry.textContent).toBe("Refreshing…");
    screen.getByText("Fix the login");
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
