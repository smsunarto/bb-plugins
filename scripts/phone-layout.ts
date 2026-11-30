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
 * a phone viewport), on each screen the change touches. It reads only the
 * plugin's own DOM (`[data-bb-plugin="<id>"]`), prints one line per issue, and
 * exits 1 when there is any. Judgment calls stay with the reviewer: what the
 * screen repeats, what a row shows, and whether a fill reads as a selection.
 */

export type PhoneLayoutIssueKind = "spill" | "flush" | "target" | "named-color";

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

/** The control's box, grown by a pseudo-element hit area such as the kit's coarse-pointer buttons draw. */
function hitBox(element: Element): { width: number; height: number } {
  const rect = element.getBoundingClientRect();
  const after = getComputedStyle(element, "::after");
  if (after.content === "none" || after.position !== "absolute") return rect;
  const grow = (side: string) => Math.max(0, -px(side));
  return {
    width: rect.width + grow(after.left) + grow(after.right),
    height: rect.height + grow(after.top) + grow(after.bottom),
  };
}

function targetIssue(control: Element): PhoneLayoutIssue | null {
  const { target, slack } = limits();
  const hit = hitBox(control);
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
    if (box.overflowY !== "visible") return "next";
    const detail = `${Math.round(over)} px outside ${describe(ancestor)}, which is ${Math.round(outer.height)} px tall`;
    return { kind: "spill", element: describe(control), detail };
  }
  const side = painted(getComputedStyle(control)) ? flushSide(rect, ancestor, box) : null;
  if (side) {
    const detail = `touches the ${side} divider of ${describe(ancestor)}`;
    return { kind: "flush", element: describe(control), detail };
  }
  return box.position === "sticky" ? "stop" : "next";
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

function phoneLayoutIssues(rootSelector: string): PhoneLayoutIssue[] {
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
      for (const issue of [targetIssue(control), placementIssue(control, root)]) {
        if (issue) issues.push(issue);
      }
    }
    for (const element of [...root.querySelectorAll("*")].filter(visible)) {
      issues.push(...colorIssues(element));
    }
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
  phoneLayoutIssues,
];

/** A page expression that evaluates to the issues under `rootSelector`, as a JSON string. */
export function phoneLayoutScript(rootSelector: string): string {
  const source = PAGE_FUNCTIONS.map(String).join("\n");
  return `(() => {\n${source}\nreturn JSON.stringify(phoneLayoutIssues(${JSON.stringify(rootSelector)}));\n})()`;
}

/** Plugin roots nest, so one element can be reached from two of them. */
export function uniqueIssues(issues: readonly PhoneLayoutIssue[]): PhoneLayoutIssue[] {
  const keys = new Set<string>();
  return issues.filter((issue) => {
    const key = `${issue.kind} ${issue.element} ${issue.detail}`;
    if (keys.has(key)) return false;
    keys.add(key);
    return true;
  });
}

export interface PhoneLayoutArgs {
  session: string;
  plugin: string;
  json: boolean;
}

export function parsePhoneLayoutArgs(argv: readonly string[]): PhoneLayoutArgs {
  const value = (flag: string) => {
    const index = argv.indexOf(flag);
    return index === -1 ? undefined : argv[index + 1];
  };
  const session = value("--session");
  const plugin = value("--plugin");
  if (!session || !plugin) {
    throw new Error(
      "Usage: bun scripts/phone-layout.ts --session <id> --plugin <plugin-id> [--json]",
    );
  }
  return { session, plugin, json: argv.includes("--json") };
}

function evaluate(session: string, plugin: string): PhoneLayoutIssue[] {
  const script = phoneLayoutScript(`[data-bb-plugin="${plugin}"]`);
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
  const issues = evaluate(args.session, args.plugin);
  if (args.json) console.log(JSON.stringify(issues, null, 2));
  else if (issues.length === 0) console.log(`phone layout: no issues in ${args.plugin}`);
  else {
    for (const issue of issues) {
      console.log(`${issue.kind.padEnd(11)} ${issue.element}: ${issue.detail}`);
    }
  }
  process.exit(issues.length === 0 ? 0 : 1);
}
