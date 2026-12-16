import type { Round } from "../store/rounds.ts";
import { cliCommand } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { advanceRound } from "../rounds.ts";
import { refuseWith, render } from "../output.ts";
import {
  CAPTAIN_JSON_OPTIONS,
  ISSUE_OPTION,
  requireTask,
  runCaptainCommand,
  TASK_KEY_POSITIONAL,
  type CommandDeps,
} from "./deps.ts";

const text = z.string().trim().min(1);
const patch = z.strictObject({
  findings: z
    .array(
      z.strictObject({
        id: z.string().regex(/^F[0-9]+$/u),
        severity: text,
        blocker: z.boolean(),
        detail: text,
      }),
    )
    .optional(),
  dispositions: z.record(text, text).optional(),
  acceptedDecisions: z.array(text).optional(),
  fixtureRefs: z.array(text).optional(),
  finalRound: z.boolean().optional(),
  checkEvidence: z.array(text).optional(),
});
function applyPatch(r: Round, json: string) {
  let data: unknown;
  try {
    data = JSON.parse(json);
  } catch {
    refuseWith("invalid round JSON", "pass --data with a JSON object");
  }
  const p = patch.safeParse(data);
  if (!p.success)
    refuseWith("invalid round data", "pass --data with valid JSON per captain-review-loop");
  const { findings, dispositions, acceptedDecisions, fixtureRefs, checkEvidence, finalRound } =
    p.data;
  for (const f of findings ?? []) {
    if (r.findings.some((old) => old.id === f.id))
      refuseWith("duplicate finding " + f.id, "record a disposition instead");
    r.findings.push({ ...f, introduced: r.round });
  }
  for (const id of Object.keys(dispositions ?? {}))
    if (!r.findings.some((f) => f.id === id))
      refuseWith("unknown finding " + id, "record the finding first");
  r.dispositions = { ...r.dispositions, ...dispositions };
  r.acceptedDecisions.push(...(acceptedDecisions ?? []));
  r.fixtureRefs.push(...(fixtureRefs ?? []));
  r.checkEvidence.push(...(checkEvidence ?? []));
  r.finalRound ||= !!finalRound;
}
export function roundCommand(deps: CommandDeps, action: "show" | "update" | "rescope") {
  return cliCommand({
    summary: action + " the task's persisted Review scope",
    positionals: [TASK_KEY_POSITIONAL],
    options: {
      issue: ISSUE_OPTION,
      reason: { type: "string", description: "Reason to rescope" },
      head: { type: "string", description: "Reviewed SHA for this update" },
      data: {
        type: "string",
        description:
          "JSON with findings, dispositions, acceptedDecisions, fixtureRefs, checkEvidence or finalRound",
      },
      ...CAPTAIN_JSON_OPTIONS,
    },
    run: ({ positionals, options }, ctx) =>
      runCaptainCommand(deps, "captain round " + action, ctx, options, async ({ captain }) => {
        const t = await requireTask(deps, captain, positionals.task, options.issue);
        let r = deps.store.reviewRound(captain.threadId, t.id);
        if (!r) refuseWith("missing review round", "dispatch Review first");
        if (action === "rescope") {
          const reason = options.reason?.trim();
          if (!reason) refuseWith("missing rescope reason", "pass --reason");
          r = await advanceRound(deps, captain, t, r, reason);
        } else if (action === "update") {
          if (options.head?.toLowerCase() !== r.currentSha)
            refuseWith("review head mismatch", "pass --head " + r.currentSha);
          applyPatch(r, options.data ?? "");
          r = deps.store.saveRound(r, deps.now());
        }
        return render(
          [{ id: t.key, ok: true, state: action, detail: JSON.stringify(r), data: r }],
          options.json,
        );
      }),
  });
}
