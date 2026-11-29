// @vitest-environment jsdom
// The phone editor height is CSS. jsdom does no layout, so this mounts the composer as a
// thread composer inside BB's follow-up wrapper, loads app.css and then bb Monokai's
// follow-up composer rules (the theme can load after the plugin sheet), and resolves
// each property's winning declaration through the cascade: media and container
// conditions for the emulated device, !important, specificity, then source order.
// The measured heights are in the browser evidence.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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

/** BB's narrow-pane one-line mode is on below 30rem, so a phone gets Monokai's rule. */
function containerMatches(condition: string, device: Device): boolean {
  if (condition.includes("--follow-up-composer-container-compact: true")) {
    return device.width <= 480;
  }
  const width = /\(max-width:\s*([\d.]+)px\)/.exec(condition);
  // The composer card spans the viewport less 16px of page padding on a phone.
  return width ? Math.min(device.width, 768) - 16 <= Number(width[1]) : false;
}

function splitTopLevel(selectorList: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < selectorList.length; i++) {
    const char = selectorList[i];
    if (char === "(") depth++;
    else if (char === ")") depth--;
    else if (char === "," && depth === 0) {
      parts.push(selectorList.slice(start, i).trim());
      start = i + 1;
    }
  }
  parts.push(selectorList.slice(start).trim());
  return parts;
}

/** Selectors Level 4 specificity as [ids, classes, types], with :not() taking its argument's. */
function specificity(selector: string): [number, number, number] {
  let rest = selector;
  const total: [number, number, number] = [0, 0, 0];
  rest = rest.replace(/:(not|is|has)\(((?:[^()]|\([^()]*\))*)\)/g, (_, _name, inner: string) => {
    const best = splitTopLevel(inner)
      .map(specificity)
      .sort((a, b) => b[0] - a[0] || b[1] - a[1] || b[2] - a[2])[0]!;
    total[0] += best[0];
    total[1] += best[1];
    total[2] += best[2];
    return " ";
  });
  rest = rest.replace(/:where\((?:[^()]|\([^()]*\))*\)/g, " ");
  total[1] += (rest.match(/\[[^\]]*\]/g) ?? []).length;
  rest = rest.replace(/\[[^\]]*\]/g, " ");
  total[0] += (rest.match(/#[\w-]+/g) ?? []).length;
  total[1] += (rest.match(/\.[\w-]+/g) ?? []).length;
  total[1] += (rest.match(/(?<!:):[\w-]+/g) ?? []).length;
  total[2] += (rest.match(/::[\w-]+/g) ?? []).length;
  total[2] += (rest.replace(/[.:#][\w-]+/g, " ").match(/(^|[\s>+~])[a-zA-Z][\w-]*/g) ?? []).length;
  return total;
}

type Declaration = {
  value: string;
  important: boolean;
  specificity: [number, number, number];
  order: number;
};

function sheetText(): string {
  const app = readFileSync(join(__dirname, "../app.css"), "utf8");
  const theme = readFileSync(join(__dirname, "../../monokai/themes/bb-monokai.css"), "utf8");
  // jsdom cannot parse the whole theme; take its follow-up composer geometry rules.
  const start = theme.indexOf("/* New-thread geometry is the reference");
  const end = theme.indexOf("/* Keep empty composers quiet");
  expect(start).toBeGreaterThan(-1);
  expect(end).toBeGreaterThan(start);
  return `${app}\n${theme.slice(start, end)}`;
}

/** The value of `property` that wins on `element` for `device`, or "" when none applies. */
function computed(element: Element, property: string, device: Device): string {
  const style = document.createElement("style");
  style.textContent = sheetText();
  document.head.append(style);
  const declarations: Declaration[] = [];
  let order = 0;
  const walk = (rules: CSSRuleList) => {
    for (const rule of rules) {
      if (rule instanceof CSSMediaRule) {
        if (mediaMatches(rule.media.mediaText, device)) walk(rule.cssRules);
      } else if (rule.constructor.name === "CSSContainerRule") {
        const container = rule as CSSGroupingRule & { conditionText: string };
        if (containerMatches(container.conditionText, device)) walk(container.cssRules);
      } else if (rule instanceof CSSStyleRule) {
        order++;
        const value = rule.style.getPropertyValue(property);
        if (value === "") continue;
        const matching = splitTopLevel(rule.selectorText.replace(/\s+/g, " ")).filter((selector) =>
          element.matches(selector),
        );
        if (matching.length === 0) continue;
        const best = matching
          .map(specificity)
          .sort((a, b) => b[0] - a[0] || b[1] - a[1] || b[2] - a[2])[0]!;
        declarations.push({
          value: value.replace(/\s+/g, " ").replace(/\(\s/g, "(").replace(/\s\)/g, ")").trim(),
          important: rule.style.getPropertyPriority(property) === "important",
          specificity: best,
          order,
        });
      }
    }
  };
  walk(style.sheet!.cssRules);
  style.remove();
  const inline = (element as HTMLElement).style?.getPropertyValue(property);
  if (inline) {
    declarations.push({ value: inline, important: false, specificity: [1000, 0, 0], order });
  }
  declarations.sort(
    (a, b) =>
      Number(a.important) - Number(b.important) ||
      a.specificity[0] - b.specificity[0] ||
      a.specificity[1] - b.specificity[1] ||
      a.specificity[2] - b.specificity[2] ||
      a.order - b.order,
  );
  return declarations.at(-1)?.value ?? "";
}

/** Custom properties inherit, so read the nearest ancestor that sets one. */
function inherited(element: Element, property: string, device: Device): string {
  for (let node: Element | null = element; node; node = node.parentElement) {
    const value = computed(node, property, device);
    if (value !== "") return value;
  }
  return "";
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

async function mountThreadComposer() {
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
        run: vi.fn(),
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
      composer: { scope: { kind: "thread", threadId: "t1" }, text: "" },
      composerRenderer: renderer,
      rpc: {
        starredModels: () => ({ models: [] }),
        changeStarredModels: () => ({ models: [] }),
      },
    },
  );
  // BB's follow-up composer wrapper, unfocused (no data-follow-up-composer-expanded).
  slot.container.setAttribute("data-follow-up-composer", "");
  const editor = slot.container.querySelector(EDITOR);
  const proseMirror = slot.container.querySelector(PROSE_MIRROR);
  if (!editor || !proseMirror) throw new Error("The composer rendered no editor");
  return { slot, editor, proseMirror };
}

describe("the thread editor height by device", () => {
  beforeEach(() => {
    document.documentElement.classList.add("dark");
    localStorage.clear();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    document.documentElement.classList.remove("dark");
  });

  it("opens two lines tall on a phone and grows to 40% of the visible height", async () => {
    mockDevice(PHONE);
    const { slot, editor, proseMirror } = await mountThreadComposer();
    try {
      expect(inherited(editor, "--t3-composer-editor-min-lines", PHONE)).toBe("2");
      // The phone rule outranks bb Monokai's one-line rule for unfocused narrow composers.
      expect(computed(editor, "min-height", PHONE)).toBe(
        "calc(var(--t3-composer-editor-min-lines) * var(--t3-composer-editor-line-height) + 8px)",
      );
      expect(computed(editor, "max-height", PHONE)).toBe(
        "min(calc(var(--bb-shell-height, 100dvh) * 0.4), var(--composer-editor-available-height, 100dvh))",
      );
      // The editable area fills both lines, so a long-press anywhere in it can paste.
      expect(computed(proseMirror, "min-height", PHONE)).toBe(
        "calc(var(--t3-composer-editor-min-lines, 1) * var(--t3-composer-editor-line-height))",
      );
    } finally {
      slot.lifecycle.unmount();
    }
  });

  it.each([DESKTOP, NARROW_MOUSE])(
    "keeps two 20px lines and the 50% cap on a %s",
    async (device) => {
      mockDevice(device);
      const { slot, editor, proseMirror } = await mountThreadComposer();
      try {
        expect(inherited(editor, "--t3-composer-editor-min-lines", device)).toBe("");
        expect(computed(editor, "min-height", device)).toBe("48px");
        expect(computed(editor, "max-height", device)).toBe(
          "min(calc(var(--bb-shell-height, 100dvh) * 0.5), var(--composer-editor-available-height, 100dvh))",
        );
        expect(computed(proseMirror, "min-height", device)).toBe("20px");
      } finally {
        slot.lifecycle.unmount();
      }
    },
  );

  it("keeps one touch line and the 50% cap on an 820 tablet", async () => {
    mockDevice(TABLET);
    const { slot, editor } = await mountThreadComposer();
    try {
      expect(inherited(editor, "--t3-composer-editor-min-lines", TABLET)).toBe("");
      expect(computed(editor, "min-height", TABLET)).toBe(
        "calc(var(--t3-composer-editor-min-lines, 1) * var(--t3-composer-editor-line-height) + 8px)",
      );
      expect(computed(editor, "max-height", TABLET)).toBe(
        "min(calc(var(--bb-shell-height, 100dvh) * 0.5), var(--composer-editor-available-height, 100dvh))",
      );
    } finally {
      slot.lifecycle.unmount();
    }
  });
});
