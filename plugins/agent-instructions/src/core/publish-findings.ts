import { MAX_INSTRUCTIONS_LENGTH, overflowingProviders, type Rule } from "./rules.ts";

/** What a publish found: clashes keep a skill or the global text from agents; warnings may not. */
export type PublishFindings = { problems: string[]; warnings: string[] };

export function publishFindings(report: PublishReport, rules: readonly Rule[]): PublishFindings {
  return {
    problems: [
      ...report.conflicts.map(
        (c) => `${c} already exists and this plugin did not make it, so it was left alone`,
      ),
      ...report.failed.map((f) => `${f.name} was not published: ${f.error}`),
    ],
    // An upper bound: host, model, and project scope are ignored, so it is never a failure.
    warnings: overflowingProviders(rules).map(
      (o) =>
        `Rules for ${o.provider ?? "every provider"} add up to ${o.characters} characters if their host, model, and project scopes overlap; bb gives agents the first ${MAX_INSTRUCTIONS_LENGTH}`,
    ),
  };
}

export type PublishReport = {
  /** Skills that gained a link, moved to a new tree, or lost their link. */
  linked: string[];
  relinked: string[];
  unlinked: string[];
  unchanged: number;
  agentsMd: "linked" | "relinked" | "unlinked" | "unchanged" | "none" | "conflict";
  /** User-tier entries this plugin did not create that block a publish; left alone. */
  conflicts: string[];
  /** Skills, or AGENTS.md, that could not be published this time; the rest still were. */
  failed: { name: string; error: string }[];
  /** Skills that changed while this run read them; the run their change queued publishes them. */
  deferred: string[];
  /** Trees and global-text copies deleted because nothing uses them any more. */
  removed: number;
};
