// Small tools a reader works through.
import { label, type CatalogComponentSpec } from "../spec";

export const WIDGETS = {
  Timer: {
    group: "Widgets",
    params: [{ name: "seconds", kind: "number", optional: true }, label],
    summary: "no seconds = stopwatch",
  },
  Quiz: {
    group: "Widgets",
    proseStreaming: true,
    params: [{ name: "questions", kind: "list" }],
    summary: "{q,options,answer:index,why?}",
  },
  Flashcards: {
    group: "Widgets",
    proseStreaming: true,
    params: [{ name: "cards", kind: "list" }],
    summary: "{front,back}",
  },
  Walkthrough: {
    group: "Widgets",
    proseStreaming: true,
    params: [{ name: "steps", kind: "list" }],
    summary: "{title, body, code?, language?} one step at a time",
  },
} as const satisfies Record<string, CatalogComponentSpec>;
