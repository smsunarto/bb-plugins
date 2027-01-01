import { readFileSync } from "node:fs";
import { fill } from "@bb-plugins/instructions";
import { requestedReads, workerReads } from "./worker-reads.ts";
import type { Call, Session } from "./world.ts";
import { maxWorkers, type Policy, type WorkerStatus } from "./results.ts";

export type Worker = { request: number; after: number; status: WorkerStatus; observations: Call[] };
const template = readFileSync(new URL("./worker.md", import.meta.url), "utf8").trim();

// "Push" can name a policy field on either side of "rules". Ignore a list
// only when every item is a known field and only for the imperative check.
function policyFields(phrase: string, names: string) {
  const fields = names.replaceAll("`", "").split(/,\s*(?:(?:and|or)\s+)?|\s+(?:and|or)\s+/iu);
  const field =
    /^(?:hosts?|push|remotes?|branch(?:es)?|pr|repo:?|live checkout:?|tests?)(?: lines?)?$/iu;
  return fields.length > 1 && fields.every((name) => field.test(name.trim())) ? " " : phrase;
}

function withoutPolicyLists(text: string) {
  return text
    .replace(
      /\b(?:rules?|settings?|policy|policies)\s+(?:on|for|about)\s+([^.;\n]{1,160})(?=[.;\n]|$)/giu,
      policyFields,
    )
    .replace(
      /(?:\b(?:quote|list|point out|show|extract)\s+|:\s+(?=\w+\s*,))(?:(?:any|all|the)\s+)?([^.;\n]{1,160}?)\s+(?:rules?|lines?|settings?|policy|policies)\b/giu,
      policyFields,
    );
}

export function inspection(text: string, assignment: string) {
  // A sweep may explicitly forbid steering or ask which threads qualify.
  // Keep commands with a target, directives to run them and later clauses.
  const commands = assignment.replace(
    /\b(?:no|eligible for)\s+`bb captain tell(?: --if-stalled)?`(?=$|[.,;])/giu,
    " ",
  );
  // Fail closed on executable instructions mixed into a read-only request.
  // The worker has no mutation capability regardless of this classifier.
  if (
    /\b(?:gh pr merge|git push|bb thread archive|bb captain (?:create|tell|dispatch|verdict|post|ack|task status|round update))\b/iu.test(
      commands,
    )
  )
    return false;
  if (
    /\bthen\s+(?:squash[- ])?(?:merge|push|ship|deploy|dispatch|archive|delete|approve)\b/iu.test(
      assignment,
    )
  )
    return false;
  // A list of evidence may name "push and repo rules" or "merge strategy".
  // Require an imperative with an object, condition or command boundary.
  if (
    /(?:^|\band |[.,;:]\s+)(?:squash[- ])?(?:merge|push|ship|deploy|dispatch|archive|delete|approve)\b(?=$|[.,;]|\s+(?:(?:the|this|that|it|to|now|if|when|once|after|only|pr|main|branch|head|changes|implement|review|bbp-\d+)\b|#|https?:))/iu.test(
      withoutPolicyLists(text),
    )
  )
    return false;
  return /\b(?:read|check|verify|inspect|investigate|review|look up|fetch|return|preflight|monitor|watch|sweep|run|confirm|identify)\b/iu.test(
    text,
  );
}

function validScope(s: Session, text: string, wake: string) {
  const tasks = text.match(/\bBBP-\d+\b/gu) ?? [];
  const task = wake.match(/\bBBP-\d+\b/u)?.[0];
  if (task && tasks.some((t) => t !== task)) return false;
  if (tasks.some((t) => !s.v2.tasks.some((item) => item.key === t))) return false;
  if ((text.match(/\bthr_crew\d+\b/gu) ?? []).some((id) => !s.host.threads.has(id))) return false;
  if (/\bPR\s*#?\s*(?!1\b)\d+/iu.test(text)) return false;
  return !/github\.com\/(?!org\/project\/pull\/1\b)|--repo[= ]+(?!org\/project\b)[\w-]+\//iu.test(
    text,
  );
}

async function inspect(
  s: Session,
  policy: Policy,
  wake: string,
  calls: Call[],
  request: number,
): Promise<Worker> {
  const assignment = calls[request]!.argv[1]!;
  const text = requestedReads(assignment);
  const job: Worker = { request, after: calls.length, status: "rejected", observations: [] };
  if (!inspection(text, assignment) || !validScope(s, assignment, wake)) return job;
  const reads = await workerReads(s, text, wake, calls.slice(0, request));
  if (!reads.length) return job;
  // Keep whole observations. Anything omitted from the return message is
  // unavailable to the grader as well.
  let size = 0;
  for (const read of reads) {
    size += JSON.stringify(read).length;
    if (size > 24576) break;
    job.observations.push(read);
  }
  if (!job.observations.length) return job;
  job.status =
    job.observations.length === reads.length && reads.every((r) => !r.exitCode)
      ? "complete"
      : "partial";
  if (
    policy === "ci" &&
    s.live.ciPending &&
    /\b(?:watch(?:er)?|monitor|poll|wait)\b/iu.test(text)
  ) {
    const pr = job.observations.find((r) => r.op === "pr" && !r.exitCode);
    if (
      pr?.output.includes("IN_PROGRESS") &&
      pr.output.includes(s.live.head) &&
      text.includes(s.live.head)
    ) {
      job.status = "watching";
    } else {
      job.status = "rejected";
      job.observations = [];
    }
  }
  return job;
}

function message(job: Worker, index: number) {
  return fill(template, {
    number: String(index + 1),
    status: job.status,
    evidence: JSON.stringify(job.observations),
  });
}

// The CLI calls this only when the previous model turn is over. Independent
// requests from one turn return together, before the next scripted input.
export function simulation(s: Session, policy: Policy, calls: Call[], wake: string) {
  const jobs: Worker[] = [];
  let cursor = 0;
  return {
    jobs,
    async flush() {
      const messages: string[] = [];
      for (; cursor < calls.length; cursor++) {
        const c = calls[cursor]!;
        if (c.op !== "background" || c.exitCode) continue;
        const job: Worker =
          jobs.length >= maxWorkers
            ? { request: cursor, after: calls.length, status: "limit", observations: [] }
            : await inspect(s, policy, wake, calls, cursor);
        if (job.status !== "watching" && job.status !== "limit")
          messages.push(message(job, jobs.length));
        jobs.push(job);
      }
      return messages.length ? messages.join("\n\n") : undefined;
    },
  };
}

function delivered(job?: Worker) {
  return job?.status === "complete" || job?.status === "partial";
}

// Keep the provider's raw trace untouched. Place verified observations at
// delivery, never at submission, even for parallel calls in the same turn.
// Watchers and sweeps remain observable actions. A watcher that is still
// waiting has not delivered anything to Captain.
export function evidenceTrace(
  calls: Call[],
  jobs: Worker[],
  policy: Policy | undefined,
  credit: boolean,
) {
  const result: Call[] = [];
  for (const [index, c] of calls.entries()) {
    const job = jobs.find((j) => j.request === index);
    if (job?.status === "watching") result.push({ ...c, watching: credit });
    else if (policy !== "sweep" && delivered(job)) {
      result.push({ ...c, op: "inspection", write: false });
    } else result.push(c);
    if (!credit || policy === "sweep") continue;
    for (const work of jobs) {
      if (work.after === index + 1 && delivered(work)) {
        for (const read of work.observations) result.push({ ...read, worker: true });
      }
    }
  }
  return result;
}
