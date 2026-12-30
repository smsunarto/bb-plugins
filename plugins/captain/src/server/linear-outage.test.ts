import { expect, test } from "vite-plus/test";
import { LINEAR_OUTAGES } from "../../test/linear-outages.ts";
import { refusal, v2Session, type V2Fake } from "../../test/tasks-v2-fake.ts";
import type { Failure } from "./tasks-v2-contract.ts";

type Outage = keyof typeof LINEAR_OUTAGES;

/** Every call gets this answer, however it is made. */
const answers = (reply: (method: string) => unknown) => (v2: V2Fake) => v2.intercept(reply);
const throws = (code: string) =>
  answers(() => {
    throw Object.assign(new Error("HTTP 503"), { code });
  });
const refuses = (code: Failure["error"]["code"], retryAfterMs: number | null = null) => {
  const { error } = refusal(code, retryAfterMs);
  return answers(() => ({ ok: false, error: { ...error, message: `Linear Tasks: ${code}` } }));
};
const STARTS: Record<Outage, (v2: V2Fake) => () => void> = {
  "Tasks not installed": throws("plugin_not_found"),
  "Tasks stopped": throws("plugin_not_running"),
  "Tasks not set to Linear": answers((method) =>
    method === "version"
      ? { ok: true, major: 1, minor: 0, capabilities: [] }
      : refusal("unavailable"),
  ),
  "not signed in": refuses("unauthorized"),
  "another version of Tasks": refuses("incompatible"),
  "Tasks reloaded": (v2) => {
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
    if (outage === "Tasks not set to Linear") {
      // Set back to local while Captain runs, Tasks only answers "unavailable" until a reload.
      const { fix: check } = LINEAR_OUTAGES.unavailable;
      expect(check).toContain("that scott-tasks has backend linear");
      expect((await fail("task show BBP-3")).stderr).toContain(check);
      expect(await problem()).toMatchObject({ fix: check });
      await host.reload();
    }
    expect((await fail("task show BBP-3")).stderr).toContain(`${reason}; fix: ${fix}`);
    if (outage === "Tasks reloaded") {
      // The next call works, so settings needs a reload of its own to fail.
      expect(await problem()).toBeNull();
      end = STARTS[outage](v2);
    }
    expect(await problem()).toEqual({ reason, fix });

    if (outage !== "Tasks reloaded") end();
    expect(await problem()).toBeNull();
    await ok("task show BBP-3");
  },
);
