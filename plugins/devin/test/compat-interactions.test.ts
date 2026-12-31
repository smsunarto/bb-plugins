import { getEventListeners } from "node:events";
import { setImmediate } from "node:timers/promises";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { expect, onTestFinished, test } from "vite-plus/test";
import { compatInteractions } from "../src/server/cloud/compat-interactions.ts";
import type { Answer, Host, Interaction } from "../src/server/cloud/types.ts";
import { fixture } from "./cloud-fixture.ts";
import { eventually } from "./devin-service.ts";

const form: Interaction = {
  threadId: "thread",
  providerTurnId: null,
  payload: {
    kind: "user_question",
    questions: [
      { id: "q", prompt: "Which branch?", allowFreeText: true, multiSelect: false, required: true },
    ],
  },
};
const answer: Answer = {
  kind: "user_answer",
  answers: { q: { selected: [], freeText: "main" } },
};

function legacyBridge(forward?: Host["requestInteraction"]) {
  const { bb, harness } = createFakePluginHost({ pluginId: "devin" });
  onTestFinished(() => harness.lifecycle.dispose());
  const prompts: {
    request: Interaction & { signal?: AbortSignal };
    resolve: (answer: Answer) => void;
    reject: (error: Error) => void;
  }[] = [];
  function unexpected(): never {
    throw new Error("Unexpected bridge operation");
  }
  const host: Host = {
    emit: unexpected,
    modelsChanged: unexpected,
    readAttachment: unexpected,
    writeAttachment: unexpected,
    callTool: unexpected,
    // As in 0.52.1, BB keeps waiting even after the signal aborts.
    requestInteraction(request) {
      if (forward) return forward(request);
      return new Promise((resolve, reject) => prompts.push({ request, resolve, reject }));
    },
  };
  return { ask: compatInteractions(bb, host), prompts, sdk: harness.inspection.sdk };
}

test("forwards ordinary requests and cleans up after both answers and refusals", async () => {
  const { ask, prompts } = legacyBridge();
  const plain = ask(form);
  expect(prompts[0]?.request).toEqual(form);
  prompts[0]!.resolve(answer);
  await expect(plain).resolves.toEqual(answer);

  const { signal } = new AbortController();
  const request = { ...form, signal };
  const accepted = ask(request);
  await setImmediate();
  expect(prompts[1]?.request.signal).toBe(signal);
  prompts[1]!.resolve(answer);
  await expect(accepted).resolves.toEqual(answer);
  expect(getEventListeners(signal, "abort")).toHaveLength(0);

  const rejected = ask(request);
  await setImmediate();
  const error = new Error("Turn ended");
  prompts[2]!.reject(error);
  await expect(rejected).rejects.toBe(error);
  expect(getEventListeners(signal, "abort")).toHaveLength(0);
});

test("a synchronous bridge failure leaves no abort listener", async () => {
  const error = new Error("No session");
  const { ask } = legacyBridge(() => {
    throw error;
  });
  const request = { ...form, signal: new AbortController().signal };
  await expect(ask(request)).rejects.toBe(error);
  expect(getEventListeners(request.signal, "abort")).toHaveLength(0);
});

test("pre-aborted and same-batch withdrawals never create a pending BB card", async () => {
  const { ask, prompts } = legacyBridge();
  const controller = new AbortController();
  const request = { ...form, signal: controller.signal };
  const replayed = ask(request);
  controller.abort();
  await expect(replayed).rejects.toBe(controller.signal.reason);
  await expect(ask(request)).rejects.toBe(controller.signal.reason);
  expect(prompts).toHaveLength(0);
  expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
});

test("withdrawing one of two identical forms settles only that wait, even if BB fails later", async () => {
  const { ask, prompts, sdk } = legacyBridge();
  const first = new AbortController();
  const second = new AbortController();
  const one = { ...form, signal: first.signal };
  const two = { ...form, signal: second.signal };
  const active = ask(one);
  const withdrawn = ask(two);
  await setImmediate();
  expect(prompts).toHaveLength(2);
  second.abort(new Error("Answered remotely"));
  await expect(withdrawn).rejects.toBe(second.signal.reason);
  expect(getEventListeners(second.signal, "abort")).toHaveLength(0);
  expect(first.signal.aborted).toBe(false);
  prompts[1]!.reject(new Error("Turn ended"));
  prompts[0]!.resolve(answer);
  await expect(active).resolves.toEqual(answer);
  expect(sdk.calls).toEqual([]);
});

test("a remote cancellation replies once, ignores a late BB approval and leaves the job running", async () => {
  const { ask, prompts, sdk } = legacyBridge();
  const f = await fixture();
  onTestFinished(() => f.close());
  f.host.requestInteraction = ask;
  const { service, sync } = f;
  const { id } = service.add("compat", { state: "working" });
  await sync.start();
  service.ask(id, 71);
  service.ask(id, 72);
  await eventually(() => prompts.length === 2);
  service.push(id, {
    method: "$/cancel_request",
    params: { requestId: 71, _meta: { "cognition.ai/answeredElsewhere": true } },
  });
  await eventually(() => service.responses.length === 1);
  expect(prompts[0]?.request.signal?.aborted).toBe(true);
  expect(prompts[1]?.request.signal?.aborted).toBe(false);

  service.ask(id, 71);
  await eventually(() => prompts.length === 3);
  prompts[0]!.resolve({ decision: "allow_once", grantedPermissions: null });
  prompts[1]!.resolve({ decision: "deny" });
  await eventually(() => service.responses.length === 2);
  prompts[2]!.resolve({ decision: "deny" });
  await eventually(() => service.responses.length === 3);
  expect(service.responses).toMatchObject([
    { id: 71, result: { outcome: { outcome: "cancelled" } } },
    { id: 72, result: { outcome: { outcome: "selected", optionId: "no" } } },
    { id: 71, result: { outcome: { outcome: "selected", optionId: "no" } } },
  ]);
  expect(service.count("session/cancel")).toBe(0);
  expect(service.count("session/close")).toBe(0);
  expect(sync.view(f.ref(id).threadId)?.issue).toBeNull();
  expect(sdk.calls).toEqual([]);
});
