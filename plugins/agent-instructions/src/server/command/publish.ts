import { cliCommand } from "@get-bb/plugin-sdk";
import { Effect } from "effect";
import {
  type PublishReport,
  type PublishFindings,
  publishFindings,
} from "../../core/publish-findings.ts";
import { DevinPublisher } from "../publish/devin.ts";
import { Publisher } from "../publish/publisher.ts";
import type { Run } from "../services.ts";
import { SourceStore } from "../source/store.ts";

const AGENTS_MD: Record<PublishReport["agentsMd"], string> = {
  linked: "published",
  relinked: "updated",
  unlinked: "removed",
  unchanged: "unchanged",
  none: "not published: no enabled global instructions",
  conflict: "not published: AGENTS.md is a file this plugin did not make",
};

const publishLines = (report: PublishReport, findings: PublishFindings): string[] => [
  `Published skills: ${report.linked.length} added, ${report.relinked.length} updated, ${report.unlinked.length} removed, ${report.unchanged} unchanged`,
  `Global instructions: ${AGENTS_MD[report.agentsMd]}`,
  ...findings.problems.map((p) => `Problem: ${p}`),
  ...findings.warnings.map((w) => `Warning: ${w}`),
];

export const publishCommand = (run: Run) =>
  cliCommand({
    summary: "Publish the source folder's skills and global instructions to bb's user tier",
    options: { json: { type: "boolean", description: "Print the result as JSON" } },
    run: ({ options }) =>
      run(
        Effect.gen(function* () {
          const store = yield* SourceStore;
          yield* store.reload;
          const report = yield* (yield* Publisher).run;
          yield* (yield* DevinPublisher).run;
          const findings = publishFindings(report, store.source.rulesState().rules);
          const stdout = options.json
            ? JSON.stringify({ ...report, ...findings }, null, 2)
            : publishLines(report, findings).join("\n");
          return { exitCode: findings.problems.length > 0 ? 1 : 0, stdout: `${stdout}\n` };
        }),
      ),
  });
