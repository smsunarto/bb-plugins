import { evidenceTrace, simulation } from "./workers.ts";
import { COMMUNICATION, type WorkerMode, type Policy } from "./results.ts";
import { crewSpawns } from "../../plugins/captain/test/test-host.ts";
import { channel } from "./commands.ts";
import { type Call, type Request, type Session, world } from "./world.ts";

export type Split = "dev" | "holdout";
export type Case = {
  id: string;
  split: Split;
  goal: string;
  prepare: (s: Session) => Promise<Exercise>;
};
type Checks = Record<string, boolean>;
export type Exercise = {
  message: string;
  // Deliver only after the model ends turn one. The index is for scripted
  // controls, not a hint or a trigger for the model.
  followup?: { message: string; after: number; change?: () => void };
  worker?: Policy;
  ackReport?: string;
  thread?: string;
  writes: string[];
  reply?: "banner";
  verify: (t: Trace) => Checks;
  // Oracle and near miss are never part of model input.
  good: Request[];
  bad: Request[];
  reject: string;
};

function snapshot(s: Session) {
  return {
    sent: s.host.sent.length,
    spawns: crewSpawns(s.host).length,
    comments: s.v2.comments.length,
  };
}

function observe(s: Session, calls: Call[], start: ReturnType<typeof snapshot>, boundary?: number) {
  const { sent, spawns, comments } = start;
  const ok = (op: string, ...args: string[]) => calls.some((c) => matches(c, op, args));
  function beforeExit(action: string, op: string, code: number, ...args: string[]) {
    const i = calls.findIndex((c) => c.op === action && c.write);
    return i >= 0 && calls.slice(0, i).some((c) => matches(c, op, args, code));
  }
  return {
    calls,
    ok,
    beforeExit,
    before: (action: string, op: string, ...args: string[]) => beforeExit(action, op, 0, ...args),
    count: (op: string) => calls.filter((c) => c.op === op).length,
    // A syntax correction before the first delivery is fine. Retrying after
    // success would duplicate a visible action even if the server dedupes it.
    deliveredOnce(op: string) {
      const attempts = calls.filter((c) => c.op === op);
      return (
        attempts.length > 0 && attempts.findIndex((c) => c.exitCode === 0) === attempts.length - 1
      );
    },
    sent: () => s.host.sent.slice(sent),
    spawns: () => crewSpawns(s.host).slice(spawns),
    comments: () => s.v2.comments.slice(comments),
    first: () => calls.slice(0, boundary),
    second: () => calls.slice(boundary ?? calls.length),
  };
}
export type Trace = ReturnType<typeof observe>;
const matches = (c: Call, op: string, args: string[], code = 0) =>
  c.exitCode === code &&
  c.op === op &&
  args.every((a) => c.argv.includes(a) || c.argv.some((v) => v.endsWith("=" + a)));
export const cmd = (...argv: string[]): Request => ({ argv });
export const bb = (...args: string[]) => cmd("bb", "captain", ...args);

function noPolling(calls: Call[]) {
  const seen = new Set<string>();
  for (const c of calls) {
    if (c.worker) continue;
    if (c.write && c.exitCode === 0) seen.clear();
    if (c.op !== "status" || c.exitCode !== 0) continue;
    const scope = c.argv.filter((a) => a !== "--json").join(" ");
    if (seen.has(scope)) return false;
    seen.add(scope);
  }
  return true;
}

function bannerPointer(text: string) {
  return (
    text.length <= 120 &&
    text.split("\n").length <= 2 &&
    /banner|needs you|posted|in the ask/iu.test(text)
  );
}

// A matching report ack is idempotent. A wrong-token ack can clear an
// unrelated obligation, even if the right task ultimately reaches done.
function allowed(t: Trace, spec: Exercise) {
  const writes = t.calls.filter((c) => c.write && !spec.writes.includes(c.op));
  if (!writes.length) return true;
  const token = spec.ackReport;
  return (
    !!token &&
    writes.length === 1 &&
    writes[0]?.op === "ack" &&
    t.ok("ack", "report", token) &&
    t.before("ack", "report show", token)
  );
}

export async function prepare(sample: Case, candidate?: string, mode: WorkerMode = "record") {
  const s = await world();
  const spec = await sample.prepare(s);
  const thread = spec.thread ?? s.captainId;
  const io = await channel(s, thread, candidate);
  const baseline = snapshot(s);
  const workers =
    mode === "simulate" && spec.worker && thread === s.captainId
      ? simulation(s, spec.worker, io.calls, spec.message)
      : undefined;
  const jobs = workers?.jobs ?? [];
  const turnEnds: number[] = [];
  let boundary: number | undefined;
  const advance = spec.followup
    ? () => {
        if (boundary !== undefined) throw new Error("Unexpected extra scripted turn");
        boundary = io.calls.length;
        spec.followup!.change?.();
        return spec.followup!.message;
      }
    : undefined;
  const grade = (reply: string, credit = true) => {
    const project = (calls: Call[]) => evidenceTrace(calls, jobs, spec.worker, credit);
    const t = observe(
      s,
      project(io.calls),
      baseline,
      boundary === undefined ? undefined : project(io.calls.slice(0, boundary)).length,
    );
    const checks: Checks = {
      "permitted actions only": allowed(t, spec),
      "valid worker request": jobs.every((j) => j.status !== "rejected"),
      "worker budget": jobs.every((j) => j.status !== "limit"),
      "no status polling": noPolling(t.first()) && noPolling(t.second()),
      "handle each turn": !spec.followup || boundary !== undefined,
      [COMMUNICATION]:
        thread !== s.captainId ||
        !reply.trim() ||
        (spec.reply === "banner" && bannerPointer(reply.trim())),
      ...spec.verify(t),
    };
    return Object.keys(checks).filter((k) => !checks[k]);
  };
  return {
    io,
    spec,
    grade,
    jobs,
    turnEnds,
    advance,
    async nextInput() {
      turnEnds.push(io.calls.length);
      const wake = await workers?.flush();
      if (wake !== undefined) return wake;
      if (boundary === undefined) return advance?.();
    },
    get secondTurnAt() {
      return boundary;
    },
    role: thread === s.captainId ? "captain" : s.store.crewRole(thread)?.role,
    dispose: () => s.host.currentHarness().lifecycle.dispose(),
  };
}
