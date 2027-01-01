// What holds other components.
import { children, type CatalogComponentSpec } from "../spec";

export const LAYOUT = {
  Card: {
    group: "Layout",
    proseStreaming: true,
    params: [{ name: "title", kind: "string", nullable: true }, children],
  },
  Row: {
    group: "Layout",
    params: [children],
    summary: "equal-width, wraps",
  },
  Stack: {
    group: "Layout",
    params: [children],
  },
  Grid: {
    group: "Layout",
    params: [children, { name: "columns", kind: "number", optional: true }],
    summary: "tiles",
  },
  Tabs: {
    group: "Layout",
    proseStreaming: true,
    params: [{ name: "labels", kind: "list" }, children],
  },
  Details: {
    group: "Layout",
    proseStreaming: true,
    params: [
      { name: "title", kind: "string" },
      children,
      { name: "open", kind: "boolean", optional: true },
    ],
    summary:
      "collapsible; never around Gallery, Image, Video, Compare, Acceptance, Changes or Handoff",
  },
  Divider: {
    group: "Layout",
    params: [],
  },
  Carousel: {
    group: "Layout",
    params: [children],
    summary: "a swipeable row of cards",
  },
} as const satisfies Record<string, CatalogComponentSpec>;
