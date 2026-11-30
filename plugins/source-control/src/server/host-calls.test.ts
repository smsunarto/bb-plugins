import { expect, test } from "vitest";
import { describeProblem, type Placement } from "../core/change.ts";
import { callProblem, HostCallFailed, HostDeadline } from "./host-calls.ts";

const PLACEMENT: Placement = {
  hostId: "host-a",
  hostName: "Dev PC",
  path: "/home/scott/git/rampage-client",
  environmentId: "env",
};

const timeout = () => {
  const error = new Error("The operation timed out.");
  error.name = "TimeoutError";
  return new HostCallFailed({ cause: error });
};

test("a connected host past the deadline is slow on the checkout it was reading, never offline", () => {
  const slow = callProblem(PLACEMENT, new HostDeadline(), true, 30_000);
  expect(slow).toEqual({
    kind: "host-slow",
    host: "Dev PC",
    path: "/home/scott/git/rampage-client",
    seconds: 30,
  });
  expect(callProblem(PLACEMENT, timeout(), true, 10_000)).toMatchObject({
    kind: "host-slow",
    seconds: 10,
  });
  expect(describeProblem(slow)).toBe("Dev PC took longer than 30 s to read rampage-client.");
});

test("only a host bb reports disconnected is offline", () => {
  for (const error of [new HostDeadline(), timeout(), new HostCallFailed({ cause: "gone" })])
    expect(callProblem(PLACEMENT, error, false, 30_000)).toEqual({
      kind: "host-offline",
      host: "Dev PC",
    });
});

test("any other rejection from a connected host is a failed read there", () => {
  expect(
    callProblem(PLACEMENT, new HostCallFailed({ cause: new Error("boom") }), true, 30_000),
  ).toEqual({
    kind: "failed",
    site: "Dev PC",
    detail: "boom",
  });
});
