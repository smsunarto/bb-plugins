// What is actually proven, running, or heard, as opposed to what an agent says.
// Grounded in the user's own BB history (acceptance claims without proof, visual
// parity disputes, wrong installed builds, speech).
import type { CatalogComponentSpec } from "../spec";

export const EVIDENCE = {
  Acceptance: {
    group: "Evidence",
    evidence: true,
    params: [
      { name: "criteria", kind: "any" },
      { name: "columns", kind: "list", optional: true },
    ],
    summary:
      "is it really done (criteria, a review verdict, claimed vs checked): [{name, status | cells: {column: status | {status, note?, evidence?}}}]; passed|failed|blocked|untested|claimed",
  },
  Compare: {
    group: "Evidence",
    evidence: true,
    params: [{ name: "images", kind: "list" }],
    summary:
      "a visual difference vs a reference or before/after: [src | {src, label?}], reference first; wipe, blink, pixel diff",
  },
  Plugins: {
    group: "Evidence",
    params: [{ name: "items", kind: "list" }],
    summary:
      "BB plugins you installed, reloaded or removed, each with what BB runs now: [{id, action: installed|reloaded|removed|not-reloaded, note?}]; note: why not reloaded",
  },
} as const satisfies Record<string, CatalogComponentSpec>;
