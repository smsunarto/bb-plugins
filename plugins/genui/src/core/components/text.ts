// Markdown pieces the groups' serializers (components/<group>/markdown.ts) share.
// A component reads as its group's formatter writes it, or as its catalog params say.
import { componentSpec, type ComponentName } from "../catalog";
import {
  isAction,
  isBinding,
  isNode,
  isPlainObject,
  listOf as list,
  parseUrl as webUrl,
} from "../kit/fields";
import {
  sameCaption,
  sourceCaption,
  sourceFileLabel,
  type SourceCaption,
} from "../language/source";
import type { ComponentNode, UiNode, Value } from "../language/types";
import { keyValuePairs } from "./content/content-model";
import type { Parsed, ProjectRequest, ProjectResult } from "./project/project";

export const TONE_DOTS: Record<string, string> = {
  good: "🟢",
  warn: "🟠",
  bad: "🔴",
  info: "🔵",
  neutral: "⚪",
};

/** What a rendering looks up: each component's formatter, and the answers fetched for it. */
export interface MarkdownContext {
  readonly formatters: Formatters;
  readonly images: ReadonlyMap<string, SearchedImage | null>;
  readonly photos: ReadonlyMap<string, SearchedImage | null>;
  readonly projectAnswers: ReadonlyMap<string, ProjectResult>;
}

/** For text that holds no component. */
const EMPTY_CTX: MarkdownContext = {
  formatters: {},
  images: new Map(),
  photos: new Map(),
  projectAnswers: new Map(),
};

export function children(value: Value | undefined): UiNode[] {
  return list(value).filter(isNode);
}

/** A list item's fields by key; a non-object item stands for its `key` field (e.g. a bare string is a title). */
export function fields(item: Value, key: string): { readonly [key: string]: Value } {
  // Narrowing keeps structurally compatible Action shapes; widen to read by key.
  return isPlainObject(item) ? item : { [key]: item };
}

/** A table lookup that ignores inherited keys, for free-form model text such as an item's `tone`. */
export function lookup(table: Record<string, string>, key: string): string {
  return Object.hasOwn(table, key) ? table[key] : "";
}

export function paragraphs(parts: readonly string[]): string {
  return parts.filter((part) => part !== "").join("\n\n");
}

/** Lines under an optional `label:` line; just `label: —` when there are none. */
export function labelledLines(label: string, lines: readonly string[]): string {
  if (lines.length === 0) return labelled(label, "—");
  return [...(label === "" ? [] : [`${label}:`]), ...lines].join("\n");
}

/**
 * One block per node. Consecutive Buttons share one `Options:` line; in a Row, so do consecutive Metrics.
 * A toned Icon is a dot prefixed to the next one-line block, or a block of its own when nothing follows.
 */
export function blocks(nodes: readonly UiNode[], row: boolean, ctx: MarkdownContext): string[] {
  const out: string[] = [];
  let previous: UiNode["type"] | undefined;
  let icon = "";
  /** The run of Metrics the last line of a Row holds, rewritten as it grows so a shared source is named once. */
  let metrics: { readonly nodes: UiNode[]; readonly at: number; readonly prefix: string } | null =
    null;
  for (const node of nodes) {
    if (node.type === "Icon") {
      if (icon !== "") out.push(icon);
      icon = block(node, ctx);
    } else if (row && node.type === "Metric" && previous === "Metric" && metrics !== null) {
      metrics.nodes.push(node);
      out[metrics.at] = metrics.prefix + metricRun(metrics.nodes, ctx);
    } else if (node.type === previous && node.type === "Button") {
      out[out.length - 1] += ` · ${buttonLabel(node, ctx)}`;
    } else {
      const text = block(node, ctx);
      const prefixed = icon !== "" && text !== "" && !text.includes("\n") && !/^[|>#-]/.test(text);
      if (prefixed) {
        out.push(`${icon} ${text}`);
      } else {
        if (icon !== "") out.push(icon);
        out.push(text);
      }
      if (row && node.type === "Metric")
        metrics = { nodes: [node], at: out.length - 1, prefix: prefixed ? `${icon} ` : "" };
      icon = "";
    }
    previous = node.type;
  }
  if (icon !== "") out.push(icon);
  return out;
}

/** `Source: …` for a caption: the text as written, a URL as a link, loaded files by name. */
function sourceText(caption: SourceCaption): string {
  if (caption.kind === "text") return `Source: ${caption.text}`;
  if (caption.kind === "url") return `Source: ${link(caption.label, caption.url)}`;
  return `Source: ${caption.paths.map((path) => `\`${sourceFileLabel(path).replace(/`/g, "'")}\``).join(", ")}`;
}

/** Metrics side by side, `Label **value** — Source: …`; the source once at the end when they all share it. */
function metricRun(nodes: readonly UiNode[], ctx: MarkdownContext): string {
  const captions = nodes.map((node) => sourceCaption(node.props));
  const after = (text: string, caption: SourceCaption | null) =>
    caption === null ? text : `${text} — ${sourceText(caption)}`;
  if (captions.every((caption) => sameCaption(caption, captions[0])))
    return after(nodes.map((node) => blockBody(node, ctx)).join(" · "), captions[0]);
  return nodes.map((node, index) => after(blockBody(node, ctx), captions[index])).join(" · ");
}

/** A value as text on one logical line: components in block form, lists comma-separated. */
export function inline(value: Value | undefined, ctx: MarkdownContext = EMPTY_CTX): string {
  if (value === undefined || value === null) return "";
  if (typeof value !== "object") return String(value);
  if (Array.isArray(value)) return value.map((item) => inline(item, ctx)).join(", ");
  // A component inside a table cell or a value has no source line of its own; the table's says it.
  if (isNode(value))
    return value.type === "Button" ? buttonLabel(value, ctx) : blockBody(value, ctx);
  if (isBinding(value)) return inline(value.value, ctx);
  if (isAction(value)) return "";
  return Object.entries(value)
    .map(([key, item]) => `${key}: ${inline(item, ctx)}`)
    .join(", ");
}

/** A Button as an option: its label, `⚠ `-marked when destructive; icons have no text form. */
export function buttonLabel(node: ComponentNode<"Button">, ctx: MarkdownContext): string {
  return `${node.props.variant === "destructive" ? "⚠ " : ""}${inline(node.props.label, ctx)}`;
}

/** A GFM table cell: one line, `|` escaped. */
function cell(value: Value, ctx: MarkdownContext = EMPTY_CTX): string {
  return inline(value, ctx)
    .replace(/\s*\r?\n\s*/g, " ")
    .replace(/\|/g, "\\|");
}

export function table(
  columns: readonly Value[],
  rows: readonly Value[],
  ctx: MarkdownContext = EMPTY_CTX,
): string {
  const header = columns.map((col) => cell(col, ctx));
  const body = rows.map((row) => (Array.isArray(row) ? row : [row]).map((item) => cell(item, ctx)));
  const width = body.reduce((widest, cells) => Math.max(widest, cells.length), header.length);
  if (width === 0) return "";
  const line = (cells: readonly string[]) =>
    `| ${Array.from({ length: width }, (_, i) => cells[i] ?? "").join(" | ")} |`;
  return [line(header), line(Array(width).fill("---")), ...body.map(line)].join("\n");
}

/** A fenced block whose fence is longer than any backtick run inside. */
export function fence(code: string, language: string): string {
  const longest = (code.match(/`+/g) ?? []).reduce((max, run) => Math.max(max, run.length), 2);
  const ticks = "`".repeat(longest + 1);
  return `${ticks}${language}\n${code.replace(/\n$/, "")}\n${ticks}`;
}

/** An input's label (its bound state's name when unlabeled) and current value. */
export function field(
  node: UiNode,
  ctx: MarkdownContext,
): { readonly label: string; readonly value: Value } {
  const props: Readonly<Record<string, Value>> = node.props;
  const binding = props.value;
  const name = isBinding(binding) ? binding.name : "";
  const label = inline(props.label, ctx) || name.charAt(0).toUpperCase() + name.slice(1);
  return { label, value: isBinding(binding) ? binding.value : null };
}

export function labelled(label: string, text: string): string {
  return label === "" ? text : `${label}: ${text}`;
}

/** KeyValue pairs from an object, or from `[label, value]` / `{label, value}` list items. */
export function pairs(value: Value | undefined): [Value, Value][] {
  if (value !== undefined && isPlainObject(value)) return Object.entries(value);
  return (keyValuePairs(value) ?? []).filter((_, index) => {
    // Drop half-written streaming `[label]` 1-element arrays in static markdown.
    if (Array.isArray(value)) {
      const raw = value[index];
      if (Array.isArray(raw) && raw.length < 2) return false;
    }
    return true;
  }) as [Value, Value][];
}

/** A part's whole-percent share of `sum`; a sliver reads `<1%`, never 0%. Empty without a total. */
export function wholeShare(part: number, sum: number): string {
  if (!(sum > 0)) return "";
  const share = part / sum;
  return share > 0 && share < 0.005 ? "<1%" : `${Math.round(share * 100)}%`;
}

/** A node's markdown; a Table, Chart or Metric says where its numbers come from. */
export function block(node: UiNode, ctx: MarkdownContext): string {
  if (node.type === "Metric") return metricRun([node], ctx);
  if (node.type !== "Table" && node.type !== "Chart") return blockBody(node, ctx);
  const caption = sourceCaption(node.props);
  return paragraphs([blockBody(node, ctx), caption === null ? "" : sourceText(caption)]);
}

export type Props = Readonly<Record<string, Value>>;

/** A component's markdown. */
type BlockFormatter = (node: UiNode, props: Props, ctx: MarkdownContext) => string;

export type Formatters = Partial<Record<UiNode["type"], BlockFormatter>>;

/** What a component shows besides its own text: fetched before the text is written, or checked by check_ui. */
export interface Shows {
  /** Pictures it names: paths and links. */
  images?(props: Props): readonly (Value | undefined)[];
  /** Recordings it plays, by path. */
  videos?(props: Props): readonly string[];
  /** Commons searches whose photo it shows. */
  searches?(props: Props): readonly string[];
  /** Wikipedia articles whose photo it shows. */
  photos?(props: Props): readonly string[];
  /** The BB read it needs, or why its props can't be read. */
  request?(props: Props): Parsed<ProjectRequest>;
  /** Why its props can't be read. */
  problem?(props: Props): string | null;
}

/**
 * A group's components as text. One without a formatter reads as its catalog
 * params say: standard containers, bound scalar inputs, `Divider` and `Text`.
 */
export interface GroupText {
  readonly markdown: Formatters;
  readonly shows?: { readonly [Name in ComponentName]?: Shows };
}

/** Generic catalog-driven fallback covering standard containers, bound scalar inputs, Divider, and Text. */
function genericBlock(
  node: UiNode,
  props: Readonly<Record<string, Value>>,
  ctx: MarkdownContext,
): string {
  const spec = componentSpec(node.type);
  if (spec === undefined) return "";
  if (spec.params.length === 0) return "---";
  if (spec.params.some((param) => param.kind === "nodes")) {
    return paragraphs(blocks(children(props.children), false, ctx));
  }
  if (spec.params.some((param) => param.kind === "binding")) {
    const { label, value } = field(node, ctx);
    return labelled(label, inline(value, ctx) || "—");
  }
  if (spec.params.some((param) => param.name === "text")) return inline(props.text, ctx);
  return "";
}

function blockBody(node: UiNode, ctx: MarkdownContext): string {
  const props: Readonly<Record<string, Value>> = node.props;
  const formatter = ctx.formatters[node.type];
  return formatter !== undefined ? formatter(node, props, ctx) : genericBlock(node, props, ctx);
}

/** `[label](url)` with the label's brackets escaped and the URL safe inside the parentheses. */
export function link(label: string, url: URL): string {
  return `[${label.replace(/[[\]\\]/g, "\\$&")}](${url.href.replace(/[()]/g, (c) => (c === "(" ? "%28" : "%29"))})`;
}

/** An https image as markdown (text clients can fetch it); null for files and anything else. */
export function remoteImage(src: string, alt: string): string | null {
  const url = webUrl(src, ["https:"]);
  return url === null ? null : `!${link(alt, url)}`;
}

/** A photo an image search found, with its credit (web/commons.ts `FoundImage`). */
export interface SearchedImage {
  readonly url: string;
  readonly creator: string;
  readonly license: string;
  readonly sourceUrl: string;
}

/** Rows a markdown list or table shows before saying how many more there are. */
export const MARKDOWN_ROWS = 50;

/** "_… and 3 more files_" when rows were left out; `noun` is singular. */
export function moreLine(shown: number, total: number, noun: string): string {
  const more = total - shown;
  return more > 0 ? `_… and ${more} more ${noun}${more === 1 ? "" : "s"}_` : "";
}

/** Markdown emphasis characters escaped outside `code spans`, so tool messages read as written. */
export function escapeProse(text: string): string {
  return text
    .split(/(`[^`\n]*`)/)
    .map((part, index) => (index % 2 === 1 ? part : part.replace(/[*_[\]\\<>]/g, "\\$&")))
    .join("");
}

/** Plain text with the characters markdown would read as emphasis, code or links escaped. */
export function plainMarkdown(text: string): string {
  return text.replace(/[*_`[\]\\<>]/g, "\\$&");
}
