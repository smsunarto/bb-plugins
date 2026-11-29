import { afterEach, expect, test } from "bun:test";
import { installDom } from "@bb-plugins/testing";

installDom();
const { mountLightboxAnnotate } = await import("../src/app/image-annotator/lightbox-hook.ts");
const { ANNOTATE_EVENT, ANNOTATE_PROBE_EVENT } =
  await import("../src/app/image-annotator/bridge.ts");
const { annotateRequest, closeAnnotator } = await import("../src/app/image-annotator/request.ts");
const { loadPluginApp, mountPluginContentScripts } = await import("@get-bb/plugin-sdk/testing/app");

const CLOSE_CLASSES = "absolute right-2 top-2 size-11 rounded-full bg-black/45 text-white";

/** bb's image lightbox as `image-lightbox.tsx` renders it: a dialog portalled into body. */
function lightbox({
  src = "/api/files/shot.png",
  alt = "shot.png",
  video = false,
  onClose = () => {},
} = {}) {
  const dialog = document.createElement("div");
  dialog.setAttribute("role", "dialog");
  dialog.setAttribute("aria-modal", "true");
  dialog.tabIndex = -1;
  if (video) {
    dialog.append(document.createElement("video"));
  } else {
    const image = document.createElement("img");
    image.src = src;
    image.alt = alt;
    dialog.append(image);
  }
  const close = document.createElement("button");
  close.className = CLOSE_CLASSES;
  close.setAttribute("aria-label", video ? "Close video preview" : "Close image preview");
  close.addEventListener("click", () => {
    onClose();
    dialog.remove();
  });
  dialog.append(close);
  return dialog;
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
const buttons = () => document.querySelectorAll("[data-ks-annotate]");

afterEach(() => {
  document.body.replaceChildren();
  document.head.replaceChildren();
  closeAnnotator();
});

test("adds a labelled Annotate button beside the close button, styled from bb's", () => {
  document.body.append(lightbox());
  const controller = new window.AbortController();
  mountLightboxAnnotate(document, controller.signal, () => {});
  const [button] = buttons();
  expect(button?.textContent).toBe("Annotate");
  expect(button?.querySelector("svg")?.getAttribute("aria-hidden")).toBe("true");
  expect(button?.className).toBe(CLOSE_CLASSES);
  expect(button?.nextElementSibling?.getAttribute("aria-label")).toBe("Close image preview");
  expect(button?.getAttribute("aria-keyshortcuts")).toBe("A");
  expect(document.querySelectorAll("style[data-ks-annotate-style]")).toHaveLength(1);
  controller.abort();
});

test("decorates a lightbox opened after mount, once, and leaves the video lightbox alone", async () => {
  const controller = new window.AbortController();
  mountLightboxAnnotate(document, controller.signal, () => {});
  const dialog = lightbox();
  document.body.append(dialog);
  document.body.append(lightbox({ video: true }));
  await flush();
  expect(buttons()).toHaveLength(1);
  // React moving the portal node re-adds it: still one button.
  document.body.append(dialog);
  await flush();
  expect(dialog.querySelectorAll("[data-ks-annotate]")).toHaveLength(1);
  controller.abort();
});

test("Annotate closes bb's lightbox and hands over the shown image", async () => {
  const opened: unknown[] = [];
  let closed = 0;
  const controller = new window.AbortController();
  mountLightboxAnnotate(document, controller.signal, (image) => opened.push(image));
  document.body.append(lightbox({ onClose: () => closed++ }));
  await flush();
  (buttons()[0] as HTMLButtonElement).click();
  expect(closed).toBe(1);
  expect(opened).toEqual([{ src: "http://localhost/api/files/shot.png", alt: "shot.png" }]);
  controller.abort();
});

test("the A key annotates; typed, modified and other keys do not", async () => {
  const opened: unknown[] = [];
  const controller = new window.AbortController();
  mountLightboxAnnotate(document, controller.signal, (image) => opened.push(image));
  const dialog = lightbox();
  document.body.append(dialog);
  await flush();
  dialog.dispatchEvent(
    new window.KeyboardEvent("keydown", { key: "a", metaKey: true, bubbles: true }),
  );
  dialog.dispatchEvent(new window.KeyboardEvent("keydown", { key: "b", bubbles: true }));
  expect(opened).toEqual([]);
  dialog.dispatchEvent(
    new window.KeyboardEvent("keydown", { key: "A", bubbles: true, cancelable: true }),
  );
  expect(opened).toHaveLength(1);
  controller.abort();
});

test("dispose removes the button, the style and stops watching", async () => {
  const controller = new window.AbortController();
  const dispose = mountLightboxAnnotate(document, controller.signal, () => {});
  document.body.append(lightbox());
  await flush();
  dispose();
  expect(buttons()).toHaveLength(0);
  expect(document.querySelectorAll("style[data-ks-annotate-style]")).toHaveLength(0);
  document.body.append(lightbox());
  await flush();
  expect(buttons()).toHaveLength(0);
  dispose();
});

test("opening and closing the lightbox many times leaks no observer or listener", async () => {
  const add = EventTarget.prototype.addEventListener;
  const remove = EventTarget.prototype.removeEventListener;
  const added: {
    target: EventTarget;
    type: string;
    signal: AbortSignal | undefined;
    listener: unknown;
  }[] = [];
  EventTarget.prototype.addEventListener = function (type, listener, options) {
    const signal = typeof options === "object" ? options?.signal : undefined;
    added.push({ target: this, type, signal, listener });
    return add.call(this, type, listener, options);
  };
  EventTarget.prototype.removeEventListener = function (type, listener, options) {
    const index = added.findIndex(
      (entry) => entry.target === this && entry.type === type && entry.listener === listener,
    );
    if (index >= 0) added.splice(index, 1);
    return remove.call(this, type, listener, options);
  };
  const Observer = globalThis.MutationObserver;
  let observers = 0;
  let connected = 0;
  globalThis.MutationObserver = window.MutationObserver = class extends Observer {
    constructor(callback: MutationCallback) {
      super(callback);
      observers++;
    }
    override observe(target: Node, options?: MutationObserverInit) {
      connected++;
      super.observe(target, options);
    }
    override disconnect() {
      connected--;
      super.disconnect();
    }
  };
  try {
    const controller = new window.AbortController();
    const dispose = mountLightboxAnnotate(document, controller.signal, () => {});
    const settled = () => added.filter(({ signal }) => !signal?.aborted).length;
    const baseline = settled();
    for (let round = 0; round < 50; round++) {
      document.body.append(lightbox());
      await flush();
      (buttons()[0] as HTMLButtonElement).click();
      await flush();
    }
    expect(buttons()).toHaveLength(0);
    // Every per-lightbox listener went with its lightbox; only the mount's own remain.
    expect(settled()).toBe(baseline);
    expect(observers).toBe(1);
    expect(connected).toBe(1);
    dispose();
    expect(connected).toBe(0);
    expect(settled()).toBe(0);
  } finally {
    EventTarget.prototype.addEventListener = add;
    EventTarget.prototype.removeEventListener = remove;
    globalThis.MutationObserver = window.MutationObserver = Observer;
  }
});

test("the registered content script opens the annotator from the lightbox and from genui", async () => {
  const captured = await loadPluginApp(() => import("../src/app/app.tsx"));
  const mounted = await mountPluginContentScripts(captured, { pluginId: "kitchen-sink" });
  expect(mounted.inspection.mountedIds).toContain("image-annotator");

  const pane = document.createElement("div");
  pane.setAttribute("data-split-pane-id", "pane-2");
  const thumbnail = document.createElement("button");
  pane.append(thumbnail);
  document.body.append(pane);
  thumbnail.dispatchEvent(new window.Event("pointerdown", { bubbles: true }));
  document.body.append(lightbox());
  await flush();
  // A press inside the lightbox keeps the pane the image was opened from.
  (buttons()[0] as HTMLButtonElement).dispatchEvent(
    new window.Event("pointerdown", { bubbles: true }),
  );
  (buttons()[0] as HTMLButtonElement).click();
  expect(annotateRequest()).toMatchObject({
    src: "http://localhost/api/files/shot.png",
    alt: "shot.png",
    paneId: "pane-2",
  });

  expect(window.dispatchEvent(new window.Event(ANNOTATE_PROBE_EVENT, { cancelable: true }))).toBe(
    false,
  );
  const accepted = window.dispatchEvent(
    new window.CustomEvent(ANNOTATE_EVENT, {
      cancelable: true,
      detail: { src: "data:image/png;base64,AA", alt: "chart" },
    }),
  );
  expect(accepted).toBe(false);
  expect(annotateRequest()).toMatchObject({ src: "data:image/png;base64,AA", alt: "chart" });

  await mounted.lifecycle.dispose();
  expect(window.dispatchEvent(new window.Event(ANNOTATE_PROBE_EVENT, { cancelable: true }))).toBe(
    true,
  );
  expect(document.querySelectorAll("style[data-ks-annotate-style]")).toHaveLength(0);
});
