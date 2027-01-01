import { afterEach, expect, test } from "vite-plus/test";
import { installDom } from "@bb-plugins/testing";

installDom();
const { mountLightboxAnnotate } = await import("../src/app/image-annotator/lightbox-hook.ts");
const { ANNOTATE_VIEWER_EVENT } = await import("../src/app/image-annotator/bridge.ts");
const { annotateRequest, closeAnnotator, setAnnotateTarget } =
  await import("../src/app/image-annotator/request.ts");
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

/** A thread to send to, switchable, counting its listeners. */
function availability(initial = true) {
  let value = initial;
  const listeners = new Set<() => void>();
  return {
    get: () => value,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    set(next: boolean) {
      value = next;
      for (const listener of listeners) listener();
    },
    listeners,
  };
}

afterEach(() => {
  document.body.replaceChildren();
  document.head.replaceChildren();
  closeAnnotator();
  setAnnotateTarget(null);
});

test("a click hands over where the picture was, so the editor grows from it; the A key does not", async () => {
  const opened: { from?: unknown }[] = [];
  const controller = new window.AbortController();
  mountLightboxAnnotate(document, controller.signal, availability(), (image) => opened.push(image));
  const dialog = lightbox();
  document.body.append(dialog);
  await flush();
  const image = dialog.querySelector("img")!;
  // A 400×200 picture shown whole in a 300×300 box.
  image.getBoundingClientRect = () => ({ x: 0, y: 0, width: 300, height: 300 }) as DOMRect;
  Object.defineProperties(image, { naturalWidth: { value: 400 }, naturalHeight: { value: 200 } });
  (buttons()[0] as HTMLButtonElement).click();
  expect(opened[0]?.from).toEqual({ x: 0, y: 75, width: 300, height: 150 });
  document.body.append(dialog);
  await flush();
  dialog.dispatchEvent(new window.KeyboardEvent("keydown", { key: "a", bubbles: true }));
  expect(opened[1]?.from).toBeUndefined();
  controller.abort();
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
    const available = availability();
    const dispose = mountLightboxAnnotate(document, controller.signal, available, () => {});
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
    expect(available.listeners.size).toBe(1);
    dispose();
    expect(connected).toBe(0);
    expect(settled()).toBe(0);
    expect(available.listeners.size).toBe(0);
  } finally {
    EventTarget.prototype.addEventListener = add;
    EventTarget.prototype.removeEventListener = remove;
    globalThis.MutationObserver = window.MutationObserver = Observer;
  }
});

const PICTURE = {
  src: "data:image/png;base64,AA",
  alt: "Diagram",
  size: { width: 800, height: 400 },
  from: { x: 10, y: 20, width: 400, height: 200 },
};

/** genui's diagram view (`FullScreen` in its viewer.tsx): a dialog inside a portal, its buttons in a row. */
function diagramView(read: () => Promise<typeof PICTURE | null> = async () => PICTURE) {
  const portal = document.createElement("div");
  portal.innerHTML = `<dialog open aria-modal="true" aria-label="Diagram" tabindex="-1">
    <div><button aria-label="Copy"></button><button aria-label="Close" class="size-11 bg-surface-recessed"></button></div>
  </dialog>`;
  document.body.append(portal);
  const dialog = portal.querySelector("dialog")!;
  const close = portal.querySelector<HTMLButtonElement>('[aria-label="Close"]')!;
  const controller = new window.AbortController();
  close.addEventListener("click", () => {
    portal.remove();
    controller.abort();
  });
  let reads = 0;
  const picture = () => {
    reads++;
    return read();
  };
  window.dispatchEvent(
    new window.CustomEvent(ANNOTATE_VIEWER_EVENT, {
      detail: { dialog, close, signal: controller.signal, picture },
    }),
  );
  return { portal, dialog, close, reads: () => reads };
}
const pressA = (target: Element) =>
  target.dispatchEvent(new window.KeyboardEvent("keydown", { key: "a", bubbles: true }));

test("the registered content script opens the annotator from the lightbox and from genui's diagram view", async () => {
  const captured = await loadPluginApp(() => import("../src/app/app.tsx"));
  const mounted = await mountPluginContentScripts(captured, { pluginId: "kitchen-sink" });
  expect(mounted.inspection.mountedIds).toContain("image-annotator");

  // No thread to send to: the button is hidden and A does nothing.
  const view = diagramView();
  expect(buttons()[0]?.hasAttribute("data-ks-annotate-off")).toBe(true);
  pressA(view.dialog);
  await flush();
  expect(view.reads()).toBe(0);

  setAnnotateTarget("thr_1");
  (buttons()[0] as HTMLButtonElement).click();
  await flush();
  expect(annotateRequest()).toMatchObject(PICTURE);

  document.body.append(lightbox());
  await flush();
  (buttons()[0] as HTMLButtonElement).click();
  expect(annotateRequest()).toMatchObject({
    src: "http://localhost/api/files/shot.png",
    alt: "shot.png",
  });

  const left = diagramView();
  await mounted.lifecycle.dispose();
  expect(left.dialog.querySelector("[data-ks-annotate]")).toBeNull();
  left.close.click();
  diagramView();
  expect(buttons()).toHaveLength(0);
  expect(document.querySelectorAll("style[data-ks-annotate-style]")).toHaveLength(0);
});
