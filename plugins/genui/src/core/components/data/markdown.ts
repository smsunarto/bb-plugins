import {
  isFiniteNumber as finite,
  isNode,
  isPlainObject,
  listOf as list,
  stepStatus,
} from "../../kit/fields";
import type { ComponentNode, Value } from "../../language/types";
import {
  TONE_DOTS,
  block,
  fence,
  fields,
  inline,
  labelled,
  lookup,
  paragraphs,
  table,
  wholeShare,
  type GroupText,
  type MarkdownContext,
} from "../text";
import { MONTHS, dayString, readDays } from "./calendarMath";
import { EDGES_ERROR, boxSummary, histogram, leftOutNote, readSample } from "./distribution";

const STEP_MARKERS: Record<string, string> = { done: "✅ ", current: "▶️ ", blocked: "⛔ " };

/** A sum without float noise (0.1 + 0.2 → 0.3); null when nothing is a number. */
export function total(values: readonly Value[]): number | null {
  const numbers = values.filter(finite);
  return numbers.length === 0
    ? null
    : Number(numbers.reduce((sum, n) => sum + n, 0).toPrecision(12));
}

/** A Snippet's location: `path`, `path:12` or `path:12-20`. */
function location(
  path: Value | undefined,
  from: Value | undefined,
  to: Value | undefined,
  ctx: MarkdownContext,
): string {
  const start = finite(from) ? from : finite(to) ? 1 : null;
  const range = start === null ? "" : finite(to) && to !== start ? `:${start}-${to}` : `:${start}`;
  return `\`${inline(path, ctx)}${range}\``;
}

interface TreeEntry {
  readonly label: string;
  note: string;
  folder: boolean;
  readonly children: TreeEntry[];
}

function treeEntry(level: TreeEntry[], label: string): TreeEntry {
  const existing = level.find((entry) => entry.label === label);
  if (existing !== undefined) return existing;
  const entry: TreeEntry = { label, note: "", folder: false, children: [] };
  level.push(entry);
  return entry;
}

/** Merges path strings ("src/a.ts", "docs/") and `{label, children?, note?}` objects into one tree, in first-seen order. */
function treeEntries(
  items: readonly Value[],
  into: TreeEntry[],
  ctx: MarkdownContext,
): TreeEntry[] {
  for (const item of items) {
    if (typeof item === "string" || typeof item === "number") {
      const path = String(item).trim();
      const segments = path.split("/").filter((segment) => segment !== "" && segment !== ".");
      let level = into;
      segments.forEach((segment, index) => {
        const entry = treeEntry(level, segment);
        if (index < segments.length - 1 || path.endsWith("/")) entry.folder = true;
        level = entry.children;
      });
    } else if (isPlainObject(item)) {
      const node = fields(item, "");
      const raw = inline(node.label, ctx).trim();
      const label = raw.replace(/\/+$/, "");
      if (label === "") continue;
      const entry = treeEntry(into, label);
      const note = inline(node.note, ctx);
      if (note !== "") entry.note = note;
      if (raw !== label || Array.isArray(node.children)) entry.folder = true;
      treeEntries(list(node.children), entry.children, ctx);
    }
  }
  return into;
}

function treeLines(entries: readonly TreeEntry[], depth: number): string[] {
  return entries.flatMap((entry) => [
    `${"  ".repeat(depth)}- ${entry.label}${entry.folder || entry.children.length > 0 ? "/" : ""}${entry.note === "" ? "" : ` — ${entry.note}`}`,
    ...treeLines(entry.children, depth + 1),
  ]);
}

/** Outliers a box row lists before it only counts the rest. */
const MAX_OUTLIERS = 8;

/** A stage-to-stage rate as on screen: whole from 10%, one decimal below, `<0.1%` for slivers. */
function conversion(ratio: number): string {
  const percent = ratio * 100;
  if (percent === 0) return "0%";
  if (Math.abs(percent) < 0.1) return "<0.1%";
  return `${Number(percent.toFixed(Math.abs(percent) < 10 ? 1 : 0))}%`;
}

/**
 * A CalendarHeatmap as text: its total and busiest day, then each day when
 * there are up to two weeks of them, else a row per month. Dates stay
 * strings throughout, so no time zone can move one.
 */
function calendarMarkdown(label: string, days: Value | undefined): string {
  const { values } = readDays(days);
  const sortedDays = [...values.keys()].sort((a, b) => a - b);
  if (sortedDays.length === 0) return labelled(label, "—");
  const dates = sortedDays.map(dayString);
  const sums = new Map(sortedDays.map((day, index) => [dates[index]!, values.get(day)!]));
  const busiest = (within: readonly string[]) =>
    within.reduce((best, date) => (sums.get(date)! > sums.get(best)! ? date : best));
  const peak = busiest(dates);
  const summary = labelled(
    label,
    `**${total(dates.map((date) => sums.get(date)!))}** total, ${dates[0]} to ${dates[dates.length - 1]}; busiest ${peak} (${sums.get(peak)})`,
  );
  if (dates.length <= 14) {
    return paragraphs([
      summary,
      table(
        ["Date", label || "Value"],
        dates.map((date) => [date, sums.get(date)!]),
      ),
    ]);
  }
  const months = new Map<string, string[]>();
  for (const date of dates)
    months.set(date.slice(0, 7), [...(months.get(date.slice(0, 7)) ?? []), date]);
  return paragraphs([
    summary,
    table(
      ["Month", "Total", "Active days", "Busiest"],
      [...months].map(([month, within]) => {
        const top = busiest(within);
        return [
          `${MONTHS[Number(month.slice(5)) - 1] ?? month} ${month.slice(0, 4)}`,
          total(within.map((date) => sums.get(date)!)),
          within.filter((date) => sums.get(date)! > 0).length,
          `${top} (${sums.get(top)})`,
        ];
      }),
    ),
  ]);
}

function chartMarkdown(props: Readonly<Record<string, Value>>, ctx: MarkdownContext): string {
  const unit = inline(props.unit, ctx).trim();
  const withUnit = (name: string) => (unit === "" ? name : `${name} (${unit})`);
  const series = props.series;
  const named: [string, readonly Value[]][] = Array.isArray(series)
    ? [["Value", series]]
    : isPlainObject(series)
      ? Object.entries(series).map(([name, values]) => [
          name,
          list(fields(values, "values").values),
        ])
      : [];
  const labels = list(props.labels);
  const type = props.type;
  if (type === "histogram" || type === "box") {
    return distributionChartMarkdown(type, series, named, labels, unit, withUnit, ctx);
  }
  if (type === "pie") {
    const [name, values] = named[0] ?? ["Value", []];
    const slices = labels.map((_, index) =>
      finite(values[index]) && values[index] > 0 ? values[index] : 0,
    );
    const sum = slices.reduce((all, slice) => all + slice, 0);
    return table(
      ["", withUnit(name), "%"],
      labels.map((label, index) => [label, values[index] ?? null, wholeShare(slices[index]!, sum)]),
      ctx,
    );
  }
  if (type === "funnel") {
    const [name, values] = named[0] ?? ["Value", []];
    const first = values[0];
    return table(
      ["", withUnit(name), "% of first", "% of previous"],
      labels.map((label, index) => {
        const value = values[index];
        const previous = values[index - 1];
        return [
          label,
          value ?? null,
          index > 0 && finite(value) && finite(first) && first > 0 ? conversion(value / first) : "",
          finite(value) && finite(previous) && previous > 0 ? conversion(value / previous) : "",
        ];
      }),
      ctx,
    );
  }
  if (type === "heatmap") {
    return table(
      [unit, ...labels],
      named.map(([name, values]) => [name, ...labels.map((_, index) => values[index] ?? null)]),
      ctx,
    );
  }
  const stacked = props.stacked === true && named.length > 1 && (type === "bar" || type === "area");
  return table(
    [
      type === "scatter" ? "x" : "",
      ...named.map(([name]) => withUnit(name)),
      ...(stacked ? [withUnit("Total")] : []),
    ],
    labels.map((label, index) => {
      const values = named.map(([, values]) => values[index] ?? null);
      return [[label], values, stacked ? [total(values)] : []].flat();
    }),
    ctx,
  );
}

function distributionChartMarkdown(
  type: "histogram" | "box",
  series: Value | undefined,
  named: readonly [string, readonly Value[]][],
  labels: readonly Value[],
  unit: string,
  withUnit: (name: string) => string,
  ctx: MarkdownContext,
): string {
  const samples = named.map(([name, values]) => readSample(name, values));
  const dropped = samples.reduce((all, sample) => all + sample.dropped, 0);
  if (type === "box") {
    const rows = samples.map((sample) => {
      const name = Array.isArray(series) ? inline(labels[0], ctx) || sample.name : sample.name;
      const box = boxSummary(sample.values);
      if (box === null) return [name, 0];
      const outliers = box.outliers.slice(0, MAX_OUTLIERS).join(", ");
      const more = box.outliers.length - MAX_OUTLIERS;
      return [
        name,
        box.n,
        box.min,
        box.q1,
        box.median,
        box.q3,
        box.max,
        more > 0 ? `${outliers} and ${more} more` : outliers,
      ];
    });
    const shown = table(
      [unit === "" ? "" : `(${unit})`, "n", "min", "Q1", "median", "Q3", "max", "outliers"],
      rows,
      ctx,
    );
    const note = leftOutNote(dropped, 0);
    return paragraphs([shown, note === null ? "" : `_${note}_`]);
  }
  const bins = histogram(
    labels,
    samples.map((sample) => sample.values),
  );
  if (bins === null) return `_${EDGES_ERROR}_`;
  const shown = table(
    [
      withUnit("Range"),
      ...(Array.isArray(series) ? ["Count"] : samples.map((sample) => sample.name)),
    ],
    bins.edges
      .slice(1)
      .map((to, index) =>
        [[`${bins.edges[index]}–${to}`], bins.counts.map((counts) => counts[index]!)].flat(),
      ),
    ctx,
  );
  const note = leftOutNote(dropped, bins.outside);
  return paragraphs([shown, note === null ? "" : `_${note}_`]);
}

/**
 * The label a mermaid source gives node `id` (`crank[Crankset]`, `a((Hub))`,
 * `b{"Ok?"}`), or the id itself.
 */
function mermaidLabel(source: string, id: string): string {
  const escaped = id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = new RegExp(
    `(?:^|[\\s;&>-])${escaped}\\s*[[({>]+\\s*"?([^"\\])}\\n]+?)"?\\s*[\\])}]`,
    "m",
  ).exec(source);
  return match?.[1]?.trim() || id;
}

/** The mermaid fence, then each node's detail under the node's label. */
function diagramMarkdown(source: string, details: Value | undefined, ctx: MarkdownContext): string {
  const entries = details !== undefined && isPlainObject(details) ? Object.entries(details) : [];
  return paragraphs([
    fence(source, "mermaid"),
    ...entries.map(([id, detail]) => {
      const parts = (Array.isArray(detail) ? detail : [detail]).map((part) =>
        isNode(part) ? block(part, ctx) : inline(part, ctx).trim(),
      );
      const [first = "", ...rest] = parts.filter((part) => part !== "");
      if (first === "") return "";
      const label = `**${mermaidLabel(source, id)}**`;
      // Text joins the label on one line; a component goes under it.
      const firstIsText = !isNode(Array.isArray(detail) ? detail[0] : detail);
      return paragraphs(firstIsText ? [`${label} — ${first}`, ...rest] : [label, first, ...rest]);
    }),
  ]);
}

const WEEKDAY_SHORT = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

const MONTH_LONG = new Intl.DateTimeFormat("en-US", {
  month: "long",
  year: "numeric",
  timeZone: "UTC",
});

/** `yyyy-mm-dd` as a UTC midnight, so no timezone moves the day; null for anything else. */
function calendarDate(value: Value | undefined): Date | null {
  const match =
    typeof value === "string" ? /^\s*(\d{4})-(\d{1,2})-(\d{1,2})(?:$|[T\s])/.exec(value) : null;
  if (match === null) return null;
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCMonth() === month - 1 && date.getUTCDate() === day ? date : null;
}

/** A Calendar as its events by month: `**October 2026**` then `- Fri 9 — RC 1` lines. */
function eventCalendarMarkdown(
  items: readonly Value[],
  month: string,
  ctx: MarkdownContext,
): string {
  const events = items
    .flatMap((item) => {
      if (!isPlainObject(item)) return [];
      const event = fields(item, "date");
      const date = calendarDate(event.date);
      return date === null
        ? []
        : [
            {
              date,
              title: inline(event.title, ctx).trim(),
              dot: lookup(TONE_DOTS, inline(event.tone, ctx)),
            },
          ];
    })
    .sort((a, b) => a.date.getTime() - b.date.getTime());
  if (events.length === 0) {
    const shown = calendarDate(`${month.trim()}-01`);
    return shown === null ? "" : `**${MONTH_LONG.format(shown)}**: no events`;
  }
  const months: string[] = [];
  let current = "";
  for (const { date, title, dot } of events) {
    const heading = MONTH_LONG.format(date);
    if (heading !== current) {
      months.push(`**${heading}**`);
      current = heading;
    }
    const line = `- ${WEEKDAY_SHORT[date.getUTCDay()]} ${date.getUTCDate()} — ${dot === "" ? "" : `${dot} `}${title || "Event"}`;
    months[months.length - 1] += `\n${line}`;
  }
  return paragraphs(months);
}

/** How the group's components read as text. */
export const DATA_TEXT: GroupText = {
  markdown: {
    Table: (_, props, ctx) => table(list(props.columns), list(props.rows), ctx),
    Chart: (_, props, ctx) => chartMarkdown(props, ctx),
    Sparkline: (_, props) => {
      const values = list(props.values).filter(finite);
      if (values.length < 2) return values.map(String).join("");
      return `${values[0]} → ${values[values.length - 1]} (min ${Math.min(...values)}, max ${Math.max(...values)})`;
    },
    Progress: (_, props, ctx) => {
      const value = Number(props.value);
      const max = props.max;
      const amount =
        typeof max !== "number"
          ? `${value}%`
          : `${value}/${max}${max === 0 ? "" : ` (${Math.round((value / max) * 100)}%)`}`;
      return labelled(inline(props.label, ctx), amount);
    },
    Steps: (_, props, ctx) =>
      list(props.items)
        .map((item, index) => {
          const step = fields(item, "title");
          const detail = inline(step.detail, ctx);
          const marker = lookup(STEP_MARKERS, stepStatus(inline(step.status, ctx)));
          return `${index + 1}. ${marker}${inline(step.title, ctx)}${detail === "" ? "" : ` — ${detail}`}`;
        })
        .join("\n"),
    Timeline: (_, props, ctx) =>
      list(props.items)
        .map((item) => {
          const event = fields(item, "title");
          const dot = lookup(TONE_DOTS, inline(event.tone, ctx));
          const head = [inline(event.time, ctx), inline(event.title, ctx)]
            .filter((part) => part !== "")
            .join(" · ");
          const detail = inline(event.detail, ctx);
          return `- ${dot === "" ? "" : `${dot} `}${head}${detail === "" ? "" : ` — ${detail}`}`;
        })
        .join("\n"),
    Tree: (_, props, ctx) => treeLines(treeEntries(list(props.items), [], ctx), 0).join("\n"),
    Code: (_, props, ctx) => fence(inline(props.code, ctx), inline(props.language, ctx)),
    Snippet: (node, props, ctx) => {
      const where = location(props.path, props.from, props.to, ctx);
      const shown = (node as ComponentNode<"Snippet">).props.shown;
      if (shown.status === "ready")
        return `${where}\n${fence(shown.code, inline(props.language, ctx))}`;
      return shown.status === "loading" ? where : `${where} _(error: ${shown.error})_`;
    },
    Diff: (_, props, ctx) => fence(inline(props.patch, ctx), "diff"),
    Diagram: (_, props, ctx) => diagramMarkdown(inline(props.mermaid, ctx), props.details, ctx),
    Calendar: (_, props, ctx) =>
      eventCalendarMarkdown(list(props.events), inline(props.month, ctx), ctx),
    Gauge: (_, props, ctx) => {
      const min = finite(props.min) ? props.min : 0;
      const max = finite(props.max) ? props.max : 100;
      return labelled(inline(props.label, ctx), `**${inline(props.value, ctx)}** (${min}–${max})`);
    },
    CalendarHeatmap: (_, props, ctx) => calendarMarkdown(inline(props.label, ctx), props.days),
    SegmentedBar: (_, props, ctx) => {
      const unit = inline(props.unit, ctx).trim();
      const parts = list(props.parts)
        .map((part) => fields(part, "label"))
        .filter((part) => finite(part.value) && part.value >= 0);
      const sum = parts.reduce((all, part) => all + (part.value as number), 0);
      return table(
        ["", unit === "" ? "Value" : `Value (${unit})`, "%"],
        parts.map((part) => {
          const dot = lookup(TONE_DOTS, inline(part.tone, ctx));
          return [
            `${dot === "" ? "" : `${dot} `}${inline(part.label, ctx)}`,
            part.value,
            wholeShare(part.value as number, sum),
          ];
        }),
        ctx,
      );
    },
  },
};
