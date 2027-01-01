import { expect, test } from "vite-plus/test";
import { LINEAR_OUTAGES } from "../../test/linear-outages.ts";
import { refusal, v2Session, type V2Fake } from "../../test/tasks-v2-fake.ts";
import type { Failure } from "./tasks-v2-contract.ts";

type Outage = keyof typeof LINEAR_OUTAGES;

/** Every call gets this answer, however it is made. */
const answers = (reply: () => unknown) => (v2: V2Fake) => v2.intercept(reply);
const throws = (code: string) =>
  answers(() => {
    throw Object.assign(new Error("HTTP 503"), { code });
  });
const refuses = (code: Failure["error"]["code"], retryAfterMs: number | null = null) => {
  const { error } = refusal(code, retryAfterMs);
  return answers(() => ({ ok: false, error: { ...error, message: `Linear: ${code}` } }));
};
const STARTS: Record<Outage, (v2: V2Fake) => () => void> = {
  "Linear Agent not installed": throws("plugin_not_found"),
  "Linear Agent stopped": throws("plugin_not_running"),
  "not signed in": refuses("unauthorized"),
  "another version of Linear Agent": refuses("incompatible"),
  "Linear Agent reloaded": (v2) => {
    const generation = `gen-${Math.random()}`;
    return v2.intercept((_method, _input, next) => {
      const reply = next() as { snapshot?: object };
      return reply.snapshot ? { ...reply, snapshot: { ...reply.snapshot, generation } } : reply;
    });
  },
  "warming up": refuses("warming"),
  "rate limited": refuses("rate_limited", 90_000),
  offline: refuses("offline"),
  "timed out": refuses("timeout"),
  unavailable: refuses("unavailable"),
};

test.each(Object.keys(LINEAR_OUTAGES) as Outage[])(
  "%s while Captain runs: the CLI and settings say the same, and both work once it is over",
  async (outage) => {
    const { host, v2, ok, fail } = await v2Session();
    const problem = () => host.callRpc("linearProblem", {});
    const { reason, fix } = LINEAR_OUTAGES[outage];
    await ok("task show BBP-3");
    expect(await problem()).toBeNull();

    let end = STARTS[outage](v2);
    expect((await fail("task show BBP-3")).stderr).toContain(`${reason}; fix: ${fix}`);
    if (outage === "Linear Agent reloaded") {
      // The next call works, so settings needs a reload of its own to fail.
      expect(await problem()).toBeNull();
      end = STARTS[outage](v2);
    }
    expect(await problem()).toEqual({ reason, fix });

    if (outage !== "Linear Agent reloaded") end();
    expect(await problem()).toBeNull();
    await ok("task show BBP-3");
  },
);
