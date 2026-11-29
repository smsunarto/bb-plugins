// @vitest-environment jsdom
// The phone editor height is CSS in app.css plus a measured room from
// phone-editor-room.ts. jsdom drops declarations built from nested var() and min(), so
// this reads app.css's rules with a small parser and drives the room with fake
// ResizeObserver entries; the measured heights are in the browser evidence.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  observePhoneEditorRoom,
  PHONE_EDITOR_ROOM_PROPERTY,
  phoneEditorRoom,
} from "./phone-editor-room";

const PHONE_QUERY = "(pointer: coarse) and (max-width: 767px)";
const FOLLOW_UP_EDITOR = "[data-promptbox-input-region] [data-promptbox-editor-scroll]";

type Rule = { media: string | null; selector: string; declarations: Map<string, string> };

const squash = (text: string) => text.replace(/\s+/g, " ").trim();

/** app.css's style rules, top level and one @media deep, with whitespace collapsed. */
function rules(): Rule[] {
  const css = readFileSync(join(__dirname, "../app.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
  const out: Rule[] = [];
  const walk = (text: string, media: string | null) => {
    let i = 0;
    while (i < text.length) {
      const open = text.indexOf("{", i);
      if (open === -1) return;
      let depth = 1;
      let close = open + 1;
      for (; depth > 0; close++) {
        if (text[close] === "{") depth++;
        else if (text[close] === "}") depth--;
      }
      const prelude = squash(text.slice(i, open));
      const body = text.slice(open + 1, close - 1);
      if (prelude.startsWith("@media")) walk(body, prelude.slice("@media".length).trim());
      else if (!prelude.startsWith("@")) {
        const declarations = new Map<string, string>();
        for (const part of body.split(/;(?![^(]*\))/)) {
          const colon = part.indexOf(":");
          if (colon > 0)
            declarations.set(squash(part.slice(0, colon)), squash(part.slice(colon + 1)));
        }
        out.push({ media, selector: prelude, declarations });
      }
      i = close;
    }
  };
  walk(css, null);
  return out;
}

/** The value the last rule under `media` whose selector names `selector` declares. */
function declared(media: string | null, selector: string, property: string): string {
  const matching = rules().filter(
    (rule) =>
      rule.media === media && rule.selector.includes(selector) && rule.declarations.has(property),
  );
  return matching.at(-1)?.declarations.get(property) ?? "";
}

describe("the editor height on phones", () => {
  it("opens two lines tall on phones and one on other touch screens", () => {
    expect(declared(PHONE_QUERY, "[data-promptbox]", "--t3-composer-editor-min-lines")).toBe("2");
    const floor = declared("(pointer: coarse)", FOLLOW_UP_EDITOR, "min-height");
    expect(floor).toContain(
      "var(--t3-composer-editor-min-lines, 1) * var(--t3-composer-editor-line-height)",
    );
    expect(floor).toContain("+ 8px");
    expect(floor).toContain("!important");
  });

  it("stops the thread editor where the header and a line of the last message still fit", () => {
    expect(declared(PHONE_QUERY, "[data-promptbox]", "--t3-composer-editor-room-reserve")).toBe(
      "calc(6.25rem + var(--t3-composer-editor-line-height))",
    );
    const cap = declared(null, FOLLOW_UP_EDITOR, "max-height");
    expect(cap).toContain("calc(var(--bb-shell-height, 100dvh) * 0.5)");
    expect(cap).toContain(
      "var(--t3-composer-editor-room, var(--bb-shell-height, 100dvh)) - var(--t3-composer-editor-room-reserve, 0px)",
    );
  });

  it("keeps the desktop floor of two 20px lines", () => {
    expect(
      declared(null, ":not([data-promptbox-compact]) [data-promptbox-editor-scroll]", "min-height"),
    ).toBe("48px !important");
  });
});

describe("phoneEditorRoom", () => {
  it("is the viewport less the footer's chrome around the editor", () => {
    // 390×844 with the keyboard open: a 461px viewport and 174px of trays, action row and padding.
    expect(phoneEditorRoom(461, 174)).toBe(287);
  });

  it("waits for both sizes and never goes negative", () => {
    expect(phoneEditorRoom(461, undefined)).toBeNull();
    expect(phoneEditorRoom(100, 344)).toBe(0);
  });
});

describe("observePhoneEditorRoom", () => {
  const observed = new Map<Element, ResizeObserverCallback>();
  let callback: ResizeObserverCallback;
  let frames: FrameRequestCallback[];

  beforeEach(() => {
    frames = [];
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => frames.push(cb));
    vi.stubGlobal("cancelAnimationFrame", () => {});
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(cb: ResizeObserverCallback) {
          callback = cb;
        }
        observe(target: Element) {
          observed.set(target, callback);
        }
        unobserve(target: Element) {
          observed.delete(target);
        }
        disconnect() {}
      },
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    observed.clear();
    document.body.replaceChildren();
  });

  function sized(element: HTMLElement, height: number) {
    Object.defineProperty(element, "offsetHeight", { configurable: true, value: height });
  }

  function mount(withViewport: boolean) {
    const viewport = document.createElement("div");
    if (withViewport) viewport.setAttribute("data-page-scroll-viewport", "");
    const footer = document.createElement("div");
    footer.setAttribute("data-scroll-footer", "");
    const form = document.createElement("form");
    const editor = document.createElement("div");
    form.append(editor);
    footer.append(form);
    viewport.append(footer);
    document.body.append(viewport);
    return { viewport, footer, form, editor };
  }

  function resize(...targets: Array<[Element, number]>) {
    callback(
      targets.map(
        ([target, height]) => ({ target, contentRect: { height } }) as ResizeObserverEntry,
      ),
      {} as ResizeObserver,
    );
  }

  function flushFrames() {
    for (const frame of frames.splice(0)) frame(0);
  }

  it("applies the room in the next frame and clears it on stop", () => {
    const { viewport, footer, form, editor } = mount(true);
    const stop = observePhoneEditorRoom(form, editor);
    expect(observed.size).toBe(3);
    sized(footer, 230);
    sized(editor, 56);
    resize([viewport, 461], [footer, 230], [editor, 56]);
    expect(form.style.getPropertyValue(PHONE_EDITOR_ROOM_PROPERTY)).toBe("");
    flushFrames();
    expect(form.style.getPropertyValue(PHONE_EDITOR_ROOM_PROPERTY)).toBe("287px");
    stop();
    expect(form.style.getPropertyValue(PHONE_EDITOR_ROOM_PROPERTY)).toBe("");
    expect(observed.size).toBe(0);
  });

  it("reads the footer and editor together when only the footer reports", () => {
    const { viewport, footer, form, editor } = mount(true);
    observePhoneEditorRoom(form, editor);
    sized(footer, 337);
    sized(editor, 163);
    resize([viewport, 461], [footer, 337], [editor, 163]);
    flushFrames();
    expect(form.style.getPropertyValue(PHONE_EDITOR_ROOM_PROPERTY)).toBe("287px");
    // A tray grows by 20px while the editor stays at its cap.
    sized(footer, 357);
    resize([footer, 357]);
    flushFrames();
    expect(form.style.getPropertyValue(PHONE_EDITOR_ROOM_PROPERTY)).toBe("267px");
  });

  it("sets nothing outside BB's page scroll viewport", () => {
    const { form, editor } = mount(false);
    observePhoneEditorRoom(form, editor);
    expect(observed.size).toBe(0);
    expect(form.style.getPropertyValue(PHONE_EDITOR_ROOM_PROPERTY)).toBe("");
  });
});
