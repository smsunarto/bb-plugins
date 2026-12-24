/**
 * The one-line rule for Captain's UI text (BBP-286), as a page script: every
 * title, header, label, row name, status, button label and chip stays on one
 * line and truncates; only paragraph text wraps. Paragraphs are opted out by
 * marking their container `data-captain-prose`.
 *
 *   await page.evaluate(onelineProbeScript("document.body"))
 *
 * The function below runs in the page. `onelineProbeScript` sends its source
 * there, so it may reference only local helpers and browser globals.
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
   * Text that runs past the nearest ancestor that clips, so it is cut or
   * spills instead of showing an ellipsis: usually a flex item missing
   * `min-w-0`.
   */
  overflowing: OnelineText[];
  /** Non-paragraph text that is clipped to one line. */
  clipped: OnelineText[];
  /** Clipped text cut off hard, with no ellipsis and no fade. */
  hardCut: OnelineText[];
  /** Every line container checked. */
  checked: number;
};

function onelineProbe(root: Element): OnelineReport {
  function collapse(text: string): string {
    return text.replace(/\s+/gu, " ").trim();
  }
  /** The nearest ancestor that lays out lines: not inline, not `display: contents`. */
  function lineContainer(node: Node): HTMLElement | null {
    for (
      let el = node.parentElement;
      el !== null && el !== root.parentElement;
      el = el.parentElement
    ) {
      const display = getComputedStyle(el).display;
      if (display !== "inline" && display !== "contents") return el;
    }
    return null;
  }
  /** Not drawn. `aria-hidden` text is still on screen, so it is measured. */
  function undrawn(el: HTMLElement): boolean {
    if (el.closest("[hidden], template, script, style") !== null) return true;
    const rect = el.getBoundingClientRect();
    // sr-only text is clipped to a 1px box; a reader never sees it wrap.
    if (rect.width <= 1 || rect.height <= 1) return true;
    const style = getComputedStyle(el);
    return style.visibility === "hidden" || Number(style.opacity) === 0;
  }
  function describe(el: HTMLElement): string {
    const data = [...el.attributes]
      .filter(
        (a) => a.name.startsWith("data-") && !a.name.startsWith("data-bb-") && a.value.length < 40,
      )
      .slice(0, 2)
      .map((a) => `[${a.name}${a.value ? `="${a.value}"` : ""}]`)
      .join("");
    const testId = el.closest("[data-testid]")?.getAttribute("data-testid");
    return `${el.tagName.toLowerCase()}${data}${testId ? ` in ${testId}` : ""}`;
  }
  /** The boxes a set of texts draws. */
  function textBoxes(texts: Text[]): DOMRect[] {
    return texts.flatMap((t) => {
      const r = document.createRange();
      r.selectNodeContents(t);
      return [...r.getClientRects()].filter((b) => b.width > 0.5 && b.height > 0.5);
    });
  }
  function spills(el: HTMLElement, texts: Text[]): boolean {
    const box = el.getBoundingClientRect();
    return textBoxes(texts).some((b) => b.right > box.right + 0.5 || b.left < box.left - 0.5);
  }
  /** Lines a set of text boxes spans: boxes that overlap vertically share a line. */
  function countLines(texts: Text[]): number {
    const rects = textBoxes(texts);
    const bands: { top: number; bottom: number }[] = [];
    for (const rect of rects.sort((a, b) => a.top - b.top)) {
      const band = bands.find(
        (b) =>
          Math.min(b.bottom, rect.bottom) - Math.max(b.top, rect.top) >
          Math.min(b.bottom - b.top, rect.height) / 2,
      );
      if (band === undefined) bands.push({ top: rect.top, bottom: rect.bottom });
      else {
        band.top = Math.min(band.top, rect.top);
        band.bottom = Math.max(band.bottom, rect.bottom);
      }
    }
    return bands.length;
  }
  /** A tooltip, accessible name or marked disclosure carries the whole text, not just its start. */
  function reachable(el: HTMLElement, text: string): boolean {
    if (el.closest("[data-captain-disclosed]") !== null) return true;
    const controls = "button, a[href], [role=tab], [role=option], [role=menuitem], [role=button]";
    for (let at: HTMLElement | null = el; at !== null; at = at.parentElement) {
      const own = ["title", "aria-label", "data-tooltip"].map((n) => at.getAttribute(n) ?? "");
      const ids = (at.getAttribute("aria-labelledby") ?? at.getAttribute("aria-describedby") ?? "")
        .split(/\s+/u)
        .filter(Boolean);
      const named = collapse(
        [...own, ...ids.map((id) => document.getElementById(id)?.textContent ?? "")].join(" "),
      );
      // A line of several facts, `one · two`, may name each in its own words.
      if (text.split(" · ").every((part) => named.includes(part))) return true;
      if (
        at.matches(controls) &&
        !at.hasAttribute("aria-label") &&
        collapse(at.textContent ?? "").includes(text)
      ) {
        return true;
      }
      if (at === root) return false;
    }
    return false;
  }
  /** Clipped text that ends in an ellipsis or fades out under a mask, on it or a near ancestor. */
  function marksCut(el: HTMLElement): boolean {
    // A flex or grid box cuts its text without the ellipsis it asks for.
    const { display, textOverflow } = getComputedStyle(el);
    if (textOverflow === "ellipsis" && !/flex|grid/u.test(display)) return true;
    for (
      let at: HTMLElement | null = el, depth = 0;
      at !== null && at !== root && depth < 4;
      depth += 1, at = at.parentElement
    ) {
      const style = getComputedStyle(at);
      const mask = style.maskImage || style.getPropertyValue("-webkit-mask-image");
      if (mask !== "" && mask !== "none") return true;
    }
    return false;
  }
  /** Text that runs past the nearest ancestor that clips; a scroll region does not count. */
  function overflowsClip(el: HTMLElement, texts: Text[]): boolean {
    let clip: HTMLElement | null = null;
    for (let at = el.parentElement; at !== null && at !== root; at = at.parentElement) {
      if (getComputedStyle(at).overflowX !== "visible") {
        clip = at;
        break;
      }
    }
    // A scroll region, such as the queue's tab strip, shows the rest on scroll.
    if (clip !== null && /auto|scroll/u.test(getComputedStyle(clip).overflowX)) return false;
    const outer = (clip ?? root).getBoundingClientRect();
    const past = (box: DOMRect) => box.right > outer.right + 1 || box.left < outer.left - 1;
    // Text set to truncate shows no ellipsis inside a box that runs past. Any other text is cut
    // where the ancestor ends, unless that one draws the ellipsis.
    return getComputedStyle(el).textOverflow === "ellipsis"
      ? past(el.getBoundingClientRect())
      : clip !== null && clip !== el && !marksCut(clip) && textBoxes(texts).some(past);
  }

  /** Every non-paragraph text node under `root`, grouped by the element that lays out its lines. */
  const groups = new Map<HTMLElement, Text[]>();
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
    const container = collapse(node.textContent ?? "") === "" ? null : lineContainer(node);
    if (
      container === null ||
      container.closest("[data-captain-prose], textarea, input, select, pre, code") !== null
    ) {
      continue;
    }
    groups.set(container, [...(groups.get(container) ?? []), node as Text]);
  }
  const report: OnelineReport = {
    wrapped: [],
    overflowing: [],
    clipped: [],
    hardCut: [],
    checked: 0,
  };
  for (const [container, texts] of groups) {
    if (undrawn(container)) continue;
    report.checked += 1;
    const text = collapse(container.textContent ?? "");
    // Any overflow hides text, even one pixel. A box that clips nothing is measured by its words:
    // the kit's wider touch area, drawn past a small button, is no overflow of them.
    const clipped =
      getComputedStyle(container).overflowX === "visible"
        ? spills(container, texts)
        : container.scrollWidth > container.clientWidth;
    const entry: OnelineText = {
      text: text.slice(0, 80),
      lines: countLines(texts),
      where: describe(container),
      clipped,
      marked: !clipped || marksCut(container),
      reachable: !clipped || reachable(container, text),
    };
    if (entry.lines > 1) report.wrapped.push(entry);
    else if (entry.clipped) report.clipped.push(entry);
    if (entry.clipped && !entry.marked) report.hardCut.push(entry);
    if (overflowsClip(container, texts)) report.overflowing.push(entry);
  }
  return report;
}

/** The probe as a page expression over the element `rootExpression` evaluates to. */
export function onelineProbeScript(rootExpression: string): string {
  return `(${onelineProbe})(${rootExpression})`;
}
