#!/usr/bin/env bun
/**
 * Check a plugin's rendered phone layout for the defects a per-control review
 * misses: a control that spills out of the row holding it, a filled control
 * flush against a divider, a tap target under 44×44 CSS px, and a raw CSS
 * color name such as `blue` painted as pure #0000ff.
 *
 *   bun scripts/phone-shot.ts start <device> --session <id>
 *   bun scripts/phone-layout.ts --session <id> --plugin <plugin-id> [--json]
 *
 * Run it in a session phone-shot has put in phone mode (touch, coarse pointer,
 * a phone viewport), on each screen the change touches. It reads the plugin's
 * roots and its BB-rendered settings page, prints one line per issue, and
 * exits 1 when there is any. It also reports a title, label, control, tab or
 * badge whose text wraps to a second line ("wrap"), and text cut off at a box's
 * edge with neither an ellipsis nor a fade ("clip"): such text stays on one
 * line and ends in an ellipsis or fade. `--all-wraps` adds every other wrapped
 * text as "wrap?", for a reviewer to sort into prose and labels. Judgment calls stay with the reviewer: what the
 * screen repeats, what a row shows, and whether a fill reads as a selection.
 *
 * `wrap` and `clip` are heuristics, not a layout engine. Known blind spots,
 * left on purpose (check these by eye in the screenshot):
 * - An ellipsis that an outer clipping box hides. The walk stops at the first
 *   box that ends the text in "…", so a 440px ellipsizing heading inside a
 *   150px `overflow: hidden` wrapper reports nothing although the wrapper cuts
 *   off the "…" with the tail.
 * - Text that starts past a clipping box's edge counts as hidden, not cut, so
 *   a label pushed wholly out of an `overflow: hidden` row reports nothing.
 */

export type PhoneLayoutIssueKind =
  | "spill"
  | "flush"
  | "target"
  | "named-color"
  | "wrap"
  | "wrap?"
  | "clip";

export interface PhoneLayoutIssue {
  kind: PhoneLayoutIssueKind;
  /** The element, as a reviewer finds it: tag, accessible name or text, and data attributes. */
  element: string;
  detail: string;
}

// The functions below run in the page. phoneLayoutScript sends their source
// there, so each may reference only the others and browser globals.

/** Apple's minimum tap target, and the rounding a layout may differ by, in CSS px. */
function limits() {
  return { target: 44, slack: 1 };
}

function px(value: string): number {
  return Number.parseFloat(value) || 0;
}

function visible(element: Element): boolean {
  if (element.getClientRects().length === 0) return false;
  const style = getComputedStyle(element);
  // Radix keeps a clipped native select for form submission. It has a 1px
  // layout box even though the associated combobox is the only tap target.
  if (
    element.matches('select[aria-hidden="true"][tabindex="-1"]') &&
    style.clip === "rect(0px, 0px, 0px, 0px)"
  )
    return false;
  return style.visibility !== "hidden" && Number(style.opacity) > 0;
}

function describe(element: Element): string {
  const name =
    element.getAttribute("aria-label") ??
    element.getAttribute("placeholder") ??
    element.textContent?.trim().replace(/\s+/g, " ").slice(0, 40) ??
    "";
  const data = [...element.attributes]
    .filter((attribute) => attribute.name.startsWith("data-") && attribute.value.length < 40)
    .slice(0, 2)
    .map((attribute) => `[${attribute.name}="${attribute.value}"]`)
    .join("");
  return `${element.tagName.toLowerCase()}${data}${name ? ` "${name}"` : ""}`;
}

function opaque(color: string): boolean {
  return color !== "transparent" && !/rgba\(.*,\s*0\)$/.test(color);
}

function edge(style: CSSStyleDeclaration, side: "Top" | "Bottom"): boolean {
  return px(style[`border${side}Width`]) > 0 && style[`border${side}Style`] !== "none";
}

/** A box a reader sees: a fill, or an edge drawn in a visible color. */
function painted(style: CSSStyleDeclaration): boolean {
  return opaque(style.backgroundColor) || (edge(style, "Top") && opaque(style.borderTopColor));
}

/** Upper bound on a control's hit area, including the kit's compact ::after. */
function hitBox(element: Element, root: Element): { width: number; height: number } {
  const rect = element.getBoundingClientRect();
  const { target } = limits();
  if (rect.width >= target && rect.height >= target) return rect;
  const after = getComputedStyle(element, "::after");
  if (after.content === "none" || after.position !== "absolute" || after.pointerEvents === "none")
    return rect;
  // Insets start at the padding box. The border already counts in rect.
  const style = getComputedStyle(element);
  const grow = (inset: string, border: string) => Math.max(0, -px(inset) - px(border));
  let width =
    rect.width +
    grow(after.left, style.borderLeftWidth) +
    grow(after.right, style.borderRightWidth);
  let height =
    rect.height +
    grow(after.top, style.borderTopWidth) +
    grow(after.bottom, style.borderBottomWidth);
  // A scrollable tab strip can reveal a tab off the right edge, but it can
  // never expose more height than its scrollport. Check capacity, not position.
  for (let node: Element | null = element; node; node = node.parentElement) {
    const box = getComputedStyle(node);
    if (box.display !== "contents" && box.display !== "inline") {
      if (box.overflowX !== "visible")
        width = Math.min(width, Math.max(rect.width, node.clientWidth));
      if (box.overflowY !== "visible")
        height = Math.min(height, Math.max(rect.height, node.clientHeight));
    }
    if (node === root || box.position === "fixed") break;
  }
  return { width, height };
}

function targetIssue(control: Element, root: Element): PhoneLayoutIssue | null {
  const { target, slack } = limits();
  const hit = hitBox(control, root);
  const small = hit.width < target - slack || hit.height < target - slack;
  if (!small || getComputedStyle(control).pointerEvents === "none") return null;
  return {
    kind: "target",
    element: describe(control),
    detail: `tap target ${Math.round(hit.width)}×${Math.round(hit.height)} px, under ${target}×${target}`,
  };
}

/** The divider of `ancestor` that `rect` touches, if any. */
function flushSide(rect: DOMRect, ancestor: Element, box: CSSStyleDeclaration) {
  const { slack } = limits();
  const outer = ancestor.getBoundingClientRect();
  const below = outer.bottom - px(box.borderBottomWidth) - rect.bottom;
  if (edge(box, "Bottom") && below < slack) return "bottom";
  const above = rect.top - outer.top - px(box.borderTopWidth);
  if (edge(box, "Top") && above < slack) return "top";
  return null;
}

/**
 * What one ancestor says about the control's visible box `rect`: an issue, "stop"
 * looking further up, or "next".
 */
function ancestorIssue(
  control: Element,
  rect: DOMRect,
  ancestor: Element,
): PhoneLayoutIssue | "stop" | "next" {
  const box = getComputedStyle(ancestor);
  const boxless = box.display === "contents" || box.display === "inline";
  if (boxless || ancestor.getClientRects().length === 0) return "next";
  const outer = ancestor.getBoundingClientRect();
  const over = Math.max(outer.top - rect.top, rect.bottom - outer.bottom);
  if (over > limits().slack) {
    // A clipping ancestor cuts the box; clipTo carries the cut box further up.
    if (box.overflowY !== "visible") return box.position === "fixed" ? "stop" : "next";
    const detail = `${Math.round(over)} px outside ${describe(ancestor)}, which is ${Math.round(outer.height)} px tall`;
    return { kind: "spill", element: describe(control), detail };
  }
  const side = painted(getComputedStyle(control)) ? flushSide(rect, ancestor, box) : null;
  if (side) {
    const detail = `touches the ${side} divider of ${describe(ancestor)}`;
    return { kind: "flush", element: describe(control), detail };
  }
  // Check the fixed layer itself. Its portal wrapper does not contain the
  // layer's box in normal flow and can legitimately be zero pixels tall.
  return box.position === "sticky" || box.position === "fixed" ? "stop" : "next";
}

/** `rect` as a clipping ancestor shows it, or null when the ancestor hides all of it. */
function clipTo(rect: DOMRect, ancestor: Element): DOMRect | null {
  if (getComputedStyle(ancestor).overflowY === "visible") return rect;
  const outer = ancestor.getBoundingClientRect();
  const top = Math.max(rect.top, outer.top);
  const bottom = Math.min(rect.bottom, outer.bottom);
  return bottom > top ? new DOMRect(rect.left, top, rect.width, bottom - top) : null;
}

/** The first ancestor, up to `root`, that the control spills out of or sits flush against. */
function placementIssue(control: Element, root: Element): PhoneLayoutIssue | null {
  const { position } = getComputedStyle(control);
  if (position === "absolute" || position === "fixed") return null;
  let rect: DOMRect | null = control.getBoundingClientRect();
  for (let ancestor = control.parentElement; ancestor && rect; ancestor = ancestor.parentElement) {
    const found = ancestorIssue(control, rect, ancestor);
    if (found === "stop") return null;
    if (found !== "next") return found;
    if (ancestor === root) return null;
    rect = clipTo(rect, ancestor);
  }
  return null;
}

/** HTML's basic named colors, which no theme picks: what a raw "blue" renders as. */
function namedColor(value: string): string | undefined {
  const names: Record<string, string> = {
    "rgb(255, 0, 0)": "red",
    "rgb(0, 255, 0)": "lime",
    "rgb(0, 0, 255)": "blue",
    "rgb(255, 255, 0)": "yellow",
    "rgb(255, 0, 255)": "fuchsia",
    "rgb(0, 255, 255)": "aqua",
    "rgb(128, 0, 0)": "maroon",
    "rgb(0, 128, 0)": "green",
    "rgb(0, 0, 128)": "navy",
    "rgb(128, 128, 0)": "olive",
    "rgb(128, 0, 128)": "purple",
    "rgb(0, 128, 128)": "teal",
  };
  return names[value];
}

function colorIssues(element: Element): PhoneLayoutIssue[] {
  const style = getComputedStyle(element);
  const text = element.childElementCount === 0 && Boolean(element.textContent?.trim());
  const channels = [
    ["background", style.backgroundColor],
    ["text", text ? style.color : ""],
  ] as const;
  return channels.flatMap(([property, value]) => {
    const name = namedColor(value);
    if (!name) return [];
    const detail = `${property} is CSS "${name}" (${value}); use a theme token or palette color`;
    return [{ kind: "named-color" as const, element: describe(element), detail }];
  });
}

// BB also uses a paragraph for the label immediately above a setting's description.
function settingLabel(): string {
  return "[data-settings-anchor] [data-control-placement] > div:first-child > div > p";
}

/**
 * Text a reader scans rather than reads, which stays on one line: controls,
 * headings, tabs, labels, badges, and kit titles.
 */
function labelSelector(): string {
  return [
    "button",
    "a[href]",
    "summary",
    "label",
    "legend",
    "th",
    "h1",
    "h2",
    "h3",
    "h4",
    "h5",
    "h6",
    '[role="button"]',
    '[role="tab"]',
    '[role="menuitem"]',
    '[role="option"]',
    '[role="heading"]',
    '[data-slot="badge"]',
    '[data-slot$="-title"]',
    settingLabel(),
  ].join(",");
}

/** Prose, which may wrap even inside a control: body copy, messages, descriptions. */
function proseSelector(): string {
  return 'p, blockquote, dd, pre, textarea, [contenteditable], [data-slot$="-description"]';
}

/** The box whose lines `text` flows in: its nearest ancestor that is not inline. */
function lineBox(text: Text): Element | null {
  let element = text.parentElement;
  while (element && /^(inline|contents)$/.test(getComputedStyle(element).display)) {
    element = element.parentElement;
  }
  return element;
}

/** The tops of the lines of `text` a reader sees, after clipping by its ancestors up to `root`. */
function lineTops(text: Text, root: Element): number[] {
  const range = document.createRange();
  range.selectNodeContents(text);
  const clips: DOMRect[] = [];
  for (let node = text.parentElement; node; node = node.parentElement) {
    if (getComputedStyle(node).overflowY !== "visible") clips.push(node.getBoundingClientRect());
    if (node === root) break;
  }
  const tops: number[] = [];
  for (const rect of range.getClientRects()) {
    if (rect.width < 1 || rect.height < 1) continue;
    const middle = rect.top + rect.height / 2;
    if (clips.some((clip) => middle < clip.top || middle > clip.bottom)) continue;
    tops.push(rect.top + rect.height / 2);
  }
  return tops;
}

/** How many lines the line midpoints `middles` fall on. */
function lineCount(middles: readonly number[]): number {
  const lines: number[] = [];
  for (const middle of [...middles].sort((a, b) => a - b)) {
    const last = lines.at(-1);
    if (last === undefined || middle - last > 4) lines.push(middle);
  }
  return lines.length;
}

/** The label `parent`'s text belongs to, and whether that text is prose a label may wrap. */
function textRole(parent: Element, root: Element): { owner: Element | null; prose: boolean } {
  const label = parent.closest(labelSelector());
  const owner = label && root.contains(label) ? label : null;
  const proseElement = parent.closest(proseSelector());
  if (!proseElement) return { owner, prose: false };
  // A heading is a title even when it is editable, and a link inside prose is prose.
  const heading =
    owner?.matches(`h1, h2, h3, h4, h5, h6, [role=heading], ${settingLabel()}`) ?? false;
  const nested = !owner || owner.contains(proseElement) || proseElement.contains(owner);
  return { owner, prose: nested && !heading };
}

/** The visible text nodes under `root`, with the element each sits in. */
function textNodes(root: Element): { text: Text; parent: Element }[] {
  const found: { text: Text; parent: Element }[] = [];
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const text = node as Text;
    const parent = text.parentElement;
    if (parent && text.data.trim() && visible(parent)) found.push({ text, parent });
  }
  return found;
}

function quoted(text: string): string {
  return text.trim().replace(/\s+/g, " ").slice(0, 40);
}

/**
 * One issue per box whose text wraps; `all` also reports text outside any label.
 * Text nodes are grouped by the box they flow in, so a name split by `<wbr>` or
 * inline spans counts as one run of text.
 */
function wrapIssues(root: Element, all: boolean): PhoneLayoutIssue[] {
  type Run = { owner: Element | null; prose: boolean; quote: string; tops: number[] };
  const runs = new Map<Element, Run>();
  for (const { text, parent } of textNodes(root)) {
    const box = lineBox(text);
    const role = textRole(parent, root);
    const isLabel = role.owner !== null && !role.prose;
    if (!box || (!isLabel && !all)) continue;
    const run = runs.get(box) ?? { ...role, quote: "", tops: [] };
    run.quote += text.data;
    run.tops.push(...lineTops(text, root));
    runs.set(box, run);
  }
  const issues = new Map<Element, PhoneLayoutIssue>();
  for (const [box, { owner, prose, quote, tops }] of runs) {
    const lines = lineCount(tops);
    const element = owner ?? box;
    if (lines < 2 || issues.has(element)) continue;
    const kind = owner && !prose ? "wrap" : "wrap?";
    const detail = `"${quoted(quote)}" wraps to ${lines} lines; keep it on one line with an ellipsis or fade`;
    issues.set(element, { kind, element: describe(element), detail });
  }
  return [...issues.values()];
}

/** Whether `element` or an ancestor up to `root` ends its text in a fade: a mask, as bb's rows use. */
function fades(element: Element, root: Element): boolean {
  for (let node: Element | null = element; node; node = node.parentElement) {
    const style = getComputedStyle(node);
    if ((style.maskImage || style.webkitMaskImage || "none") !== "none") return true;
    if (node === root) return false;
  }
  return false;
}

/**
 * What one box does to text spanning `left` to `right`: cut it, end the walk
 * ("handled"), or "next". An ellipsis shows only on `holder`, the box whose
 * lines the text flows in; one on an outer box draws nothing.
 */
function clipVerdict(
  box: Element,
  holder: Element | null,
  left: number,
  right: number,
): "cut" | "handled" | "next" {
  const style = getComputedStyle(box);
  const { slack } = limits();
  if (style.overflowX === "hidden" || style.overflowX === "clip") {
    const outer = box.getBoundingClientRect();
    // A screen-reader-only box is 1px wide on purpose.
    if (outer.width <= 2 || outer.height <= 2) return "handled";
    const edge = outer.right - px(style.paddingRight);
    const ellipsis = style.textOverflow === "ellipsis";
    if (right <= edge + slack) return "next";
    // Text that starts past the edge is hidden whole, not cut. Past a box that
    // ends in "…" (a size after a long name), the ellipsis already shows the cut.
    if (left >= edge) return ellipsis ? "handled" : "next";
    return box === holder && ellipsis ? "handled" : "cut";
  }
  // Text running out of a card or row it is drawn in reads as cut off too.
  const runsOut = right > box.getBoundingClientRect().right + slack;
  if (style.overflowX === "visible" && painted(style) && runsOut) return "cut";
  // A scroll region shows the rest by scrolling.
  return style.overflowX === "visible" ? "next" : "handled";
}

/**
 * The nearest box up to `root` that cuts `text` off: one that hides its overflow
 * with no ellipsis, or a painted card the text runs out of. A box that fits the
 * text does not end the walk, since an ancestor may still cut it.
 */
function cuttingBox(text: Text, parent: Element, root: Element): Element | null {
  const range = document.createRange();
  range.selectNodeContents(text);
  const rects = [...range.getClientRects()];
  if (rects.length === 0) return null;
  const left = Math.min(...rects.map((rect) => rect.left));
  const right = Math.max(...rects.map((rect) => rect.right));
  const holder = lineBox(text);
  for (let box: Element | null = parent; box; box = box.parentElement) {
    const verdict = clipVerdict(box, holder, left, right);
    if (verdict === "cut") return box;
    if (verdict === "handled" || box === root) return null;
  }
  return null;
}

/**
 * Whether a reader is editing `parent`'s text, or it is prose: the caret scrolls
 * a focused editor, and prose wraps. An editable title at rest still counts.
 */
function clipExempt(parent: Element): boolean {
  if (parent.closest('p, blockquote, dd, pre, textarea, [data-slot$="-description"]')) return true;
  const editor = parent.closest(
    '[contenteditable]:not([contenteditable="false"]), [role="textbox"]',
  );
  const active = document.activeElement;
  if (!editor || !active) return false;
  // Focus sits on the editing host, which may be an outer editable element.
  const host = active instanceof HTMLElement && active.isContentEditable;
  return editor.contains(active) || (host && active.contains(editor));
}

/**
 * Text cut off at the inline end of a box that hides overflow, with no ellipsis
 * or fade to show the cut. Scroll regions are left alone.
 */
function clipIssues(root: Element): PhoneLayoutIssue[] {
  const issues = new Map<Element, PhoneLayoutIssue>();
  for (const { text, parent } of textNodes(root)) {
    if (clipExempt(parent)) continue;
    const box = cuttingBox(text, parent, root);
    if (!box || issues.has(box) || fades(parent, root)) continue;
    const detail = `"${quoted(text.data)}" is cut off with no ellipsis or fade; truncate it`;
    issues.set(box, { kind: "clip", element: describe(box), detail });
  }
  return [...issues.values()];
}

function phoneLayoutIssues(rootSelector: string, allWraps = false): PhoneLayoutIssue[] {
  const roles = ["button", "tab", "checkbox", "radio", "switch", "menuitem", "combobox"];
  const controls = [
    "button",
    "a[href]",
    "input:not([type=hidden])",
    "select",
    "textarea",
    "summary",
    ...roles.map((role) => `[role="${role}"]`),
  ].join(",");
  const issues: PhoneLayoutIssue[] = [];
  for (const root of document.querySelectorAll(rootSelector)) {
    for (const control of [...root.querySelectorAll(controls)].filter(visible)) {
      // An inert preview has visible text but neither pointer nor keyboard actions.
      if (control.closest("[inert]")) continue;
      for (const issue of [targetIssue(control, root), placementIssue(control, root)]) {
        if (issue) issues.push(issue);
      }
    }
    for (const element of [...root.querySelectorAll("*")].filter(visible)) {
      issues.push(...colorIssues(element));
    }
    issues.push(...wrapIssues(root, allWraps), ...clipIssues(root));
  }
  return issues;
}

const PAGE_FUNCTIONS = [
  limits,
  px,
  visible,
  describe,
  opaque,
  edge,
  painted,
  hitBox,
  targetIssue,
  flushSide,
  ancestorIssue,
  clipTo,
  placementIssue,
  namedColor,
  colorIssues,
  settingLabel,
  labelSelector,
  proseSelector,
  lineBox,
  lineTops,
  lineCount,
  textRole,
  textNodes,
  quoted,
  wrapIssues,
  fades,
  clipVerdict,
  cuttingBox,
  clipExempt,
  clipIssues,
  phoneLayoutIssues,
];

/** A page expression that evaluates to the issues under `rootSelector`, as a JSON string. */
export function phoneLayoutScript(rootSelector: string, allWraps = false): string {
  const source = PAGE_FUNCTIONS.map(String).join("\n");
  const args = `${JSON.stringify(rootSelector)}, ${allWraps}`;
  return `(() => {\n${source}\nreturn JSON.stringify(phoneLayoutIssues(${args}));\n})()`;
}

/** BB owns both the header and the settings form, even for a plugin with no app. */
export function pluginLayoutRoots(plugin: string): string {
  return `[data-bb-plugin="${plugin}"], [data-page-scroll-viewport]:has(a[href^="/settings/plugins/${plugin}?"] + header)`;
}

/** Plugin roots nest, so one element can be reached from two of them. */
export function uniqueIssues(issues: readonly PhoneLayoutIssue[]): PhoneLayoutIssue[] {
  const keys = new Set<string>();
  return issues.filter((issue) => {
    const key = JSON.stringify([issue.kind, issue.element, issue.detail]);
    if (keys.has(key)) return false;
    keys.add(key);
    return true;
  });
}

export interface PhoneLayoutArgs {
  session: string;
  plugin: string;
  json: boolean;
  allWraps: boolean;
}

export function parsePhoneLayoutArgs(argv: readonly string[]): PhoneLayoutArgs {
  const value = (flag: string) => {
    const index = argv.indexOf(flag);
    const next = index === -1 ? undefined : argv[index + 1];
    return next?.startsWith("--") ? undefined : next;
  };
  const session = value("--session");
  const plugin = value("--plugin");
  if (!session || !plugin) {
    throw new Error(
      "Usage: bun scripts/phone-layout.ts --session <id> --plugin <plugin-id> [--json] [--all-wraps]",
    );
  }
  return {
    session,
    plugin,
    json: argv.includes("--json"),
    allWraps: argv.includes("--all-wraps"),
  };
}

function evaluate(args: PhoneLayoutArgs): PhoneLayoutIssue[] {
  const { session, plugin } = args;
  const script = phoneLayoutScript(pluginLayoutRoots(plugin), args.allWraps);
  const result = Bun.spawnSync(["agent-browser", "--session", session, "eval", script], {
    stderr: "pipe",
  });
  if (result.exitCode !== 0) throw new Error(result.stderr.toString().trim());
  // agent-browser prints the returned string as one JSON string literal, after a
  // Chrome-version warning on some runs.
  const output = result.stdout.toString().trim();
  const line = output.split("\n").findLast((text) => text.startsWith('"'));
  if (!line) throw new Error(`agent-browser returned no result: ${output}`);
  return uniqueIssues(JSON.parse(JSON.parse(line) as string) as PhoneLayoutIssue[]);
}

if (import.meta.main) {
  const args = parsePhoneLayoutArgs(process.argv.slice(2));
  const issues = evaluate(args);
  if (args.json) console.log(JSON.stringify(issues, null, 2));
  else if (issues.length === 0) console.log(`phone layout: no issues in ${args.plugin}`);
  else {
    for (const issue of issues) {
      console.log(`${issue.kind.padEnd(11)} ${issue.element}: ${issue.detail}`);
    }
  }
  process.exit(issues.some((issue) => issue.kind !== "wrap?") ? 1 : 0);
}
