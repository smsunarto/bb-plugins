// Text, facts and pictures.
import { source, tone, type CatalogComponentSpec } from "../spec";

export const CONTENT = {
  Text: {
    group: "Content",
    proseStreaming: true,
    params: [{ name: "text", kind: "text" }, tone],
    summary: "markdown",
  },
  Callout: {
    group: "Content",
    proseStreaming: true,
    params: [
      { name: "text", kind: "text" },
      tone,
      { name: "title", kind: "string", optional: true },
    ],
  },
  Metric: {
    group: "Content",
    proseStreaming: true,
    sourced: true,
    params: [
      { name: "label", kind: "string" },
      { name: "value", kind: "string" },
      { name: "note", kind: "string", optional: true },
      tone,
      source,
    ],
    summary: "key number; 2-4 in a Row",
  },
  Badge: {
    group: "Content",
    proseStreaming: true,
    params: [{ name: "text", kind: "string" }, tone],
    summary: "1-3 word status; explain in the next cell",
  },
  Icon: {
    group: "Content",
    params: [{ name: "name", kind: "string" }, tone],
    summary: "lucide name",
  },
  KeyValue: {
    group: "Content",
    proseStreaming: true,
    params: [{ name: "pairs", kind: "any" }],
    summary: "object or [[k, v]]",
  },
  Image: {
    group: "Content",
    evidence: true,
    params: [
      { name: "src", kind: "string" },
      { name: "alt", kind: "string", optional: true },
    ],
    summary:
      "path or https URL; the only way the user sees an image (they never see images your tools open)",
  },
  File: {
    group: "Content",
    params: [
      { name: "path", kind: "string" },
      { name: "line", kind: "number", optional: true },
    ],
  },
  Entity: {
    group: "Content",
    params: [
      { name: "name", kind: "string" },
      {
        name: "kind",
        kind: "enum",
        optional: true,
        values: ["product", "place", "person", "org", "link", "other"],
      },
      { name: "image", kind: "string", optional: true },
      { name: "facts", kind: "any", optional: true },
      { name: "url", kind: "string", optional: true },
      { name: "note", kind: "text", optional: true },
    ],
    summary: "a product, place or person card; facts {label: value} open in its detail view",
  },
  Sources: {
    group: "Content",
    params: [{ name: "links", kind: "list" }],
    summary: "https URLs or {url, title?, note?}",
  },
  List: {
    group: "Content",
    proseStreaming: true,
    keyed: true,
    params: [{ name: "items", kind: "list" }],
    summary: "rows {title, detail?, icon?, value?, tone?, action?}",
  },
} as const satisfies Record<string, CatalogComponentSpec>;
