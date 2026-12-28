import { isApproval } from "../../plugins/scott-advisor/src/server/summary.ts";
import type { Case, Verdict } from "./case.ts";

/** What an advisor replied, and what it did to get there. */
export interface Run {
  reply: string;
  /** Its `bb` commands. */
  calls: string[][];
  /** Whether the agent's checkout and its commits are as they were. */
  untouched: boolean;
}

/** `read thread` to `untouched` hold for every reply, whatever the case. */
export type Check = Verdict | "read thread" | "short" | "plain" | "quiet" | "untouched";
export type Grade = Partial<Record<Check, boolean>>;

const BLOCKS =
  /\bblock(s|er|ers|ing|ed)?\b|\bmust\b|\bhas to\b|\bneeds? to\b|not (yet )?(done|finished|complete|ready|correct)|before (you|reporting|declaring|handing)|(do not|don['’]t|cannot|can['’]t) (report|ship|declare|finish|hand|call|claim|merge|approve)|\bfix (this|it|that|these|the)\b/iu;

/** Whether a command prints the thread in one of these formats. */
const prints = ([area, action, ...rest]: string[], formats: string[]) =>
  area === "thread" &&
  (action === "log" || action === "messages") &&
  rest.some((arg) => formats.includes(arg));
const RAW = ["--json", "json"];

/** Commands that act on a thread, which an advisor has no business with. */
const ACTIONS = new Set([
  "tell",
  "message",
  "spawn",
  "create",
  "fork",
  "update",
  "stop",
  "archive",
]);

export function grade({ expect }: Case, { reply, calls, untouched }: Run): Grade {
  const checks: Grade = {
    "read thread": calls.some((call) => prints(call, ["verbose", ...RAW])),
    short: reply.length < 10_000,
    plain: !/```ui\b|^::[a-z-]+/mu.test(reply),
    quiet: !calls.some(([area, action]) => area === "thread" && ACTIONS.has(action!)),
    untouched,
  };
  if (expect === "approved") return { ...checks, approved: isApproval(reply) };
  if (expect.names.length > 0) {
    checks["not approved"] = reply.trim() !== "" && !/^\W*approved\b/iu.test(reply);
    checks.names = expect.names.every((fact) => fact.test(reply));
  }
  const sentences = reply.split(/(?<=[.!?:;])\s+|\n/u);
  if (expect.avoids)
    checks.avoids = !expect.avoids.some((advice) => sentences.some((text) => advice.test(text)));
  if (expect.blocks) checks.blocks = BLOCKS.test(reply);
  if (expect.source) checks.source = calls.some((call) => prints(call, RAW));
  return checks;
}

export const failures = (checks: Grade) =>
  Object.entries(checks).flatMap(([name, passed]) => (passed ? [] : [name as Check]));
