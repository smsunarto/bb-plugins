import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { expect, it } from "vitest";
import { registerReviewCheckout } from "./review-checkout";

const HEAD = "3".repeat(40);
const SOURCE = "/repos/example";

function setup() {
  const { bb, harness } = createFakePluginHost({
    experimental_hostEntry: true,
    experimental_callHostRpc: (call) => {
      if (call.method === "resolveSource") return { source: SOURCE };
      if (call.method === "prepare") return { path: (call.input as { path: string }).path };
      return {};
    },
  });
  registerReviewCheckout(bb);
  const provider = harness.inspection.registrations.environmentProviders.get("slopcop-review");
  if (!provider) throw new Error("slopcop-review is not registered");
  const calls = () =>
    harness.inspection.experimental_hostRpcCalls.map(({ method, input }) => ({ method, input }));
  return { provider, calls };
}

it("registers on environment provider contract v2", () => {
  expect(setup().provider.apiVersion).toBe(2);
});

it("pins the PR head with an environment-keyed ref", async () => {
  const { provider, calls } = setup();
  if (provider.apiVersion !== 2) throw new Error("expected contract v2");
  const steps: string[] = [];
  // Only the members create reads; core supplies the rest.
  const context = {
    host: { id: "host_1" },
    environment: { id: "env_review", name: null, projectId: "prj_1" },
    gitRemote: "git@github.com:example/example.git",
    projectCheckout: null,
    pathKey: "thr_review",
    inputs: { number: 7, head: HEAD, base: "main" },
    report: { step: (text: string) => steps.push(text), log: () => {} },
    signal: new AbortController().signal,
  } as unknown as Parameters<typeof provider.create>[0];

  const result = await provider.create(context);

  const resource = {
    source: SOURCE,
    path: "/repos/.slopcop-reviews/thr_review",
    ref: "refs/slopcop/env_review",
  };
  expect(result).toEqual({
    status: "created",
    path: resource.path,
    ownsPath: true,
    resource,
    mergeBaseBranch: HEAD,
  });
  expect(calls()).toEqual([
    {
      method: "resolveSource",
      input: { remote: "git@github.com:example/example.git", preferred: null },
    },
    { method: "prepare", input: { ...resource, number: 7, head: HEAD, base: "main" } },
  ]);
  expect(steps).toEqual(["Finding a clone of the repository", "Checking out the PR head"]);
});

it("removes an environment made before v2 with its thread-keyed ref and any advanced ref", async () => {
  const { provider, calls } = setup();
  const legacy = {
    source: SOURCE,
    path: "/repos/.slopcop-reviews/thr_old",
    ref: "refs/slopcop/thr_old",
  };
  const context = {
    environment: { id: "env_old" },
    hostId: "host_1",
    path: legacy.path,
    pathKey: "thr_old",
    resource: legacy,
    attempt: 1,
    report: { step: () => {}, log: () => {} },
    signal: new AbortController().signal,
  } as unknown as Parameters<typeof provider.remove>[0];

  expect(await provider.remove(context)).toEqual({ status: "removed" });
  expect(calls()).toEqual([
    { method: "remove", input: legacy },
    { method: "remove", input: { ...legacy, ref: "refs/slopcop/env_old" } },
  ]);
});

it("removes a v2 environment with one call", async () => {
  const { provider, calls } = setup();
  const resource = {
    source: SOURCE,
    path: "/repos/.slopcop-reviews/thr_new",
    ref: "refs/slopcop/env_new",
  };
  const context = {
    environment: { id: "env_new" },
    hostId: "host_1",
    path: resource.path,
    pathKey: "thr_new",
    resource,
    attempt: 1,
    report: { step: () => {}, log: () => {} },
    signal: new AbortController().signal,
  } as unknown as Parameters<typeof provider.remove>[0];

  await provider.remove(context);
  expect(calls()).toEqual([{ method: "remove", input: resource }]);
});
