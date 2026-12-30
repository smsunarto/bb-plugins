import { fireEvent } from "@testing-library/react";
// @vitest-environment jsdom
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import type {
  ExperimentalComposerInput,
  ExperimentalComposerRendererApi,
} from "@get-bb/plugin-sdk/app";

type Device = { name: string; width: number; coarse: boolean };

const PHONE: Device = { name: "phone 390 touch", width: 390, coarse: true };
const DESKTOP: Device = { name: "desktop 1440 mouse", width: 1440, coarse: false };
const NARROW_MOUSE: Device = { name: "narrow 700 mouse", width: 700, coarse: false };
const TABLET: Device = { name: "tablet 820 touch", width: 820, coarse: true };

const EDITOR = "[data-promptbox-editor-scroll]";
const PROSE_MIRROR = "[data-promptbox-editor-content] .ProseMirror";

/** One media feature against the emulated device; unknown features do not match. */
function featureMatches(feature: string, device: Device): boolean {
  const [name, value] = feature.split(":").map((part) => part.trim());
  const px = (text: string) => Number.parseFloat(text) * (text.endsWith("rem") ? 16 : 1);
  if (name === "pointer") return value === (device.coarse ? "coarse" : "fine");
  if (name === "max-width" && value) return device.width <= px(value);
  if (name === "min-width" && value) return device.width >= px(value);
  const range = /^width\s*<\s*(.+)$/.exec(feature.trim());
  if (range) return device.width < px(range[1]!);
  return false;
}

function mediaMatches(query: string, device: Device): boolean {
  return query
    .split(/\s+and\s+/)
    .every((part) => featureMatches(part.replace(/^\(|\)$/g, ""), device));
}

function mockDevice(device: Device) {
  vi.stubGlobal(
    "matchMedia",
    (query: string) =>
      ({
        matches: mediaMatches(query, device),
        media: query,
        addEventListener() {},
        removeEventListener() {},
        addListener() {},
        removeListener() {},
      }) as unknown as MediaQueryList,
  );
}

async function mountThreadComposer(text = "") {
  const run = vi.fn();
  const input: ExperimentalComposerInput = {
    surface: "thread",
    executionControls: null,
    mentionTriggers: ["@"],
    commandTriggers: ["/"],
    resolveMentionLink: () => null,
    mentionMenuPlacement: "top",
    submission: {
      enter: {
        kind: "send",
        requiresInput: true,
        shortcut: { label: "Enter", ariaKeyshortcuts: "Enter" },
        run,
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
  const app = await loadPluginApp(() => import("../app"));
  const composer = app.composers[0];
  if (!composer) throw new Error("Composer replacement was not registered");
  const slot = renderSlot(
    composer,
    {},
    {
      composer: {
        scope: { kind: "thread", threadId: "t1", projectId: "p1", environmentId: null },
        text,
      },
      composerRenderer: renderer,
      rpc: {
        starredModels: () => ({ models: [] }),
        changeStarredModels: () => ({ models: [] }),
      },
    },
  );
  // BB's follow-up composer wrapper, unfocused (no data-follow-up-composer-expanded).
  slot.container.setAttribute("data-follow-up-composer", "");
  const editor = slot.container.querySelector<HTMLElement>(EDITOR);
  const proseMirror = slot.container.querySelector<HTMLElement>(PROSE_MIRROR);
  if (!editor || !proseMirror) throw new Error("The composer rendered no editor");
  return { slot, editor, proseMirror, run };
}

describe("the thread editor enterkeyhint by device", () => {
  beforeEach(() => {
    document.documentElement.classList.add("dark");
    localStorage.clear();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    document.documentElement.classList.remove("dark");
  });

  it.each(["ctrlKey", "metaKey"])(
    "falls back to primary submit for %s+Enter on touch",
    async (modifier) => {
      mockDevice(PHONE);
      const { slot, proseMirror, run } = await mountThreadComposer("Follow up");
      try {
        act(() => proseMirror.focus());
        fireEvent.keyDown(proseMirror, {
          key: "Enter",
          code: "Enter",
          isComposing: true,
          [modifier]: true,
        });
        expect(run).not.toHaveBeenCalled();
        expect(
          fireEvent.keyDown(proseMirror, { key: "Enter", code: "Enter", [modifier]: true }),
        ).toBe(false);
        expect(run).toHaveBeenCalledOnce();
      } finally {
        slot.lifecycle.unmount();
      }
    },
  );
  it.each([PHONE, TABLET].map((device) => [device.name, device] as const))(
    'uses enterkeyhint="enter" on a %s',
    async (_name, device) => {
      mockDevice(device);
      const { slot, proseMirror } = await mountThreadComposer();
      try {
        expect(proseMirror.getAttribute("enterkeyhint")).toBe("enter");
      } finally {
        slot.lifecycle.unmount();
      }
    },
  );

  it.each([DESKTOP, NARROW_MOUSE].map((device) => [device.name, device] as const))(
    'uses enterkeyhint="send" on a %s',
    async (_name, device) => {
      mockDevice(device);
      const { slot, proseMirror } = await mountThreadComposer();
      try {
        expect(proseMirror.getAttribute("enterkeyhint")).toBe("send");
      } finally {
        slot.lifecycle.unmount();
      }
    },
  );
});

/** A ResizeObserver whose entries the test delivers, one record per constructed observer. */
class FakeResizeObserver {
  static instances: FakeResizeObserver[] = [];
  readonly targets = new Set<Element>();
  constructor(readonly callback: ResizeObserverCallback) {
    FakeResizeObserver.instances.push(this);
  }
  observe(target: Element) {
    this.targets.add(target);
  }
  unobserve(target: Element) {
    this.targets.delete(target);
  }
  disconnect() {
    this.targets.clear();
  }
}

function observing(target: Element): FakeResizeObserver[] {
  return FakeResizeObserver.instances.filter((observer) => observer.targets.has(target));
}

describe("the caret on a touch screen when the editor's cap changes", () => {
  let frames = new Map<number, FrameRequestCallback>();
  let nextFrame = 0;

  const flushFrames = () =>
    act(() => {
      while (frames.size > 0) {
        const pending = [...frames.values()];
        frames = new Map();
        for (const frame of pending) frame(0);
      }
    });

  /** Delivers one border-box height for `target` to every observer watching it. */
  const resize = (target: Element, height: number) =>
    act(() => {
      for (const observer of observing(target)) {
        const entry = {
          target,
          borderBoxSize: [{ blockSize: height, inlineSize: 300 }],
          contentRect: { height },
        } as unknown as ResizeObserverEntry;
        observer.callback([entry], observer as unknown as ResizeObserver);
      }
    });

  /**
   * A 15-line draft whose caret sits below a 100px box, so a reveal scrolls the box.
   * jsdom has no layout, so the box, the caret and scrollTop are stubbed.
   */
  async function mountTallDraft(device: Device) {
    mockDevice(device);
    const text = Array.from({ length: 15 }, (_, line) => `Line ${line + 1}`).join("\n");
    const mounted = await mountThreadComposer(text);
    const { editor: scroll, proseMirror } = mounted;
    const tiptap = (proseMirror as HTMLElement & { editor?: { view: { coordsAtPos: unknown } } })
      .editor;
    if (!tiptap) throw new Error("The ProseMirror node carries no editor");
    const caretLookups = vi.fn(() => ({ top: 500, bottom: 520, left: 0, right: 0 }));
    tiptap.view.coordsAtPos = caretLookups;
    scroll.getBoundingClientRect = () => new DOMRect(0, 0, 300, 100);
    let scrollTop = 0;
    const scrolls: number[] = [];
    Object.defineProperty(scroll, "scrollTop", {
      configurable: true,
      get: () => scrollTop,
      set: (value: number) => {
        scrollTop = value;
        scrolls.push(value);
      },
    });
    flushFrames();
    scrolls.length = 0;
    caretLookups.mockClear();
    const focus = () => {
      act(() => proseMirror.focus());
      expect(scroll.contains(document.activeElement)).toBe(true);
      flushFrames();
      scrolls.length = 0;
      caretLookups.mockClear();
    };
    /** Shrinks the box the way the keyboard does: a taller height, then a shorter one. */
    const shrink = () => {
      resize(scroll, 338);
      resize(scroll, 203);
      flushFrames();
    };
    return { ...mounted, scroll, scrolls, caretLookups, focus, shrink };
  }

  beforeEach(() => {
    document.documentElement.classList.add("dark");
    localStorage.clear();
    FakeResizeObserver.instances = [];
    frames = new Map();
    vi.stubGlobal("ResizeObserver", FakeResizeObserver);
    vi.stubGlobal("requestAnimationFrame", (frame: FrameRequestCallback) => {
      nextFrame += 1;
      frames.set(nextFrame, frame);
      return nextFrame;
    });
    vi.stubGlobal("cancelAnimationFrame", (id: number) => {
      frames.delete(id);
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    document.documentElement.classList.remove("dark");
  });

  it("scrolls the caret into view when the cap shrinks while the editor is focused", async () => {
    const { slot, scroll, scrolls, caretLookups, focus, shrink } = await mountTallDraft(PHONE);
    try {
      expect(observing(scroll)).toHaveLength(1);
      focus();
      shrink();
      expect(caretLookups).toHaveBeenCalled();
      // Caret bottom 520 less box bottom 100, plus the reveal margin.
      expect(scrolls.at(-1)).toBeGreaterThanOrEqual(420);
    } finally {
      slot.lifecycle.unmount();
    }
    expect(observing(scroll)).toHaveLength(0);
  });

  it("leaves the scroll alone when the cap grows", async () => {
    const { slot, scroll, scrolls, focus, shrink } = await mountTallDraft(PHONE);
    try {
      focus();
      resize(scroll, 203);
      resize(scroll, 338);
      flushFrames();
      expect(scrolls).toEqual([]);
      // Control: the same mount reveals on a shrink.
      shrink();
      expect(scrolls.length).toBeGreaterThan(0);
    } finally {
      slot.lifecycle.unmount();
    }
  });

  it("leaves the scroll alone when the editor is not focused", async () => {
    const { slot, scrolls, focus, shrink } = await mountTallDraft(PHONE);
    try {
      shrink();
      expect(scrolls).toEqual([]);
      // Control: the same mount reveals once it has focus.
      focus();
      shrink();
      expect(scrolls.length).toBeGreaterThan(0);
    } finally {
      slot.lifecycle.unmount();
    }
  });

  it("does not watch the editor's height with a mouse", async () => {
    const { slot, scroll, scrolls, focus, shrink } = await mountTallDraft(DESKTOP);
    try {
      expect(observing(scroll)).toHaveLength(0);
      focus();
      shrink();
      expect(scrolls).toEqual([]);
    } finally {
      slot.lifecycle.unmount();
    }
  });
});
