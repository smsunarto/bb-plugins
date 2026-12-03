/**
 * The one-line rule for Captain's UI text (BBP-286), as a page script: every
 * title, header, label, row name, status, button label and chip stays on one
 * line and truncates; only paragraph text wraps. Paragraphs are opted out by
 * marking their container `data-captain-prose`.
 *
 *   await page.evaluate(onelineProbeScript("document.body"))
 *
 * The functions below run in the page. `onelineProbeScript` sends their
 * source there, so each may reference only the others and browser globals.
 * The same script runs through `agent-browser eval` on a bb test instance.
 */

export type OnelineText = {
  /** The text, collapsed and cut to 80 characters. */
  text: string;
  /** Distinct lines the text occupies. */
  lines: number;
  /** Where it is: the line container's tag and data attributes, then its nearest test id. */
  where: string;
  /** The container clips its text. */
  clipped: boolean;
  /** For clipped text: it ends in an ellipsis or fades out, rather than a hard cut. */
  marked: boolean;
  /** For clipped text: a title, accessible name or marked disclosure carries the whole text. */
  reachable: boolean;
};

export type OnelineReport = {
  /** Non-paragraph text on more than one line. */
  wrapped: OnelineText[];
  /**
   * Text set to truncate whose box runs past the nearest ancestor that clips,
   * so it is cut or spills instead of showing an ellipsis: usually a flex
   * item missing `min-w-0`.
   */
  overflowing: OnelineText[];
  /** Non-paragraph text that is clipped to one line. */
  clipped: OnelineText[];
  /** Clipped text cut off hard, with no ellipsis and no fade. */
  hardCut: OnelineText[];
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

function collapse(text: string): string {
  return text.replace(/\s+/gu, " ").trim();
}

/** The nearest ancestor that lays out lines: not inline, not `display: contents`. */
function lineContainer(node: Node, root: Element): HTMLElement | null {
  for (let element = node.parentElement; element !== null; element = element.parentElement) {
    if (element === root.parentElement) return null;
    const display = getComputedStyle(element).display;
    if (display !== "inline" && display !== "contents") return element;
  }
  return null;
}

/** Not drawn. `aria-hidden` text is still on screen, so it is measured. */
function undrawn(element: HTMLElement): boolean {
  if (element.closest("[hidden], template, script, style") !== null) return true;
  const rect = element.getBoundingClientRect();
  // sr-only text is clipped to a 1px box; a reader never sees it wrap.
  if (rect.width <= 1 || rect.height <= 1) return true;
  const style = getComputedStyle(element);
  return style.visibility === "hidden" || Number(style.opacity) === 0;
}

function describeContainer(element: HTMLElement): string {
  const data = [...element.attributes]
    .filter((attribute) => attribute.name.startsWith("data-") && attribute.value.length < 40)
    .filter((attribute) => !attribute.name.startsWith("data-bb-"))
    .slice(0, 2)
    .map((attribute) => `[${attribute.name}${attribute.value ? `="${attribute.value}"` : ""}]`)
    .join("");
  const testId = element.closest("[data-testid]")?.getAttribute("data-testid");
  return `${element.tagName.toLowerCase()}${data}${testId ? ` in ${testId}` : ""}`;
}

/** Lines a set of text boxes spans: boxes that overlap vertically share a line. */
function countLines(rects: DOMRect[]): number {
  const bands: { top: number; bottom: number }[] = [];
  for (const rect of [...rects].sort((a, b) => a.top - b.top)) {
    const band = bands.find(
      (each) =>
        Math.min(each.bottom, rect.bottom) - Math.max(each.top, rect.top) >
        Math.min(each.bottom - each.top, rect.height) / 2,
    );
    if (band === undefined) {
      bands.push({ top: rect.top, bottom: rect.bottom });
      continue;
    }
    band.top = Math.min(band.top, rect.top);
    band.bottom = Math.max(band.bottom, rect.bottom);
  }
  return bands.length;
}

/** The drawn boxes of a container's own text nodes. */
function textRects(texts: Text[]): DOMRect[] {
  const rects: DOMRect[] = [];
  for (const text of texts) {
    const range = document.createRange();
    range.selectNodeContents(text);
    const drawn = [...range.getClientRects()].filter(
      (rect) => rect.width > 0.5 && rect.height > 0.5,
    );
    rects.push(...drawn);
  }
  return rects;
}

/** The text an element's own name, tooltip or labelling elements give. */
function namedText(element: HTMLElement): string {
  const own = ["title", "aria-label", "data-tooltip"].map(
    (name) => element.getAttribute(name) ?? "",
  );
  const ids = (
    element.getAttribute("aria-labelledby") ??
    element.getAttribute("aria-describedby") ??
    ""
  )
    .split(/\s+/u)
    .filter(Boolean);
  const labels = ids.map((id) => document.getElementById(id)?.textContent ?? "");
  return collapse([...own, ...labels].join(" "));
}

/** A control whose accessible name, with no `aria-label`, is its whole text. */
function namedByContent(element: HTMLElement): boolean {
  const control = "button, a[href], [role=tab], [role=option], [role=menuitem], [role=button]";
  return element.matches(control) && !element.hasAttribute("aria-label");
}

/** A tooltip, accessible name or marked disclosure carries the whole text, not just its start. */
function reachable(element: HTMLElement, text: string, root: Element): boolean {
  if (element.closest("[data-captain-disclosed]") !== null) return true;
  for (let at: HTMLElement | null = element; at !== null; at = at.parentElement) {
    if (namedText(at).includes(text)) return true;
    if (namedByContent(at) && collapse(at.textContent ?? "").includes(text)) return true;
    if (at === root) return false;
  }
  return false;
}

/** Clipped text that ends in an ellipsis or fades out under a mask, on it or a near ancestor. */
function marksCut(element: HTMLElement, root: Element): boolean {
  if (getComputedStyle(element).textOverflow === "ellipsis") return true;
  let at: HTMLElement | null = element;
  for (let depth = 0; at !== null && at !== root && depth < 4; depth += 1) {
    const style = getComputedStyle(at);
    const mask = style.maskImage || style.getPropertyValue("-webkit-mask-image");
    if (mask !== "" && mask !== "none") return true;
    at = at.parentElement;
  }
  return false;
}

/** The nearest ancestor that clips overflow, or null when none below `root` does. */
function clippingAncestor(element: HTMLElement, root: Element): HTMLElement | null {
  for (let at = element.parentElement; at !== null && at !== root; at = at.parentElement) {
    if (getComputedStyle(at).overflowX !== "visible") return at;
  }
  return null;
}

/** Text set to truncate that runs past the nearest ancestor that clips; a scroll region does not count. */
function overflowsClip(element: HTMLElement, root: Element): boolean {
  if (getComputedStyle(element).textOverflow !== "ellipsis") return false;
  const clip = clippingAncestor(element, root);
  // A scroll region, such as the queue's tab strip, shows the rest on scroll.
  if (clip !== null && /auto|scroll/u.test(getComputedStyle(clip).overflowX)) return false;
  const box = element.getBoundingClientRect();
  const outer = (clip ?? root).getBoundingClientRect();
  return box.right > outer.right + 1 || box.left < outer.left - 1;
}

/** Every non-paragraph text node under `root`, grouped by the element that lays out its lines. */
function lineGroups(root: Element): Map<HTMLElement, Text[]> {
  const groups = new Map<HTMLElement, Text[]>();
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
    const container = collapse(node.textContent ?? "") === "" ? null : lineContainer(node, root);
    const prose = container?.closest("[data-captain-prose], textarea, input, select, pre, code");
    if (container === null || container === undefined || prose != null) continue;
    groups.set(container, [...(groups.get(container) ?? []), node as Text]);
  }
  return groups;
}

/** One line container's text, measured. */
function measure(container: HTMLElement, texts: Text[], root: Element): OnelineText {
  const text = collapse(container.textContent ?? "");
  // Any overflow hides text, even one pixel.
  const clipped = container.scrollWidth > container.clientWidth;
  return {
    text: text.slice(0, 80),
    lines: countLines(textRects(texts)),
    where: describeContainer(container),
    clipped,
    marked: !clipped || marksCut(container, root),
    reachable: !clipped || reachable(container, text, root),
  };
}

export function onelineProbe(root: Element): OnelineReport {
  const report: OnelineReport = {
    wrapped: [],
    overflowing: [],
    clipped: [],
    hardCut: [],
    checked: 0,
  };
  for (const [container, texts] of lineGroups(root)) {
    if (undrawn(container)) continue;
    report.checked += 1;
    const entry = measure(container, texts, root);
    if (entry.lines > 1) report.wrapped.push(entry);
    else if (entry.clipped) report.clipped.push(entry);
    if (entry.clipped && !entry.marked) report.hardCut.push(entry);
    if (overflowsClip(container, root)) report.overflowing.push(entry);
  }
  return report;
}

/** The probe as a page expression over the element `rootExpression` evaluates to. */
export function onelineProbeScript(rootExpression: string): string {
  const functions = [
    collapse,
    lineContainer,
    undrawn,
    describeContainer,
    countLines,
    textRects,
    namedText,
    namedByContent,
    reachable,
    marksCut,
    clippingAncestor,
    overflowsClip,
    lineGroups,
    measure,
    onelineProbe,
  ];
  return `(() => {\n${functions.map(String).join("\n")}\nreturn onelineProbe(${rootExpression});\n})()`;
}
