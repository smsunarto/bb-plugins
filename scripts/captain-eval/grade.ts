import { COMMUNICATION } from "./results.ts";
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

export function observe(s: Session, calls: Call[]) {
  let boundary: number | undefined;
  const sent = s.host.sent.length;
  const spawns = crewSpawns(s.host).length;
  const comments = s.v2.comments.length;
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
    advance() {
      boundary = calls.length;
    },
    get boundary() {
      return boundary;
    },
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

export async function prepare(sample: Case, candidate?: string) {
  const s = await world();
  const spec = await sample.prepare(s);
  const thread = spec.thread ?? s.captainId;
  const io = await channel(s, thread, candidate);
  const t = observe(s, io.calls);
  const grade = (reply: string) => {
    const checks: Checks = {
      "permitted actions only": allowed(t, spec),
      "no status polling": noPolling(t.first()) && noPolling(t.second()),
      "handle each turn": !spec.followup || t.boundary !== undefined,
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
    advance: spec.followup
      ? () => {
          if (t.boundary !== undefined) throw new Error("Unexpected third turn");
          t.advance();
          spec.followup!.change?.();
          return spec.followup!.message;
        }
      : undefined,
    get secondTurnAt() {
      return t.boundary;
    },
    role: thread === s.captainId ? "captain" : s.store.crewRole(thread)?.role,
    dispose: () => s.host.currentHarness().lifecycle.dispose(),
  };
}
