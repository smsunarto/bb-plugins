import {
  recordOutcome,
  CAPTAIN_JSON_OPTIONS,
  ISSUE_OPTION,
  requireTask,
  runCaptainCommand,
  TASK_KEY_POSITIONAL,
  type CommandDeps,
} from "./deps.ts";
import type { Round } from "../store/rounds.ts";
import { cliCommand } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { isSafeRef } from "../ship-data.ts";
import { advanceRound } from "../rounds.ts";
import { refuseWith, render } from "../output.ts";
import { supersedeShipAsksOnMove } from "../asks.ts";

const text = z.string().trim().min(1);
const severities = [
  "critical",
  "high",
  "serious",
  "medium",
  "low",
  "info",
  "p0",
  "p1",
  "p2",
  "p3",
] as const;
const patch = z.strictObject({
  findings: z
    .array(
      z.strictObject({
        id: z.string().regex(/^F[0-9]+$/u),
        severity: text.toLowerCase().pipe(z.enum(severities)),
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
function requireUniqueFindings(findings: readonly { id: string }[]) {
  const ids = new Set<string>();
  for (const { id } of findings) {
    if (ids.has(id))
      refuseWith("duplicate finding " + id, "include each finding only once per update");
    ids.add(id);
  }
}
function applyPatch(deps: Pick<CommandDeps, "store">, r: Round, json: string) {
  let data: unknown;
  try {
    data = JSON.parse(json);
  } catch {
    refuseWith("invalid round JSON", "pass --data with a JSON object");
  }
  const p = patch.safeParse(data);
  if (!p.success && p.error.issues.some((i) => i.path.at(-1) === "severity"))
    refuseWith("invalid finding severity", "use one of " + severities.join(", "));
  if (!p.success)
    refuseWith("invalid round data", "pass --data with valid JSON per captain-review-loop");
  const { findings, dispositions, acceptedDecisions, fixtureRefs, checkEvidence, finalRound } =
    p.data;
  requireUniqueFindings(findings ?? []);
  const known = new Map(r.findings.map((f) => [f.id, f]));
  for (const f of findings ?? []) {
    const prior = known.get(f.id);
    if (prior) Object.assign(prior, f, { reopened: r.round });
    else {
      const added = { ...f, introduced: r.round };
      r.findings.push(added);
      known.set(f.id, added);
    }
    delete r.dispositions[f.id];
  }
  for (const [id, reason] of Object.entries(dispositions ?? {})) {
    if (!known.has(id) && deps.store.reportByToken(r.captainId, id)?.taskId !== r.taskId)
      refuseWith("unknown finding " + id, "record the finding first");
    r.dispositions[id] = { reason, round: r.round, head: r.currentSha };
  }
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
      ...(action === "rescope"
        ? {
            baseline: {
              type: "string" as const,
              description:
                "Retarget the review baseline to a branch or ref after a stacked parent lands",
            },
            "after-ask": {
              type: "string" as const,
              description:
                "Task decision ID answered Fix & check by the user after the final round last changed. Settling a Review report that was on the task before the question was opened does not count as a change. Not needed when only the base moved forward and the head still merges into it",
            },
          }
        : {}),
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
        const execute = async () => {
          let r = deps.store.reviewRound(captain.threadId, t.id);
          if (!r) refuseWith("missing review round", "dispatch Review first");
          const original = JSON.stringify(r);
          const { repo } = r;
          const notes: string[] = [];
          if (action === "rescope") {
            const reason = options.reason?.trim();
            if (!reason) refuseWith("missing rescope reason", "pass --reason");
            const baseline = options.baseline?.toString();
            if (baseline !== undefined && !isSafeRef(baseline))
              refuseWith("invalid review baseline", "pass --baseline <ref>");
            r = await advanceRound(deps, captain, t, r, {
              reason,
              baseline,
              afterAsk: options["after-ask"]?.toString(),
            });
          } else if (action === "update") {
            if (options.head?.toLowerCase() !== r.currentSha)
              refuseWith("review head mismatch", "pass --head " + r.currentSha);
            applyPatch(deps, r, options.data ?? "");
          }
          if (action !== "show" && original !== JSON.stringify(r)) {
            r = deps.store.saveRound(r, deps.now());
            await recordOutcome(deps, captain.threadId, "round " + action, deps.now(), t.id);
            if (r.repo !== repo)
              notes.push(...(await supersedeShipAsksOnMove(deps, captain, t, r.repo)));
          }
          return render(
            [{ id: t.key, ok: true, state: action, detail: JSON.stringify(r), data: r }],
            options.json,
            notes,
          );
        };
        return action === "show" ? execute() : deps.taskGuard(t.id, execute);
      }),
  });
}
