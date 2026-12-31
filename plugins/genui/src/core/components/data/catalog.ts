// Tables, charts, code and other data shown as it is.
import { label, source, tone, type CatalogComponentSpec } from "../spec";

export const DATA = {
  Table: {
    group: "Data",
    proseStreaming: true,
    sourced: true,
    params: [{ name: "columns", kind: "list" }, { name: "rows", kind: "list" }, source],
    summary: "rows: lists of values or components",
  },
  Chart: {
    group: "Data",
    sourced: true,
    params: [
      {
        name: "type",
        kind: "enum",
        values: [
          "bar",
          "line",
          "area",
          "pie",
          "scatter",
          "radar",
          "funnel",
          "heatmap",
          "histogram",
          "box",
        ],
      },
      { name: "labels", kind: "list" },
      { name: "series", kind: "series" },
      { name: "unit", kind: "string", optional: true },
      { name: "stacked", kind: "boolean", optional: true },
      source,
    ],
    summary:
      "series: numbers or {name: numbers | {values, tone}}; labels: scatter x values, histogram bin edges or []; heatmap: series = rows",
  },
  Sparkline: {
    group: "Data",
    params: [{ name: "values", kind: "list" }, tone],
  },
  Progress: {
    group: "Data",
    params: [
      { name: "value", kind: "number" },
      { name: "max", kind: "number", optional: true },
      label,
      tone,
    ],
    summary: "% without max",
  },
  Steps: {
    group: "Data",
    proseStreaming: true,
    params: [{ name: "items", kind: "list" }],
    summary: "{title,detail?,status?:done|current|blocked|todo}",
  },
  Timeline: {
    group: "Data",
    proseStreaming: true,
    params: [{ name: "items", kind: "list" }],
    summary: "{time,title,detail?,tone?}",
  },
  Tree: {
    group: "Data",
    params: [{ name: "items", kind: "list" }],
    summary: "paths or {label,children?,note?}",
  },
  Code: {
    group: "Data",
    proseStreaming: true,
    params: [
      { name: "code", kind: "string" },
      { name: "language", kind: "string", optional: true },
    ],
  },
  Snippet: {
    group: "Data",
    params: [
      { name: "path", kind: "string", file: 'Snippet("src/app.ts", 10, 40)' },
      { name: "from", kind: "number", optional: true },
      { name: "to", kind: "number", optional: true },
    ],
    summary: "lines of a file, 1-based",
  },
  Diff: {
    group: "Data",
    params: [{ name: "patch", kind: "string" }],
    summary: "unified, one file",
  },
  Diagram: {
    group: "Data",
    params: [
      { name: "mermaid", kind: "string" },
      { name: "details", kind: "any", optional: true },
    ],
    summary: "details {nodeId: text or components} open when that node is clicked",
  },
  Calendar: {
    group: "Data",
    params: [
      { name: "events", kind: "list" },
      { name: "month", kind: "string", optional: true },
    ],
    summary: "{date: yyyy-mm-dd, title, tone?} on a month grid; month yyyy-mm",
  },
  Gauge: {
    group: "Data",
    params: [
      { name: "value", kind: "number" },
      { name: "min", kind: "number", optional: true },
      { name: "max", kind: "number", optional: true },
      label,
      tone,
    ],
    summary: "a dial; max defaults to 100",
  },
  CalendarHeatmap: {
    group: "Data",
    params: [{ name: "days", kind: "any" }, label, tone],
    summary: "{yyyy-mm-dd: count} or [{date, value}]",
  },
  SegmentedBar: {
    group: "Data",
    params: [
      { name: "parts", kind: "list" },
      { name: "unit", kind: "string", optional: true },
    ],
    summary: "shares of one whole: {label, value, tone?}",
  },
} as const satisfies Record<string, CatalogComponentSpec>;
