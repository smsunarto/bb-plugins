import type { RateGate } from "../src/server/rate-gate.ts";

type Gate = Pick<RateGate, "take" | "admitData">;

/**
 * A busy 40 minutes in simulated time: 210 `bb captain task show` calls of 7
 * reads each, started `together` at a time at even intervals, over a steady
 * background refresh (one read every 3 s) and session traffic (one streamed
 * step every 5 s, one acknowledgement or response every 10 s). A foreground
 * read waits up to 3 s for a token, as data-rpc.ts lets it. Returns the
 * refusals of each kind.
 */
export function busyFortyMinutes(gate: Gate, together: number) {
  const shows = 210;
  const length = 40 * 60_000;
  const refused = { foreground: 0, session: 0, streamed: 0, background: 0 };
  type Kind = keyof typeof refused;
  const calls: { at: number; kind: Kind; patience: number }[] = [];
  const add = (kind: Kind, every: number) => {
    for (let at = 0; at < length; at += every) calls.push({ at, kind, patience: 0 });
  };
  add("background", 3_000);
  add("streamed", 5_000);
  add("session", 10_000);
  for (let n = 0; n < shows; n++) {
    const at = Math.floor(n / together) * ((length * together) / shows);
    for (let read = 0; read < 7; read++) calls.push({ at, kind: "foreground", patience: 3_000 });
  }
  // Keep oldest at the tail so popping is O(1) and re-inserting is O(log N) search.
  calls.sort((a, b) => b.at - a.at);
  while (calls.length) {
    const call = calls.pop()!;
    const { at, kind } = call;
    const data = kind === "foreground" || kind === "background";
    const answer = data
      ? gate.admitData("org", at, kind === "background", "issue")
      : gate.take("org", at, { stream: kind === "streamed" });
    if (typeof answer === "function") answer(new Headers({ "x-complexity": "50" }));
    else if (answer > call.patience) refused[kind]++;
    else if (answer > 0) {
      const next = { at: at + answer, kind, patience: call.patience - answer };
      let lo = 0;
      let hi = calls.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (calls[mid]!.at > next.at) lo = mid + 1;
        else hi = mid;
      }
      calls.splice(lo, 0, next);
    }
  }
  return refused;
}
