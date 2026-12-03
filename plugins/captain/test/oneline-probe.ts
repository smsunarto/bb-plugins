/**
 * The one-line rule for Captain's UI text (BBP-286), as a page function:
 * every title, header, label, row name, status, button label and chip stays
 * on one line and truncates; only paragraph text wraps. Paragraphs are opted
 * out by marking their container `data-captain-prose`.
 *
 * `onelineProbe` runs in the page and must stay self-contained: the layout
 * test sends its source to Chromium, and the same source runs through
 * `agent-browser eval` on a bb test instance.
 */

export type OnelineText = {
  /** The text, collapsed and cut to 80 characters. */
  text: string;
  /** Distinct lines the text occupies. */
  lines: number;
  /** Where it is: the line container's tag and data attributes, then its nearest test id. */
  where: string;
  /** The container clips its text (an ellipsis or a fade). */
  clipped: boolean;
  /** For clipped text: a title, accessible name or marked disclosure carries the whole text. */
  reachable: boolean;
};

export type OnelineReport = {
  /** Non-paragraph text on more than one line. */
  wrapped: OnelineText[];
  /** Non-paragraph text that is clipped to one line. */
  clipped: OnelineText[];
  /** Every line container checked. */
  checked: number;
};

/** Attribute that marks a paragraph container: text inside it may wrap. */
export const PROSE_ATTR = "data-captain-prose";
/**
 * Attribute that marks clipped text whose whole text a disclosure next to it
 * shows (such as the ship title's More), so it needs no tooltip.
 */
export const DISCLOSED_ATTR = "data-captain-disclosed";

export function onelineProbe(root: Element = document.body): OnelineReport {
  const PROSE = "[data-captain-prose]";
  const DISCLOSED = "[data-captain-disclosed]";
  const collapse = (text: string) => text.replace(/\s+/gu, " ").trim();

  /** The nearest ancestor that lays out lines: not inline, not `display: contents`. */
  const lineContainer = (node: Node): HTMLElement | null => {
    let element = node.parentElement;
    while (element !== null && element !== root.parentElement) {
      const display = getComputedStyle(element).display;
      if (display !== "inline" && display !== "contents") return element;
      element = element.parentElement;
    }
    return null;
  };

  const hidden = (element: HTMLElement): boolean => {
    if (element.closest("[hidden], [aria-hidden=true], template, script, style") !== null) {
      return true;
    }
    const rect = element.getBoundingClientRect();
    // sr-only text is clipped to a 1px box; a reader never sees it wrap.
    if (rect.width <= 1 || rect.height <= 1) return true;
    const style = getComputedStyle(element);
    return style.visibility === "hidden" || Number(style.opacity) === 0;
  };

  const describe = (element: HTMLElement): string => {
    const data = [...element.attributes]
      .filter((attribute) => attribute.name.startsWith("data-") && attribute.value.length < 40)
      .filter((attribute) => !attribute.name.startsWith("data-bb-"))
      .slice(0, 2)
      .map((attribute) => `[${attribute.name}${attribute.value ? `="${attribute.value}"` : ""}]`)
      .join("");
    const testId = element.closest("[data-testid]")?.getAttribute("data-testid");
    return `${element.tagName.toLowerCase()}${data}${testId ? ` in ${testId}` : ""}`;
  };

  /** Lines a set of text boxes spans: boxes that overlap vertically share a line. */
  const countLines = (rects: DOMRect[]): number => {
    const bands: { top: number; bottom: number }[] = [];
    for (const rect of [...rects].sort((a, b) => a.top - b.top)) {
      const band = bands.find(
        (each) =>
          Math.min(each.bottom, rect.bottom) - Math.max(each.top, rect.top) >
          Math.min(each.bottom - each.top, rect.height) / 2,
      );
      if (band === undefined) bands.push({ top: rect.top, bottom: rect.bottom });
      else {
        band.top = Math.min(band.top, rect.top);
        band.bottom = Math.max(band.bottom, rect.bottom);
      }
    }
    return bands.length;
  };

  const reachable = (element: HTMLElement, text: string): boolean => {
    if (element.closest(DISCLOSED) !== null) return true;
    const needle = text.slice(0, 40);
    for (let at: HTMLElement | null = element; at !== null; at = at.parentElement) {
      for (const name of ["title", "aria-label", "data-tooltip"]) {
        if (collapse(at.getAttribute(name) ?? "").includes(needle)) return true;
      }
      const labelledBy = at.getAttribute("aria-labelledby") ?? at.getAttribute("aria-describedby");
      if (labelledBy !== null) {
        const named = labelledBy
          .split(/\s+/u)
          .map((id) => document.getElementById(id)?.textContent ?? "")
          .join(" ");
        if (collapse(named).includes(needle)) return true;
      }
      if (at === root) break;
    }
    return false;
  };

  const groups = new Map<HTMLElement, Text[]>();
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
    if (collapse(node.textContent ?? "") === "") continue;
    const container = lineContainer(node);
    if (container === null) continue;
    if (container.closest(`${PROSE}, textarea, input, select, pre, code`) !== null) continue;
    const list = groups.get(container) ?? [];
    list.push(node as Text);
    groups.set(container, list);
  }

  const wrapped: OnelineText[] = [];
  const clipped: OnelineText[] = [];
  let checked = 0;
  for (const [container, texts] of groups) {
    if (hidden(container)) continue;
    checked += 1;
    const rects: DOMRect[] = [];
    for (const text of texts) {
      const range = document.createRange();
      range.selectNodeContents(text);
      for (const rect of range.getClientRects()) {
        if (rect.width > 0.5 && rect.height > 0.5) rects.push(rect);
      }
    }
    if (rects.length === 0) continue;
    const text = collapse(container.textContent ?? "");
    const lines = countLines(rects);
    const isClipped = container.scrollWidth > container.clientWidth + 1;
    const entry: OnelineText = {
      text: text.slice(0, 80),
      lines,
      where: describe(container),
      clipped: isClipped,
      reachable: isClipped ? reachable(container, text) : true,
    };
    if (lines > 1) wrapped.push(entry);
    else if (isClipped) clipped.push(entry);
  }
  return { wrapped, clipped, checked };
}
