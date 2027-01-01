// Review findings, and measurements read from the file the agent saved (Load).
import type { CatalogComponentSpec } from "../spec";

export const DEV = {
  Findings: {
    group: "Dev",
    proseStreaming: true,
    keyed: true,
    params: [
      { name: "items", kind: "any" },
      { name: "title", kind: "string", optional: true },
    ],
    summary:
      "review findings, lint or type errors [{severity, title, file?, line?, detail?, fix?, status?: open|fixed|confirmed|rejected}]",
  },
  Benchmark: {
    group: "Dev",
    params: [
      { name: "results", kind: "any" },
      { name: "unit", kind: "string", optional: true },
    ],
    summary:
      "before/after [{name, before, after, better?: lower|higher, context?}], every run [{name, metrics, status?, context?}] or a Load()ed hyperfine run",
  },
  Waterfall: {
    group: "Dev",
    params: [
      { name: "spans", kind: "any" },
      { name: "unit", kind: "string", optional: true },
    ],
    summary: "timings [{name, start, duration, depth?}] or a Load()ed HAR",
  },
} as const satisfies Record<string, CatalogComponentSpec>;
